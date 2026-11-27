import assert from 'node:assert/strict'
import test from 'node:test'
import type { ContentBlock, SessionRecord, StoredEvent } from '@trident/protocol'
import {
  MAX_PROMPT_IMAGES,
  MAX_PROMPT_IMAGE_BYTES,
  agentAcceptsImages,
  attachButtonDisabledReason,
  bytesToBase64,
  carryWithImagesError,
  detectImageMimeType,
  extractClipboardFiles,
  extractDroppedFiles,
  hasDraggedFiles,
  imageDataUri,
  imageUnsupportedReason,
  isValidImageBase64,
  mentionWithImagesError,
  parkWithImagesError,
  prepareImageFiles,
  queueWithImagesError,
  restoreHubUserImages,
  toImageInputs,
  type FileLike,
} from './prompt-images.ts'
import { sharedTranscript } from './studio/claude-native.ts'
import { retryDisabledReason } from './studio/conversation-data.ts'
import { lastUserPrompt } from './retry.ts'
import { api } from './api.ts'
import { actions, getState } from './store.ts'

const VALID_PNG_1X1 = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    'base64',
  ),
)
const VALID_GIF_1X1 = new Uint8Array(
  Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
)
const VALID_WEBP_1X1 = new Uint8Array(
  Buffer.from('UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==', 'base64'),
)
const VALID_JPEG_1X1 = new Uint8Array(
  Buffer.from(
    '/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z',
    'base64',
  ),
)
const TRUNCATED_PNG_HEADER = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const BMP_HEADER = new Uint8Array([0x42, 0x4d, 0x3a, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00])
const PDF_HEADER = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])

const toArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(copy).set(bytes)
  return copy
}

const fakeFile = (
  name: string,
  type: string,
  bytes: Uint8Array,
  opts?: {
    sizeOverride?: number
    stream?: () => ReadableStream<Uint8Array>
    read?: (signal?: AbortSignal) => Promise<ArrayBuffer>
  },
): FileLike => ({
  name,
  type,
  size: opts?.sizeOverride ?? bytes.byteLength,
  ...(opts?.stream ? { stream: opts.stream } : {}),
  arrayBuffer: opts?.read ?? (async () => toArrayBuffer(bytes)),
})

const deferred = <T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
} => {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const sessionRecord = (id: string): SessionRecord => ({
  id,
  agentId: 'claude',
  externalId: null,
  cwd: '/work',
  title: id,
  status: 'idle',
  model: null,
  createdAt: 1,
  updatedAt: 1,
  lastStopReason: null,
  error: null,
  tags: [],
})

type BitmapStub = (blob: Blob) => Promise<{ width: number; height: number; close?: () => void }>

/** Await a start signal with its own deadline, so a branch that never starts fails with a label. */
const waitFor = async <T>(promise: Promise<T>, label: string, ms = 2_000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${label}`)), ms)
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Install a fake `HTMLImageElement` whose "browser decoder" is `stub`. `createImageBitmap` is made to
 * throw because production code must never use it (it cannot be cancelled).
 */
const withImageDecoder = async (
  stub: BitmapStub | undefined,
  run: () => Promise<void>,
): Promise<void> => {
  const g = globalThis as { createImageBitmap?: unknown; Image?: unknown }
  const prevBitmap = g.createImageBitmap
  const prevImage = g.Image
  const prevCreateObjectUrl = URL.createObjectURL
  const prevRevokeObjectUrl = URL.revokeObjectURL
  const blobs = new Map<string, Blob>()
  let urlCount = 0
  URL.createObjectURL = (blob) => {
    urlCount += 1
    const url = `blob:decoder-${urlCount}`
    blobs.set(url, blob as Blob)
    return url
  }
  URL.revokeObjectURL = (url) => {
    blobs.delete(url)
  }
  class StubImage {
    naturalWidth = 0
    naturalHeight = 0
    width = 0
    height = 0
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    #src = ''

    get src(): string {
      return this.#src
    }

    set src(value: string) {
      this.#src = value
      const blob = blobs.get(value)
      if (!blob || !stub) return
      void stub(blob).then(
        (decoded) => {
          if (this.#src !== value) return
          this.naturalWidth = decoded.width
          this.naturalHeight = decoded.height
          decoded.close?.()
          this.onload?.()
        },
        () => {
          if (this.#src === value) this.onerror?.()
        },
      )
    }
  }
  g.Image = StubImage
  g.createImageBitmap = () => {
    throw new Error('createImageBitmap must not be used')
  }
  try {
    await run()
  } finally {
    g.createImageBitmap = prevBitmap
    g.Image = prevImage
    URL.createObjectURL = prevCreateObjectUrl
    URL.revokeObjectURL = prevRevokeObjectUrl
  }
}

const defaultBrowserBitmapStub: BitmapStub = async (blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  if (bytes.byteLength < 16 || detectImageMimeType(bytes) === null) {
    throw new DOMException('The source image cannot be decoded.', 'EncodingError')
  }
  return { width: 1, height: 1, close() {} }
}

test('prepareImageFiles accepts PNG, JPEG, WebP and GIF, including small files with huge pixel dimensions', async () => {
  let closedCount = 0
  await withImageDecoder(
    async (blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (detectImageMimeType(bytes) === null) throw new Error('bad image')
      return {
        width: 16_384,
        height: 16_384,
        close() {
          closedCount += 1
        },
      }
    },
    async () => {
      const result = await prepareImageFiles([
        fakeFile('huge-canvas.png', 'image/png', VALID_PNG_1X1),
        fakeFile('photo.jpg', 'image/jpg', VALID_JPEG_1X1),
        fakeFile('anim.gif', 'image/gif', VALID_GIF_1X1),
        fakeFile('clip.webp', '', VALID_WEBP_1X1),
      ])

      assert.equal(result.status, 'ok')
      assert.deepEqual(result.errors, [])
      assert.equal(closedCount, 4)
      assert.deepEqual(
        result.accepted.map((img) => ({ name: img.name, mimeType: img.mimeType })),
        [
          { name: 'huge-canvas.png', mimeType: 'image/png' },
          { name: 'photo.jpg', mimeType: 'image/jpeg' },
          { name: 'anim.gif', mimeType: 'image/gif' },
          { name: 'clip.webp', mimeType: 'image/webp' },
        ],
      )
      for (const img of result.accepted) {
        assert.equal(img.data.startsWith('data:'), false)
        assert.equal(isValidImageBase64(img.data), true)
        assert.equal(Buffer.from(img.data, 'base64').toString('base64'), img.data)
      }
      assert.deepEqual(
        toImageInputs(result.accepted),
        result.accepted.map(({ mimeType, data }) => ({ mimeType, data })),
      )
    },
  )
})

test('prepareImageFiles rejects a browser-decodable BMP disguised as .png with filename and 暂不支持', async () => {
  let decoderCalled = 0
  await withImageDecoder(
    async () => {
      decoderCalled += 1
      // Browser decoder would gladly decode a valid BMP, yet non-whitelisted content must still be refused.
      return { width: 64, height: 64, close() {} }
    },
    async () => {
      const result = await prepareImageFiles([
        fakeFile('disguised-bmp.png', 'image/png', BMP_HEADER),
      ])

      assert.equal(result.status, 'ok')
      assert.equal(result.accepted.length, 0)
      assert.equal(decoderCalled, 0)
      assert.equal(result.rejections.length, 1)
      assert.equal(result.rejections[0].code, 'bad_request')
      assert.match(result.rejections[0].reason, /disguised-bmp\.png.*暂不支持/)
    },
  )
})

test('prepareImageFiles cancels active FileReader, stream and Image resources and never starts an uncancellable bitmap decode', async () => {
  const g = globalThis as {
    createImageBitmap?: unknown
    Image?: unknown
    FileReader?: unknown
  }
  const prevBitmap = g.createImageBitmap
  const prevImage = g.Image
  const prevFileReader = g.FileReader
  const prevCreateObjectUrl = URL.createObjectURL
  const prevRevokeObjectUrl = URL.revokeObjectURL

  try {
    // 1. Mid-read cancellation via FileReader.abort() after readAsArrayBuffer has genuinely started.
    const fileReaderStarted = deferred<void>()
    let fileReaderAbortCount = 0
    class MockFileReader {
      result: ArrayBuffer | null = null
      error: DOMException | null = null
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      onabort: (() => void) | null = null
      readAsArrayBuffer(_blob: Blob): void {
        fileReaderStarted.resolve()
      }
      abort(): void {
        fileReaderAbortCount += 1
        this.onabort?.()
      }
    }
    g.FileReader = MockFileReader
    const realBlob = new Blob([toArrayBuffer(VALID_PNG_1X1)], { type: 'image/png' })
    Object.defineProperty(realBlob, 'name', { value: 'blob-read.png' })

    const readCancelCtrl = new AbortController()
    const pendingBlobRead = prepareImageFiles([realBlob as unknown as FileLike], {
      signal: readCancelCtrl.signal,
      readTimeoutMs: 5_000,
    })
    await waitFor(fileReaderStarted.promise, 'FileReader.readAsArrayBuffer to start')
    assert.equal(fileReaderAbortCount, 0)
    readCancelCtrl.abort()
    const blobCancelled = await pendingBlobRead
    assert.equal(fileReaderAbortCount, 1)
    assert.deepEqual(blobCancelled, {
      status: 'cancelled',
      code: 'cancelled',
      message: '图片读取已取消',
    })
    g.FileReader = prevFileReader

    // 2. Mid-read timeout cancels an underlying ReadableStream once pull() has started.
    const streamStarted = deferred<void>()
    let streamCancelled = false
    const streamFile = fakeFile('hung-stream.png', 'image/png', VALID_PNG_1X1, {
      stream: () =>
        new ReadableStream<Uint8Array>({
          pull() {
            streamStarted.resolve()
            return new Promise<void>(() => undefined)
          },
          cancel() {
            streamCancelled = true
          },
        }),
    })
    const pendingStreamTimeout = prepareImageFiles([streamFile], { readTimeoutMs: 30 })
    await waitFor(streamStarted.promise, 'ReadableStream pull() to start')
    const streamTimedOut = await pendingStreamTimeout
    assert.equal(streamCancelled, true)
    assert.equal(streamTimedOut.status, 'ok')
    assert.equal(streamTimedOut.rejections[0]?.code, 'timeout')
    assert.match(streamTimedOut.rejections[0]?.reason ?? '', /hung-stream\.png.*超时/)

    // 3. Primary HTMLImageElement path: handles decode(), onload/onerror, AND aborts mid-decode
    // (clearing img.src and revoking objectURL BEFORE the underlying decode promise resolves).
    const createdUrls: string[] = []
    const revokedUrls: string[] = []
    URL.createObjectURL = () => {
      const url = `blob:mock-${createdUrls.length + 1}`
      createdUrls.push(url)
      return url
    }
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url)
    }

    let lastImgSrc = 'initial'
    let decodeStarted = deferred<void>()
    let decodeFinishGate: ReturnType<typeof deferred<void>> | null = null
    let mode: 'decode-ok' | 'decode-fail' | 'onload-ok' | 'onerror-fail' | 'hang' = 'decode-ok'

    class MockImage {
      naturalWidth = 0
      naturalHeight = 0
      width = 0
      height = 0
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      #src = ''

      get src(): string {
        return this.#src
      }

      set src(value: string) {
        this.#src = value
        lastImgSrc = value
        if (value === '') return
        if (mode === 'onload-ok') {
          queueMicrotask(() => {
            this.naturalWidth = 6_400
            this.naturalHeight = 4_800
            this.onload?.()
          })
        } else if (mode === 'onerror-fail') {
          queueMicrotask(() => this.onerror?.())
        }
      }

      decode =
        mode === 'onload-ok' || mode === 'onerror-fail'
          ? undefined
          : async (): Promise<void> => {
              decodeStarted.resolve()
              if (decodeFinishGate) await decodeFinishGate.promise
              if (mode === 'decode-fail') {
                throw new DOMException('Decode failed', 'EncodingError')
              }
              this.naturalWidth = 8_000
              this.naturalHeight = 6_000
            }
    }

    // Even when createImageBitmap is ALSO present, Image is preferred so mid-decode abort cleans up immediately.
    let bitmapFallbackCalled = 0
    g.createImageBitmap = async () => {
      bitmapFallbackCalled += 1
      return { width: 1, height: 1, close() {} }
    }
    g.Image = MockImage

    mode = 'decode-ok'
    const okDecode = await prepareImageFiles([fakeFile('via-decode.png', 'image/png', VALID_PNG_1X1)])
    assert.equal(okDecode.status, 'ok')
    assert.deepEqual(okDecode.accepted.map((i) => i.name), ['via-decode.png'])
    assert.equal(bitmapFallbackCalled, 0)

    mode = 'decode-fail'
    decodeStarted = deferred<void>()
    const failDecode = await prepareImageFiles([fakeFile('corrupt-img.jpg', 'image/jpeg', VALID_JPEG_1X1)])
    assert.equal(failDecode.status, 'ok')
    assert.equal(failDecode.accepted.length, 0)
    assert.equal(failDecode.rejections[0]?.code, 'bad_request')
    assert.match(failDecode.rejections[0]?.reason ?? '', /corrupt-img\.jpg.*损坏|无法解码/)

    mode = 'onload-ok'
    const okOnload = await prepareImageFiles([fakeFile('via-onload.webp', 'image/webp', VALID_WEBP_1X1)])
    assert.equal(okOnload.status, 'ok')
    assert.deepEqual(okOnload.accepted.map((i) => i.name), ['via-onload.webp'])

    mode = 'onerror-fail'
    const failOnerror = await prepareImageFiles([fakeFile('bad-onerror.gif', 'image/gif', VALID_GIF_1X1)])
    assert.equal(failOnerror.status, 'ok')
    assert.equal(failOnerror.accepted.length, 0)
    assert.match(failOnerror.rejections[0]?.reason ?? '', /bad-onerror\.gif.*损坏|无法解码/)

    const revokedBeforeHang = revokedUrls.length
    mode = 'hang'
    decodeStarted = deferred<void>()
    decodeFinishGate = deferred<void>()
    const decodeCancelCtrl = new AbortController()
    const pendingDecode = prepareImageFiles(
      [fakeFile('cancel-mid-decode.png', 'image/png', VALID_PNG_1X1)],
      { signal: decodeCancelCtrl.signal, readTimeoutMs: 5_000 },
    )
    await waitFor(decodeStarted.promise, 'Image.decode() to start')
    assert.notEqual(lastImgSrc, '')
    decodeCancelCtrl.abort()
    const cancelledDecode = await pendingDecode
    // Underlying image element was cleared and object URL revoked while decodeFinishGate is still pending.
    assert.equal(lastImgSrc, '')
    assert.equal(revokedUrls.length, revokedBeforeHang + 1)
    assert.deepEqual(cancelledDecode, {
      status: 'cancelled',
      code: 'cancelled',
      message: '图片读取已取消',
    })

    // 4. Without `Image` only the uncancellable `createImageBitmap` exists: decoding is refused with an
    // explicit error and the bitmap API is never started, so nothing can keep decoding after a cancel.
    g.Image = undefined
    let bitmapStarted = 0
    g.createImageBitmap = () => {
      bitmapStarted += 1
      return new Promise<never>(() => undefined)
    }
    const noImage = await prepareImageFiles([fakeFile('worker-only.png', 'image/png', VALID_PNG_1X1)], {
      readTimeoutMs: 5_000,
    })
    assert.equal(noImage.status, 'ok')
    assert.equal(noImage.accepted.length, 0)
    assert.equal(bitmapStarted, 0)
    assert.equal(noImage.rejections[0]?.code, 'not_supported')
    assert.match(noImage.rejections[0]?.reason ?? '', /worker-only\.png.*无法解码/)
  } finally {
    g.createImageBitmap = prevBitmap
    g.Image = prevImage
    g.FileReader = prevFileReader
    URL.createObjectURL = prevCreateObjectUrl
    URL.revokeObjectURL = prevRevokeObjectUrl
  }
})

test('prepareImageFiles rejects the named file when load reports dimensions before decode rejects', { timeout: 2_000 }, async () => {
  const host = globalThis as { Image?: unknown }
  const previous = host.Image
  class LoadBeforeDecode {
    naturalWidth = 32
    naturalHeight = 32
    onload: (() => void) | null = null
    async decode(): Promise<void> {
      this.onload?.()
      throw new DOMException('Decode failed', 'EncodingError')
    }
  }
  host.Image = LoadBeforeDecode
  try {
    const name = 'broken-after-load.png'
    const result = await prepareImageFiles([fakeFile(name, 'image/png', TRUNCATED_PNG_HEADER)])
    assert.equal(result.status, 'ok')
    assert.deepEqual(result.accepted, [])
    assert.deepEqual(result.rejections.map((r) => [r.name, r.code]), [[name, 'bad_request']])
    assert.match(result.errors[0], /broken-after-load\.png.*损坏/)
  } finally {
    host.Image = previous
  }
})

test('prepareImageFiles counts 5 MB (5,000,000 bytes) by file bytes only and reports per-file Chinese reasons with codes', async () => {
  let oversizeReadCalled = false
  assert.equal(MAX_PROMPT_IMAGE_BYTES, 5_000_000)
  const exact5MB = new Uint8Array(MAX_PROMPT_IMAGE_BYTES)
  exact5MB.set(VALID_PNG_1X1, 0)

  await withImageDecoder(
    async (blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (bytes.byteLength === TRUNCATED_PNG_HEADER.byteLength) {
        throw new DOMException('Truncated PNG', 'EncodingError')
      }
      if (bytes[0] === 0xff) {
        return { width: 0, height: 0 }
      }
      return { width: 4_096, height: 4_096, close() {} }
    },
    async () => {
      const result = await prepareImageFiles([
        fakeFile('spec.pdf', 'application/pdf', PDF_HEADER),
        fakeFile('disguised.png', 'image/png', PDF_HEADER),
        fakeFile('vector.svg', 'image/svg+xml', new Uint8Array([60, 115, 118, 103, 62])),
        fakeFile('empty.png', 'image/png', new Uint8Array(0)),
        fakeFile('trunc-head.png', 'image/png', TRUNCATED_PNG_HEADER),
        fakeFile('zero-dim.jpg', 'image/jpeg', VALID_JPEG_1X1),
        fakeFile('too-big.png', 'image/png', VALID_PNG_1X1, {
          sizeOverride: MAX_PROMPT_IMAGE_BYTES + 1,
          read: async () => {
            oversizeReadCalled = true
            return toArrayBuffer(VALID_PNG_1X1)
          },
        }),
        fakeFile('max-ok.png', 'image/png', exact5MB),
      ])

      assert.equal(oversizeReadCalled, false)
      assert.equal(result.status, 'ok')
      assert.deepEqual(result.accepted.map((img) => img.name), ['max-ok.png'])
      assert.equal(result.accepted[0].size, MAX_PROMPT_IMAGE_BYTES)
      assert.equal(isValidImageBase64(result.accepted[0].data), true)

      assert.equal(result.rejections.length, 7)
      assert.ok(result.rejections.every((r) => r.code === 'bad_request'))
      assert.match(result.errors[0], /spec\.pdf.*PDF.*暂不支持/)
      assert.match(result.errors[1], /disguised\.png.*PDF.*暂不支持/)
      assert.match(result.errors[2], /vector\.svg.*暂不支持/)
      assert.match(result.errors[3], /empty\.png.*空文件/)
      assert.match(result.errors[4], /trunc-head\.png.*损坏|无法解码/)
      assert.match(result.errors[5], /zero-dim\.jpg.*损坏|无法解码/)
      assert.match(result.errors[6], /too-big\.png.*5 MB/)
    },
  )
})

test('prepareImageFiles enforces the 6-image limit and names every overflow file while keeping valid ones in order', async () => {
  await withImageDecoder(defaultBrowserBitmapStub, async () => {
    const files = Array.from({ length: 8 }, (_v, idx) =>
      fakeFile(`p${idx + 1}.png`, 'image/png', VALID_PNG_1X1),
    )
    const result = await prepareImageFiles(files, { existingCount: 4 })

    assert.equal(MAX_PROMPT_IMAGES, 6)
    assert.equal(result.status, 'ok')
    assert.deepEqual(result.accepted.map((img) => img.name), ['p1.png', 'p2.png'])
    assert.equal(result.errors.length, 6)
    assert.match(result.errors[0], /p3\.png.*6 张/)
    assert.match(result.errors[5], /p8\.png.*6 张/)
  })
})

test('prepareImageFiles bounds hung reads and hung decodes with timeout codes', { timeout: 2_000 }, async () => {
  const neverRead = new Promise<ArrayBuffer>(() => undefined)
  const neverDecode = new Promise<{ width: number; height: number }>(() => undefined)

  await withImageDecoder(
    async (blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer())
      if (bytes[0] === 0x47) return neverDecode
      return { width: 1, height: 1, close() {} }
    },
    async () => {
      const timedOut = await prepareImageFiles(
        [
          fakeFile('stalled-read.png', 'image/png', VALID_PNG_1X1, { read: () => neverRead }),
          fakeFile('stalled-decode.gif', 'image/gif', VALID_GIF_1X1),
          fakeFile('unreadable.png', 'image/png', VALID_PNG_1X1, {
            read: async () => {
              throw new Error('EISDIR')
            },
          }),
          fakeFile('ok.png', 'image/png', VALID_PNG_1X1),
        ],
        { readTimeoutMs: 25 },
      )
      assert.equal(timedOut.status, 'ok')
      assert.deepEqual(timedOut.accepted.map((img) => img.name), ['ok.png'])
      assert.deepEqual(
        timedOut.rejections.map((r) => ({ name: r.name, code: r.code })),
        [
          { name: 'stalled-read.png', code: 'timeout' },
          { name: 'stalled-decode.gif', code: 'timeout' },
          { name: 'unreadable.png', code: 'bad_request' },
        ],
      )
      assert.match(timedOut.errors[0], /stalled-read\.png.*超时/)
      assert.match(timedOut.errors[1], /stalled-decode\.gif.*超时/)
      assert.match(timedOut.errors[2], /unreadable\.png.*无法读取/)
    },
  )
})

test('clipboard and drag-drop helpers separate plain text from file transfers', () => {
  const shot = fakeFile('clipboard.png', 'image/png', VALID_PNG_1X1)

  assert.deepEqual(
    extractClipboardFiles({
      types: ['text/plain', 'text/html'],
      items: [
        { kind: 'string', type: 'text/plain', getAsFile: () => null },
        { kind: 'string', type: 'text/html', getAsFile: () => null },
      ],
      files: [],
    }),
    [],
  )

  assert.deepEqual(
    extractClipboardFiles({
      types: ['Files'],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => shot }],
      files: [shot],
    }),
    [shot],
  )

  assert.equal(hasDraggedFiles({ types: ['text/plain'] }), false)
  assert.equal(hasDraggedFiles({ types: ['Files'] }), true)
  assert.deepEqual(extractDroppedFiles({ types: ['Files'], files: [shot] }), [shot])
})

test('acceptsImages defaults to false and shares one Chinese reason across button, drag, paste and retry', () => {
  assert.equal(agentAcceptsImages(undefined), false)
  assert.equal(agentAcceptsImages(null), false)
  assert.equal(agentAcceptsImages({}), false)
  assert.equal(agentAcceptsImages({ acceptsImages: false }), false)
  assert.equal(agentAcceptsImages({ acceptsImages: true }), true)

  const expected = imageUnsupportedReason('Antigravity')
  assert.equal(
    attachButtonDisabledReason({
      closed: false,
      sending: false,
      acceptsImages: false,
      agentName: 'Antigravity',
      imageCount: 0,
    }),
    expected,
  )
  assert.equal(
    retryDisabledReason({
      hasSession: true,
      status: 'error',
      retrying: false,
      lastPrompt: { text: '', images: [{ mimeType: 'image/png', data: bytesToBase64(VALID_PNG_1X1) }] },
      acceptsImages: false,
      agentName: 'Antigravity',
    }),
    expected,
  )
})

test('text-only action guards refuse losing attached images and park reports exact contract text', () => {
  assert.equal(parkWithImagesError(false, false), null)
  assert.equal(parkWithImagesError(true, false), '暂存只支持文字')
  assert.equal(parkWithImagesError(false, true), '暂存只支持文字')
  assert.ok(mentionWithImagesError(true)?.includes('@'))
  assert.ok(queueWithImagesError(true)?.includes('排队只支持文字'))
  assert.ok(carryWithImagesError(true)?.includes('带到桌面版发只支持文字'))
})

test('store isolates draft images per session, serializes concurrent reads and cleans up on removal', async () => {
  await withImageDecoder(defaultBrowserBitmapStub, async () => {
    actions.applyMessage({
      type: 'hello',
      version: 'img-store-test',
      cwdDefault: '/work',
      agents: [],
      sessions: [sessionRecord('ses-img-a'), sessionRecord('ses-img-b'), sessionRecord('ses-img-no')],
    })

    await actions.attachDraftFiles(
      'ses-img-no',
      [fakeFile('x.png', 'image/png', VALID_PNG_1X1)],
      { acceptsImages: false, agentName: 'Antigravity' },
    )
    assert.equal(getState().composerErrors['ses-img-no'], imageUnsupportedReason('Antigravity'))
    assert.equal(getState().draftImages['ses-img-no'], undefined)

    const firstGate = deferred<ArrayBuffer>()
    const batch1 = [
      fakeFile('first.png', 'image/png', VALID_PNG_1X1, { read: () => firstGate.promise }),
      ...Array.from({ length: 4 }, (_v, i) => fakeFile(`mid-${i + 1}.png`, 'image/png', VALID_PNG_1X1)),
    ]
    const batch2 = [
      fakeFile('sixth.png', 'image/png', VALID_PNG_1X1),
      fakeFile('seventh.png', 'image/png', VALID_PNG_1X1),
    ]

    const p1 = actions.attachDraftFiles('ses-img-a', batch1, { acceptsImages: true, agentName: 'Claude' })
    const p2 = actions.attachDraftFiles('ses-img-a', batch2, { acceptsImages: true, agentName: 'Claude' })
    assert.equal(getState().readingImages['ses-img-a'], 2)

    await actions.attachDraftFiles(
      'ses-img-b',
      [fakeFile('only-b.gif', 'image/gif', VALID_GIF_1X1)],
      { acceptsImages: true, agentName: 'Codex' },
    )
    assert.deepEqual(getState().draftImages['ses-img-b']?.map((i) => i.name), ['only-b.gif'])
    assert.equal(getState().draftImages['ses-img-a'], undefined)

    firstGate.resolve(toArrayBuffer(VALID_PNG_1X1))
    await Promise.all([p1, p2])

    assert.equal(getState().readingImages['ses-img-a'], undefined)
    assert.deepEqual(getState().draftImages['ses-img-a']?.map((i) => i.name), [
      'first.png',
      'mid-1.png',
      'mid-2.png',
      'mid-3.png',
      'mid-4.png',
      'sixth.png',
    ])
    assert.match(getState().composerErrors['ses-img-a'] ?? '', /seventh\.png.*6 张/)

    const mid2Id = getState().draftImages['ses-img-a']![2].id
    actions.removeDraftImage('ses-img-a', mid2Id)
    assert.deepEqual(getState().draftImages['ses-img-a']?.map((i) => i.name), [
      'first.png',
      'mid-1.png',
      'mid-3.png',
      'mid-4.png',
      'sixth.png',
    ])

    const sentIds = getState().draftImages['ses-img-a']!.slice(0, 4).map((i) => i.id)
    actions.removeDraftImages('ses-img-a', sentIds)
    assert.deepEqual(getState().draftImages['ses-img-a']?.map((i) => i.name), ['sixth.png'])

    const readStarted = deferred<void>()
    let readSignalAborted = false
    const pRemoved = actions.attachDraftFiles(
      'ses-img-b',
      [
        fakeFile('late.png', 'image/png', VALID_PNG_1X1, {
          read: (sig) =>
            new Promise<ArrayBuffer>((_res, rej) => {
              sig?.addEventListener(
                'abort',
                () => {
                  readSignalAborted = true
                  rej(new DOMException('Aborted', 'AbortError'))
                },
                { once: true },
              )
              readStarted.resolve()
            }),
        }),
      ],
      { acceptsImages: true, agentName: 'Codex' },
    )
    await waitFor(readStarted.promise, 'the late file read to start')
    actions.removeSession('ses-img-b')
    await pRemoved
    assert.equal(readSignalAborted, true)
    assert.equal(getState().draftImages['ses-img-b'], undefined)
    assert.equal(getState().readingImages['ses-img-b'], undefined)
  })
})

test('queued attachment batches report both PDF filenames in order and a new queue clears old errors', { timeout: 2_000 }, async () => {
  const sessionId = 'ses-queued-pdfs'
  actions.adoptSession(sessionRecord(sessionId))
  const attachPdf = (name: string) => actions.attachDraftFiles(
    sessionId, [fakeFile(name, 'application/pdf', PDF_HEADER)], { acceptsImages: true, agentName: 'Claude' },
  )
  try {
    await Promise.all([attachPdf('first.pdf'), attachPdf('second.pdf')])
    assert.match(getState().composerErrors[sessionId], /first\.pdf[^；]*暂不支持.*second\.pdf[^；]*暂不支持/)
    await attachPdf('new.pdf')
    const nextError = getState().composerErrors[sessionId]
    assert.match(nextError, /new\.pdf.*暂不支持/)
    assert.doesNotMatch(nextError, /first\.pdf|second\.pdf/)
  } finally {
    actions.removeSession(sessionId)
  }
})

test('restoreHubUserImages keeps native [图片] cut by startedAt during a live turn and shows Hub live image once', () => {
  const pngB64 = bytesToBase64(VALID_PNG_1X1)
  const hubLiveContent: ContentBlock[] = [
    { type: 'image', mimeType: 'image/png', data: pngB64 },
  ]

  // Hub's running turn started at ts = 5000.
  const hubLive: StoredEvent[] = [
    { kind: 'message', sessionId: 'ses_shared', role: 'user', content: hubLiveContent, seq: 1, ts: 5_000 },
    { kind: 'turn.start', sessionId: 'ses_shared', promptId: 'prm_live', seq: 2, ts: 5_000 },
  ]

  // Native history has an unidentifiable `[图片]` at ts = 5001 (`>= startedAt`), which `sharedTranscript` cuts out.
  const nativeHistory: StoredEvent[] = [
    { kind: 'message', sessionId: 'native_1', role: 'user', content: [{ type: 'text', text: '之前的话' }], seq: 1, ts: 4_000 },
    { kind: 'message', sessionId: 'native_1', role: 'user', content: [{ type: 'text', text: '[图片]' }], seq: 2, ts: 5_001 },
  ]

  const merged = restoreHubUserImages(
    sharedTranscript(nativeHistory, hubLive, 4_500),
    hubLive,
    nativeHistory,
  )

  const nativePlaceholders = merged.filter(
    (e) =>
      e.kind === 'message' &&
      e.sessionId === 'native_1' &&
      e.role === 'user' &&
      e.content.length === 1 &&
      e.content[0].type === 'text' &&
      e.content[0].text === '[图片]',
  )
  assert.equal(nativePlaceholders.length, 1)

  const hubImages = merged.filter(
    (e) => e.kind === 'message' && e.role === 'user' && e.content.some((b) => b.type === 'image'),
  )
  assert.equal(hubImages.length, 1)
  assert.deepEqual((hubImages[0] as Extract<StoredEvent, { kind: 'message' }>).content, hubLiveContent)
})

test('restoreHubUserImages never loses Hub image messages on failure/refresh/reopen and never misattributes native [图片]', () => {
  const pngB64 = bytesToBase64(VALID_PNG_1X1)
  const gifB64 = bytesToBase64(VALID_GIF_1X1)

  const hubSuccessContent: ContentBlock[] = [
    { type: 'text', text: '同样的话' },
    { type: 'image', mimeType: 'image/png', data: pngB64 },
  ]
  const hubFailedContent: ContentBlock[] = [
    { type: 'text', text: '同样的话' },
    { type: 'image', mimeType: 'image/gif', data: gifB64 },
  ]

  const nativeHistory: StoredEvent[] = [
    { kind: 'message', sessionId: 'native_1', role: 'user', content: [{ type: 'text', text: '同样的话' }], seq: 1, ts: 0 },
    { kind: 'message', sessionId: 'native_1', role: 'user', content: [{ type: 'text', text: '[图片]' }], seq: 2, ts: 0 },
    { kind: 'message', sessionId: 'native_1', role: 'assistant', content: [{ type: 'text', text: '桌面端旧回复' }], seq: 3, ts: 0 },
    { kind: 'message', sessionId: 'native_1', role: 'user', content: [{ type: 'text', text: '同样的话' }], seq: 4, ts: 500_005 },
    { kind: 'message', sessionId: 'native_1', role: 'user', content: [{ type: 'text', text: '[图片]' }], seq: 5, ts: 500_005 },
    { kind: 'message', sessionId: 'native_1', role: 'assistant', content: [{ type: 'text', text: '回复1' }], seq: 6, ts: 500_500 },
  ]

  const hubDuringTurn2: StoredEvent[] = [
    { kind: 'message', sessionId: 'ses_shared', role: 'user', content: hubSuccessContent, seq: 1, ts: 500_000 },
    { kind: 'turn.start', sessionId: 'ses_shared', promptId: 'prm_1', seq: 2, ts: 500_001 },
    { kind: 'turn.end', sessionId: 'ses_shared', promptId: 'prm_1', stopReason: 'end_turn', seq: 3, ts: 500_600 },
    { kind: 'message', sessionId: 'ses_shared', role: 'user', content: hubFailedContent, seq: 4, ts: 510_000 },
    { kind: 'turn.start', sessionId: 'ses_shared', promptId: 'prm_2', seq: 5, ts: 510_001 },
  ]

  const liveMerged = restoreHubUserImages(
    sharedTranscript(nativeHistory, hubDuringTurn2, 501_000),
    hubDuringTurn2,
    nativeHistory,
  )
  const liveHubCopies = liveMerged.filter(
    (e): e is Extract<StoredEvent, { kind: 'message' }> =>
      e.kind === 'message' && e.role === 'user' && e.content.some((b) => b.type === 'image'),
  )
  assert.equal(liveHubCopies.length, 2)
  assert.deepEqual(liveHubCopies.map((m) => m.content), [hubSuccessContent, hubFailedContent])

  const hubAfterFailedTurn2: StoredEvent[] = [
    ...hubDuringTurn2,
    { kind: 'error', sessionId: 'ses_shared', message: '桌面端冲突', seq: 6, ts: 510_050 },
    { kind: 'turn.end', sessionId: 'ses_shared', promptId: 'prm_2', stopReason: 'error', seq: 7, ts: 510_060 },
  ]

  const afterFailureAndRefresh = restoreHubUserImages(
    sharedTranscript(nativeHistory, hubAfterFailedTurn2, 520_000),
    hubAfterFailedTurn2,
    nativeHistory,
  )

  const nativePlaceholders = afterFailureAndRefresh.filter(
    (e) =>
      e.kind === 'message' &&
      e.sessionId === 'native_1' &&
      e.role === 'user' &&
      e.content.length === 1 &&
      e.content[0].type === 'text' &&
      e.content[0].text === '[图片]',
  )
  assert.equal(nativePlaceholders.length, 2)

  const keptHubImages = afterFailureAndRefresh.filter(
    (e): e is Extract<StoredEvent, { kind: 'message' }> =>
      e.kind === 'message' && e.role === 'user' && e.content.some((b) => b.type === 'image'),
  )
  assert.deepEqual(keptHubImages.map((m) => m.content), [hubSuccessContent, hubFailedContent])

  const failedMsgIdx = afterFailureAndRefresh.findIndex((e) => e === keptHubImages[1])
  const errIdx = afterFailureAndRefresh.findIndex((e) => e.kind === 'error')
  assert.ok(failedMsgIdx >= 0 && errIdx > failedMsgIdx)

  const reopened = restoreHubUserImages(
    sharedTranscript([...nativeHistory], hubAfterFailedTurn2.map((e) => ({ ...e })), 600_000),
    hubAfterFailedTurn2.map((e) => ({ ...e })),
    [...nativeHistory],
  )
  const reopenedImages = reopened.filter(
    (e): e is Extract<StoredEvent, { kind: 'message' }> =>
      e.kind === 'message' && e.role === 'user' && e.content.some((b) => b.type === 'image'),
  )
  assert.deepEqual(reopenedImages.map((m) => m.content), [hubSuccessContent, hubFailedContent])
})

test('store preserves the first Hub user image message across >2,000 live events and loadEvents truncation', async () => {
  const sessionId = 'ses-over-2000'
  const firstImageContent: ContentBlock[] = [
    { type: 'text', text: '第一张图' },
    { type: 'image', mimeType: 'image/png', data: bytesToBase64(VALID_PNG_1X1) },
  ]
  actions.applyMessage({
    type: 'hello',
    version: 'cap-image-test',
    cwdDefault: '/work',
    agents: [],
    sessions: [sessionRecord(sessionId)],
  })

  // 1. Live append path: seq 1 is an image message, followed by 2,100 non-image events.
  actions.applyMessage({
    type: 'event',
    event: { kind: 'message', sessionId, role: 'user', content: firstImageContent, seq: 1, ts: 100 },
  })
  for (let seq = 2; seq <= 2_101; seq += 1) {
    actions.applyMessage({
      type: 'event',
      event: { kind: 'log', sessionId, agentId: 'claude', level: 'info', text: `line-${seq}`, seq, ts: 100 + seq },
    })
  }

  const afterLive = getState().events[sessionId]
  assert.equal(afterLive[0]?.seq, 1)
  assert.deepEqual((afterLive[0] as Extract<StoredEvent, { kind: 'message' }>).content, firstImageContent)

  // 2. REST `loadEvents` path on refresh / reopen: 2,200 stored events returned from Hub.
  const storedFromHub: StoredEvent[] = [
    { kind: 'message', sessionId, role: 'user', content: firstImageContent, seq: 1, ts: 100 },
    ...Array.from({ length: 2_200 }, (_v, idx): StoredEvent => ({
      kind: 'log',
      sessionId,
      agentId: 'claude',
      level: 'info',
      text: `stored-${idx + 2}`,
      seq: idx + 2,
      ts: 102 + idx,
    })),
  ]

  actions.removeSession(sessionId)
  actions.applyMessage({
    type: 'hello',
    version: 'cap-image-reload',
    cwdDefault: '/work',
    agents: [],
    sessions: [sessionRecord(sessionId)],
  })

  const prevFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify(storedFromHub))) as typeof fetch
  try {
    await actions.loadEvents(sessionId)
  } finally {
    globalThis.fetch = prevFetch
  }

  const afterReload = getState().events[sessionId]
  assert.equal(afterReload[0]?.seq, 1)
  const nativeHistory: StoredEvent[] = [
    { kind: 'message', sessionId: 'native_2', role: 'assistant', content: [{ type: 'text', text: '很长对话后的回答' }], seq: 1, ts: 5_000 },
  ]
  const restored = restoreHubUserImages(
    sharedTranscript(nativeHistory, afterReload, 6_000),
    afterReload,
    nativeHistory,
  )
  const restoredImages = restored.filter(
    (e): e is Extract<StoredEvent, { kind: 'message' }> =>
      e.kind === 'message' && e.role === 'user' && e.content.some((b) => b.type === 'image'),
  )
  assert.equal(restoredImages.length, 1)
  assert.deepEqual(restoredImages[0].content, firstImageContent)
  assert.ok(imageDataUri(firstImageContent[1] as Extract<ContentBlock, { type: 'image' }>)?.startsWith('data:image/png;base64,'))
})

test('imageDataUri builds safe raster data URIs and rejects SVG or non-base64 payloads', () => {
  const b64 = bytesToBase64(VALID_PNG_1X1)
  assert.equal(detectImageMimeType(VALID_PNG_1X1), 'image/png')
  assert.equal(imageDataUri({ mimeType: 'image/png', data: b64 }), `data:image/png;base64,${b64}`)
  assert.equal(imageDataUri({ mimeType: 'image/svg+xml', data: b64 }), null)
  assert.equal(imageDataUri({ mimeType: 'image/png', data: `data:image/png;base64,${b64}` }), null)
  assert.equal(imageDataUri({ mimeType: 'image/png', data: '<script>' }), null)
})

test('prepareImageFiles lets the file header decide the format when the declared type or extension disagrees', async () => {
  await withImageDecoder(defaultBrowserBitmapStub, async () => {
    const result = await prepareImageFiles([
      fakeFile('dragged-shot', 'application/octet-stream', VALID_PNG_1X1),
      fakeFile('notes.txt', 'text/plain', VALID_JPEG_1X1),
      fakeFile('mislabeled.png', 'image/png', VALID_GIF_1X1),
      fakeFile('real.webp', '', VALID_WEBP_1X1),
      fakeFile('clip.mov', 'video/quicktime', BMP_HEADER),
      fakeFile('paper.pdf', 'application/pdf', BMP_HEADER),
    ])

    assert.equal(result.status, 'ok')
    assert.deepEqual(
      result.accepted.map((img) => ({ name: img.name, mimeType: img.mimeType })),
      [
        { name: 'dragged-shot', mimeType: 'image/png' },
        { name: 'notes.txt', mimeType: 'image/jpeg' },
        { name: 'mislabeled.png', mimeType: 'image/gif' },
        { name: 'real.webp', mimeType: 'image/webp' },
      ],
    )
    assert.deepEqual(
      result.rejections.map((r) => r.name),
      ['clip.mov', 'paper.pdf'],
    )
    assert.match(result.errors[0], /clip\.mov.*暂不支持/)
    assert.match(result.errors[1], /paper\.pdf.*PDF.*暂不支持/)
  })
})

const turnStart = (sessionId: string, seq: number, promptId: string): StoredEvent => ({
  kind: 'turn.start', sessionId, seq, ts: seq, promptId,
})

test('live and replayed retries send the hub question and original image after ACP user chunks', { timeout: 2_000 }, async () => {
  const sessionId = 'ses-retry-acp'
  const text = '请解释这张图中的波形'
  const image = { mimeType: 'image/png', data: bytesToBase64(VALID_PNG_1X1) }
  const events: StoredEvent[] = [
    { kind: 'message', role: 'user', sessionId, seq: 1, ts: 1, content: [
      { type: 'text', text }, { type: 'image', ...image },
    ] },
    turnStart(sessionId, 2, 'waveform'),
    { kind: 'message', role: 'user', sessionId, seq: 3, ts: 3, content: [{ type: 'text', text: '波形' }] },
    { kind: 'message', role: 'user', sessionId, seq: 4, ts: 4, content: [{ type: 'text', text: '[image]' }] },
    { kind: 'error', sessionId, seq: 5, ts: 5, message: '回答失败' },
    { kind: 'session.updated', sessionId, seq: 6, ts: 6, patch: { status: 'error', error: '回答失败' } },
    { kind: 'turn.end', sessionId, seq: 7, ts: 7, promptId: 'waveform', stopReason: 'error' },
  ]
  const posted: unknown[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (_input, init) => {
    if (init?.method === 'POST') {
      posted.push(JSON.parse(String(init.body)))
      return Response.json({ promptId: 'retry' })
    }
    return Response.json(events)
  }
  const retry = async () => {
    const target = getState().retryPositions[sessionId]?.message
    assert.ok(target)
    const prompt = lastUserPrompt([target])
    assert.ok(prompt?.ok)
    await api.prompt(sessionId, prompt.text, prompt.images)
  }
  try {
    actions.adoptSession(sessionRecord(sessionId))
    for (const event of events) actions.applyMessage({ type: 'event', event })
    await retry()
    actions.removeSession(sessionId)
    actions.adoptSession(sessionRecord(sessionId))
    await actions.loadEvents(sessionId)
    await retry()
    assert.deepEqual(posted, [{ text, images: [image] }, { text, images: [image] }])

    // An unpaired start must invalidate the old turn even though its image remains visible.
    const unpaired = turnStart(sessionId, 8, 'unknown')
    actions.applyMessage({ type: 'event', event: unpaired })
    assert.equal(getState().retryPositions[sessionId]?.message, null)
    events.push(unpaired)
    await actions.loadEvents(sessionId)
    assert.equal(getState().retryPositions[sessionId]?.message, null)
  } finally {
    globalThis.fetch = previousFetch
    actions.removeSession(sessionId)
  }
})

test('a failed plain-text question after an image question never makes retry resend the old image', async () => {
  const sessionId = 'ses-retry-target'
  const imageContent: ContentBlock[] = [
    { type: 'text', text: '问题 A' },
    { type: 'image', mimeType: 'image/png', data: bytesToBase64(VALID_PNG_1X1) },
  ]
  const textContent: ContentBlock[] = [{ type: 'text', text: '问题 B' }]
  const failedTail = (from: number, count: number): StoredEvent[] =>
    Array.from({ length: count }, (_v, idx): StoredEvent => ({
      kind: 'log',
      sessionId,
      agentId: 'claude',
      level: 'info',
      text: `after-b-${from + idx}`,
      seq: from + idx,
      ts: 1_000 + from + idx,
    }))
  const retryOf = (): ReturnType<typeof lastUserPrompt> => {
    const target = getState().retryPositions[sessionId]?.message
    return target ? lastUserPrompt([target]) : null
  }
  const failure = (seq: number): StoredEvent => ({
    kind: 'session.updated', sessionId, patch: { status: 'error', error: '回答失败' }, seq, ts: seq,
  })
  const hello = (version: string): void =>
    actions.applyMessage({
      type: 'hello',
      version,
      cwdDefault: '/work',
      agents: [],
      sessions: [sessionRecord(sessionId)],
    })

  actions.removeSession(sessionId)
  hello('retry-target-live')

  // 1. Live append: A (image), then B (text only), then 2,100 events after B.
  const turns: StoredEvent[] = [
    { kind: 'message', sessionId, role: 'user', content: imageContent, seq: 1, ts: 100 },
    turnStart(sessionId, 2, 'A'),
    { kind: 'turn.end', sessionId, seq: 3, ts: 103, promptId: 'A', stopReason: 'completed' },
    { kind: 'message', sessionId, role: 'user', content: textContent, seq: 4, ts: 200 },
    turnStart(sessionId, 5, 'B'),
  ]
  for (const event of [...turns, ...failedTail(6, 2_100), failure(2_106)]) {
    actions.applyMessage({ type: 'event', event })
  }

  const afterLive = getState().events[sessionId]
  assert.ok(afterLive.length < 2_102)
  assert.equal(getState().sessions.find((s) => s.id === sessionId)?.status, 'error')
  assert.deepEqual(retryOf(), { ok: true, text: '问题 B', images: [] })
  assert.ok(afterLive.some((e) => e.kind === 'message' && e.content.some((b) => b.type === 'image')))

  // 2. Refresh / reopen: the hub returns the same long history and the store caps it again.
  const stored: StoredEvent[] = [
    ...turns,
    ...failedTail(6, 2_200),
    failure(2_206),
  ]
  actions.removeSession(sessionId)
  hello('retry-target-reload')
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify(stored))) as typeof fetch
  try {
    await actions.loadEvents(sessionId)
  } finally {
    globalThis.fetch = prevFetch
  }
  assert.deepEqual(retryOf(), { ok: true, text: '问题 B', images: [] })

  // 3. A newer question replaces B as the pinned target; B is not kept any longer than needed.
  actions.applyMessage({
    type: 'event',
    event: { kind: 'message', sessionId, role: 'user', content: [{ type: 'text', text: '问题 C' }], seq: 3_000, ts: 9_000 },
  })
  actions.applyMessage({ type: 'event', event: turnStart(sessionId, 3_001, 'C') })
  for (const event of failedTail(3_002, 2_100)) actions.applyMessage({ type: 'event', event })
  const afterC = getState().events[sessionId]
  assert.deepEqual(retryOf(), { ok: true, text: '问题 C', images: [] })
  assert.equal(
    afterC.some((e) => e.kind === 'message' && e.role === 'user' && e.content.some((b) => b.type === 'text' && b.text === '问题 B')),
    false,
  )
})

test('retry stays disabled across event gaps and reconnects until history confirms the latest question', { timeout: 2_000 }, async () => {
  const sessionId = 'ses-retry-gap'
  const a: StoredEvent = {
    kind: 'message', sessionId, role: 'user', seq: 1, ts: 1,
    content: [{ type: 'image', mimeType: 'image/png', data: bytesToBase64(VALID_PNG_1X1) }],
  }
  const b: StoredEvent = {
    kind: 'message', sessionId, role: 'user', seq: 3, ts: 3, content: [{ type: 'text', text: 'B' }],
  }
  const failure: StoredEvent = {
    kind: 'session.updated', sessionId, seq: 5, ts: 5, patch: { status: 'error', error: '回答失败' },
  }
  const startA = turnStart(sessionId, 2, 'A')
  const startB = turnStart(sessionId, 4, 'B')
  const history = [a, startA, b, startB, failure]
  const target = () => getState().retryPositions[sessionId]?.message ?? null
  const prevFetch = globalThis.fetch
  const snapshot = deferred<Response>()
  try {
    actions.setConnection('open')
    actions.adoptSession(sessionRecord(sessionId))
    actions.applyMessage({ type: 'event', event: a })
    assert.equal(target(), null)
    actions.applyMessage({ type: 'event', event: startA })
    assert.equal(target(), a)

    // The socket missed B. Neither the old thumbnail nor an earlier REST response identifies the failed turn.
    actions.applyMessage({ type: 'event', event: startB })
    actions.applyMessage({ type: 'event', event: failure })
    assert.equal(target(), null)
    globalThis.fetch = async () => new Response(JSON.stringify([a, startA]))
    await actions.loadEvents(sessionId)
    assert.equal(target(), null)

    // REST supplies the missing question while the next sequence, its turn.start, is already live.
    globalThis.fetch = async () => new Response(JSON.stringify([a, startA, b]))
    await actions.loadEvents(sessionId)
    assert.deepEqual(target(), b)
    actions.applyMessage({ type: 'event', event: a })
    assert.deepEqual(target(), b)

    globalThis.fetch = () => snapshot.promise
    const beforeDisconnect = actions.loadEvents(sessionId)
    actions.setConnection('closed')
    actions.setConnection('open')
    snapshot.resolve(new Response(JSON.stringify(history)))
    await beforeDisconnect
    assert.equal(target(), null)

    globalThis.fetch = async () => new Response(JSON.stringify(history))
    await actions.loadEvents(sessionId)
    assert.deepEqual(target(), b)
  } finally {
    globalThis.fetch = prevFetch
    actions.removeSession(sessionId)
  }
})
