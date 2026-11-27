import type {
  AgentDescriptor,
  ContentBlock,
  ImageInput,
  StoredEvent,
  TridentErrorCode,
} from '@trident/protocol'

/** Allowed MIME types for user prompt image attachments. */
export const ALLOWED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

/** Union of image MIME types accepted by the hub. */
export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number]

/** Maximum number of images permitted in a single user prompt. */
export const MAX_PROMPT_IMAGES = 6

/** Maximum file byte size permitted for a single attached image (5 MB, decimal, as the hub enforces). */
export const MAX_PROMPT_IMAGE_BYTES = 5_000_000

/** File picker `accept` attribute matching the hub's image whitelist. */
export const IMAGE_INPUT_ACCEPT = ALLOWED_IMAGE_MIME_TYPES.join(',')

const DEFAULT_READ_TIMEOUT_MS = 15_000
const LIVE_SEQ_OFFSET = 1_000_000
const ALLOWED_SET: ReadonlySet<string> = new Set(ALLOWED_IMAGE_MIME_TYPES)
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Minimal browser `File` / `Blob` shape supporting abortable reads and Node unit tests. */
export type FileLike = {
  readonly name: string
  readonly type: string
  readonly size: number
  stream?: () => ReadableStream<Uint8Array>
  arrayBuffer(signal?: AbortSignal): Promise<ArrayBuffer>
}

/** Minimal `DataTransferItem` shape for clipboard and drag-and-drop extraction. */
export type DataTransferItemLike = {
  readonly kind: string
  readonly type: string
  getAsFile(): FileLike | null
}

/** Minimal `DataTransfer` shape for paste and drop handlers. */
export type DataTransferLike = {
  readonly types?: ArrayLike<string> | Iterable<string>
  readonly items?: ArrayLike<DataTransferItemLike> | Iterable<DataTransferItemLike>
  readonly files?: ArrayLike<FileLike> | Iterable<FileLike>
}

/** One validated image attached to a session's unsent composer draft. */
export type DraftImage = ImageInput & {
  id: string
  name: string
  size: number
}

/** Per-file validation or read/decode failure carrying a stable protocol error code. */
export type ImageFileRejection = {
  name: string
  code: Extract<TridentErrorCode, 'bad_request' | 'timeout' | 'not_supported'>
  reason: string
}

/** Structured result of `prepareImageFiles`, avoiding custom thrown browser error classes. */
export type PrepareImagesResult =
  | {
      status: 'ok'
      accepted: DraftImage[]
      errors: string[]
      rejections: ImageFileRejection[]
    }
  | {
      status: 'cancelled'
      code: Extract<TridentErrorCode, 'cancelled'>
      message: string
    }

type BoundedOutcome<T> =
  | { status: 'ok'; value: T }
  | { status: 'cancelled'; code: Extract<TridentErrorCode, 'cancelled'> }
  | { status: 'timeout'; code: Extract<TridentErrorCode, 'timeout'> }
  | { status: 'error'; cause: unknown }

let nextDraftImageSeq = 0

const newDraftImageId = (): string => {
  nextDraftImageSeq += 1
  return `img_${Date.now().toString(36)}_${nextDraftImageSeq.toString(36)}`
}

const formatBytes = (bytes: number): string => {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`
  if (bytes >= 1000) return `${Math.ceil(bytes / 1000)} KB`
  return `${bytes} B`
}

const fileDisplayName = (rawName: string, index: number): string => {
  const trimmed = rawName.trim()
  return trimmed.length > 0 ? trimmed : `图片 ${index + 1}`
}

const extensionOf = (filename: string): string => {
  const trimmed = filename.trim()
  const dot = trimmed.lastIndexOf('.')
  return dot > 0 && dot < trimmed.length - 1 ? trimmed.slice(dot).toLowerCase() : ''
}

const isPdfSignature = (bytes: Uint8Array): boolean =>
  bytes.length >= 5 &&
  bytes[0] === 0x25 &&
  bytes[1] === 0x50 &&
  bytes[2] === 0x44 &&
  bytes[3] === 0x46 &&
  bytes[4] === 0x2d

const copyToArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const copy = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(copy).set(bytes)
  return copy
}

const runBounded = async <T>(
  start: (abortSignal: AbortSignal) => Promise<T>,
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<BoundedOutcome<T>> => {
  if (callerSignal?.aborted) return { status: 'cancelled', code: 'cancelled' }

  const stepController = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let onCallerAbort: (() => void) | null = null

  try {
    const guard = new Promise<'cancelled' | 'timeout'>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        stepController.abort()
        resolve('timeout')
      }, timeoutMs)
      if (callerSignal) {
        onCallerAbort = () => {
          stepController.abort()
          resolve('cancelled')
        }
        callerSignal.addEventListener('abort', onCallerAbort, { once: true })
      }
    })

    const work = start(stepController.signal).then(
      (value): BoundedOutcome<T> => ({ status: 'ok', value }),
      (cause: unknown): BoundedOutcome<T> => ({ status: 'error', cause }),
    )

    const winner = await Promise.race([work, guard])
    if (winner === 'cancelled' || callerSignal?.aborted) {
      return { status: 'cancelled', code: 'cancelled' }
    }
    if (winner === 'timeout' || timedOut) {
      return { status: 'timeout', code: 'timeout' }
    }
    return winner
  } finally {
    if (timer !== null) clearTimeout(timer)
    if (callerSignal && onCallerAbort) callerSignal.removeEventListener('abort', onCallerAbort)
  }
}

const readWithFileReader = (blob: Blob, signal: AbortSignal): Promise<Uint8Array> =>
  new Promise<Uint8Array>((resolve, reject) => {
    const reader = new globalThis.FileReader()
    let settled = false

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
      reader.onload = null
      reader.onerror = null
      reader.onabort = null
    }

    const onAbort = (): void => {
      if (settled) return
      settled = true
      cleanup()
      try {
        reader.abort()
      } catch {
        // Ignore host state errors if the reader already completed.
      }
      reject(new DOMException('Aborted', 'AbortError'))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      onAbort()
      return
    }

    reader.onload = () => {
      if (settled) return
      settled = true
      cleanup()
      const result = reader.result
      if (result instanceof ArrayBuffer) resolve(new Uint8Array(result))
      else reject(new Error('Invalid FileReader result'))
    }
    reader.onerror = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(reader.error ?? new Error('FileReader failed'))
    }
    reader.onabort = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new DOMException('Aborted', 'AbortError'))
    }

    reader.readAsArrayBuffer(blob)
  })

const readWithReadableStream = async (
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<Uint8Array> => {
  const reader = stream.getReader()
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', onAbort, { once: true })

  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      if (signal.aborted) {
        await reader.cancel().catch(() => undefined)
        throw new DOMException('Aborted', 'AbortError')
      }
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.byteLength
      // Stop reading immediately if the stream exceeds the 5 MB limit by one byte.
      if (total > MAX_PROMPT_IMAGE_BYTES + 1) {
        await reader.cancel().catch(() => undefined)
        break
      }
    }
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
    if (chunks.length === 1) return chunks[0]
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  } finally {
    signal.removeEventListener('abort', onAbort)
    reader.releaseLock()
  }
}

const readFileBytesAbortable = async (file: FileLike, signal: AbortSignal): Promise<Uint8Array> => {
  if (
    typeof globalThis.FileReader === 'function' &&
    typeof Blob !== 'undefined' &&
    file instanceof Blob
  ) {
    return readWithFileReader(file, signal)
  }
  if (typeof file.stream === 'function') {
    return readWithReadableStream(file.stream(), signal)
  }
  const buffer = await file.arrayBuffer(signal)
  return new Uint8Array(buffer)
}

const decodeWithImageElement = (
  blob: Blob,
  mimeType: AllowedImageMimeType,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const ImageCtor = globalThis.Image
    if (typeof ImageCtor !== 'function') {
      resolve(false)
      return
    }

    const canObjectUrl =
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function' &&
      typeof URL.revokeObjectURL === 'function'
    const objectUrl = canObjectUrl ? URL.createObjectURL(blob) : null
    const src = objectUrl ?? `data:${mimeType};base64,${bytesToBase64(bytes)}`
    const img = new ImageCtor()
    let settled = false

    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      img.onload = null
      img.onerror = null
      img.src = ''
      if (objectUrl) URL.revokeObjectURL(objectUrl)
      resolve(ok)
    }

    const onAbort = (): void => finish(false)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) {
      finish(false)
      return
    }

    const hasValidSize = (): boolean =>
      (img.naturalWidth || img.width) > 0 && (img.naturalHeight || img.height) > 0

    // A load event can expose dimensions before the browser finishes decoding.
    const canDecode = typeof img.decode === 'function'
    if (!canDecode) img.onload = () => finish(hasValidSize())
    img.onerror = () => finish(false)
    img.src = src

    if (canDecode) {
      img.decode().then(
        () => finish(hasValidSize()),
        () => finish(false),
      )
    }
  })

type DecodeVerdict = 'ok' | 'invalid' | 'unavailable'

const decodeInBrowser = async (
  bytes: Uint8Array,
  mimeType: AllowedImageMimeType,
  signal: AbortSignal,
): Promise<DecodeVerdict> => {
  // Only `HTMLImageElement` is used: clearing `img.src` and revoking its object URL really stops an
  // in-flight decode when `signal` fires. `createImageBitmap` takes no signal, so a cancelled or
  // timed-out decode would keep running (and could overlap the next one); without `Image` we
  // report that decoding is unavailable instead of pretending it can be cancelled.
  if (typeof globalThis.Image !== 'function') return 'unavailable'
  const blob = new Blob([copyToArrayBuffer(bytes)], { type: mimeType })
  return (await decodeWithImageElement(blob, mimeType, bytes, signal)) ? 'ok' : 'invalid'
}

/** Narrow a string to one of the four hub-supported raster image MIME types. */
export function isAllowedImageMimeType(mimeType: string): mimeType is AllowedImageMimeType {
  return ALLOWED_SET.has(mimeType)
}

/** Whether an agent backend advertises support for user prompt images (defaults to false). */
export function agentAcceptsImages(
  descriptor: Pick<AgentDescriptor, 'acceptsImages'> | null | undefined,
): boolean {
  return descriptor?.acceptsImages === true
}

/** Shared Chinese explanation shown on disabled button, drag-drop, paste and retry when an employee rejects images. */
export function imageUnsupportedReason(agentName: string): string {
  return `${agentName} 暂不收图，仅支持发送文字`
}

/** Why the composer's attachment button is disabled right now, or null when files may be chosen. */
export function attachButtonDisabledReason(input: {
  closed: boolean
  sending: boolean
  acceptsImages: boolean
  agentName: string
  imageCount: number
}): string | null {
  if (input.closed) return '这个会话已经关闭'
  if (!input.acceptsImages) return imageUnsupportedReason(input.agentName)
  if (input.sending) return '正在发送…'
  if (input.imageCount >= MAX_PROMPT_IMAGES) return `每条消息最多添加 ${MAX_PROMPT_IMAGES} 张图片`
  return null
}

/** Guard `@` hand-off so attached or still-loading images are never silently left behind. */
export function mentionWithImagesError(hasImages: boolean, readingImages = false): string | null {
  return hasImages || readingImages
    ? '带 @ 的转交只支持文字，请先移除图片或直接发送给当前员工'
    : null
}

/** Guard in-turn follow-up queueing, which only carries text. */
export function queueWithImagesError(hasImages: boolean, readingImages = false): string | null {
  return hasImages || readingImages ? '排队只支持文字，请等本轮结束后再发送图片' : null
}

/** Guard shared Claude session parking per contract §6: parking is text-only and must keep attachments. */
export function parkWithImagesError(hasImages: boolean, readingImages = false): string | null {
  return hasImages || readingImages ? '暂存只支持文字' : null
}

/** Guard desktop clipboard hand-over so images in the composer are never lost or split from text. */
export function carryWithImagesError(hasImages: boolean, readingImages = false): string | null {
  return hasImages || readingImages
    ? '带到桌面版发只支持文字，请先移除图片或等桌面版放开后在这里发送'
    : null
}

/** Inspect magic bytes to verify the payload starts with a PNG, JPEG, WebP or GIF header. */
export function detectImageMimeType(bytes: Uint8Array): AllowedImageMimeType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return null
}

/** Encode bytes into canonical raw base64 without a `data:` prefix or call-stack overflow. */
export function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize)))
  }
  return btoa(chunks.join(''))
}

/** Check canonical base64 and decoded file byte limit without allocating a full decoded buffer. */
export function isValidImageBase64(data: string, maxBytes = MAX_PROMPT_IMAGE_BYTES): boolean {
  if (typeof data !== 'string' || data.length === 0 || data.startsWith('data:')) return false
  if (data.length > 4 * Math.ceil(maxBytes / 3) || data.length % 4 !== 0) return false
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false

  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  const byteLength = (data.length / 4) * 3 - padding
  if (byteLength <= 0 || byteLength > maxBytes) return false

  if (padding === 2) {
    const sextet = BASE64_ALPHABET.indexOf(data[data.length - 3])
    if (sextet < 0 || (sextet & 0b1111) !== 0) return false
  } else if (padding === 1) {
    const sextet = BASE64_ALPHABET.indexOf(data[data.length - 2])
    if (sextet < 0 || (sextet & 0b11) !== 0) return false
  }
  return true
}

/** Build a safe `data:` URI for rendering an image block, or null if MIME or base64 is unsafe. */
export function imageDataUri(image: ImageInput): string | null {
  if (!image || !isAllowedImageMimeType(image.mimeType) || typeof image.data !== 'string') {
    return null
  }
  const clean = image.data.replace(/\s+/gu, '')
  if (clean.length === 0 || clean.startsWith('data:') || !/^[A-Za-z0-9+/]+=*$/.test(clean)) {
    return null
  }
  return `data:${image.mimeType};base64,${clean}`
}

/** Strip UI metadata before sending `ImageInput[]` to the hub. */
export function toImageInputs(images: readonly DraftImage[]): ImageInput[] {
  return images.map(({ mimeType, data }) => ({ mimeType, data }))
}

/** Whether a drag event carries OS files rather than selected page text or UI elements. */
export function hasDraggedFiles(dataTransfer: DataTransferLike | null | undefined): boolean {
  if (!dataTransfer) return false
  if (dataTransfer.types && Array.from(dataTransfer.types).includes('Files')) return true
  if (dataTransfer.items) {
    return Array.from(dataTransfer.items).some((item) => item.kind === 'file')
  }
  return false
}

/** Extract dropped files in user order from a `drop` event's `DataTransfer`. */
export function extractDroppedFiles(dataTransfer: DataTransferLike | null | undefined): FileLike[] {
  if (!dataTransfer) return []
  if (dataTransfer.files) {
    const direct = Array.from(dataTransfer.files)
    if (direct.length > 0) return direct
  }
  if (!dataTransfer.items) return []
  const extracted: FileLike[] = []
  for (const item of Array.from(dataTransfer.items)) {
    if (item.kind !== 'file') continue
    const file = item.getAsFile()
    if (file) extracted.push(file)
  }
  return extracted
}

/** Extract pasted files from `clipboardData`; returns empty for plain-text or HTML-only paste. */
export function extractClipboardFiles(clipboardData: DataTransferLike | null | undefined): FileLike[] {
  if (!clipboardData) return []
  if (clipboardData.items) {
    const fromItems: FileLike[] = []
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file) fromItems.push(file)
    }
    if (fromItems.length > 0) return fromItems
  }
  return clipboardData.files ? Array.from(clipboardData.files) : []
}

const unsupportedTypeReason = (name: string, rawType: string, ext: string): string => {
  if (rawType === 'application/pdf' || ext === '.pdf') {
    return `「${name}」是 PDF 文件，暂不支持，仅支持 PNG、JPEG、WebP 和 GIF 图片`
  }
  return `「${name}」格式暂不支持，仅支持 PNG、JPEG、WebP 和 GIF 图片`
}

/**
 * Validate, browser-decode and encode selected, pasted or dropped files into ordered `DraftImage`s.
 * Requires actual file headers to match PNG/JPEG/WebP/GIF, enforces the 5 MB file-byte limit and
 * 6-image cap, and supports mid-read / mid-decode cancellation and deadlines.
 */
export async function prepareImageFiles(
  files: readonly FileLike[],
  opts?: { existingCount?: number; signal?: AbortSignal; readTimeoutMs?: number },
): Promise<PrepareImagesResult> {
  const existingCount = opts?.existingCount ?? 0
  const signal = opts?.signal
  const readTimeoutMs = opts?.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS
  if (signal?.aborted) {
    return { status: 'cancelled', code: 'cancelled', message: '图片读取已取消' }
  }

  const accepted: DraftImage[] = []
  const errors: string[] = []
  const rejections: ImageFileRejection[] = []

  const rejectFile = (
    name: string,
    code: ImageFileRejection['code'],
    reason: string,
  ): void => {
    errors.push(reason)
    rejections.push({ name, code, reason })
  }

  for (let index = 0; index < files.length; index += 1) {
    if (signal?.aborted) {
      return { status: 'cancelled', code: 'cancelled', message: '图片读取已取消' }
    }
    const file = files[index]
    const name = fileDisplayName(file.name, index)
    const rawType = file.type.trim().toLowerCase()
    const normalizedType = rawType === 'image/jpg' ? 'image/jpeg' : rawType
    const ext = extensionOf(file.name)

    // The declared MIME type and extension are only used to word a rejection: pasted and dragged
    // files often carry a wrong or empty type, so the file header alone decides the format.
    if (file.size === 0) {
      rejectFile(name, 'bad_request', `「${name}」是空文件，无法作为图片发送`)
      continue
    }
    if (file.size > MAX_PROMPT_IMAGE_BYTES) {
      rejectFile(name, 'bad_request', `「${name}」超过 5 MB 大小限制（当前 ${formatBytes(file.size)}）`)
      continue
    }
    if (existingCount + accepted.length >= MAX_PROMPT_IMAGES) {
      rejectFile(
        name,
        'bad_request',
        `「${name}」超出数量限制（每条消息最多 ${MAX_PROMPT_IMAGES} 张图片）`,
      )
      continue
    }

    const readResult = await runBounded(
      (stepSignal) => readFileBytesAbortable(file, stepSignal),
      signal,
      readTimeoutMs,
    )
    if (readResult.status === 'cancelled') {
      return { status: 'cancelled', code: 'cancelled', message: '图片读取已取消' }
    }
    if (readResult.status === 'timeout') {
      rejectFile(name, 'timeout', `「${name}」读取超时，请确认文件已在本地后重试`)
      continue
    }
    if (readResult.status === 'error') {
      rejectFile(name, 'bad_request', `「${name}」无法读取（文件可能已损坏或是文件夹）`)
      continue
    }

    const bytes = readResult.value
    if (bytes.byteLength === 0) {
      rejectFile(name, 'bad_request', `「${name}」是空文件，无法作为图片发送`)
      continue
    }
    if (bytes.byteLength > MAX_PROMPT_IMAGE_BYTES) {
      rejectFile(
        name,
        'bad_request',
        `「${name}」超过 5 MB 大小限制（当前 ${formatBytes(bytes.byteLength)}）`,
      )
      continue
    }

    if (isPdfSignature(bytes)) {
      rejectFile(
        name,
        'bad_request',
        `「${name}」是 PDF 文件，暂不支持，仅支持 PNG、JPEG、WebP 和 GIF 图片`,
      )
      continue
    }

    // Require actual file content to match one of the four whitelisted formats so a renamed BMP/ICO/AVIF
    // that the browser happens to decode can never be sent disguised as PNG/JPEG/WebP/GIF.
    const magicMime = detectImageMimeType(bytes)
    if (magicMime === null) {
      rejectFile(name, 'bad_request', unsupportedTypeReason(name, normalizedType, ext))
      continue
    }

    const decodeResult = await runBounded(
      (stepSignal) => decodeInBrowser(bytes, magicMime, stepSignal),
      signal,
      readTimeoutMs,
    )
    if (decodeResult.status === 'cancelled') {
      return { status: 'cancelled', code: 'cancelled', message: '图片读取已取消' }
    }
    if (decodeResult.status === 'timeout') {
      rejectFile(name, 'timeout', `「${name}」解码超时，请重试`)
      continue
    }
    if (decodeResult.status === 'ok' && decodeResult.value === 'unavailable') {
      rejectFile(name, 'not_supported', `「${name}」当前环境无法解码图片，暂时不能添加`)
      continue
    }
    if (decodeResult.status === 'error' || decodeResult.value !== 'ok') {
      rejectFile(name, 'bad_request', `「${name}」文件内容已损坏或无法解码为有效图片`)
      continue
    }

    accepted.push({
      id: newDraftImageId(),
      name,
      size: bytes.byteLength,
      mimeType: magicMime,
      data: bytesToBase64(bytes),
    })
  }

  return { status: 'ok', accepted, errors, rejections }
}

const hasImageBlock = (content: readonly ContentBlock[]): boolean =>
  content.some((block) => block.type === 'image')

/** Whether an event is a Hub-stored user message carrying at least one image block. */
export function isUserImageMessage(
  event: StoredEvent,
): event is Extract<StoredEvent, { kind: 'message' }> {
  return event.kind === 'message' && event.role === 'user' && hasImageBlock(event.content)
}

const isNativeImagePlaceholder = (
  event: StoredEvent,
): event is Extract<StoredEvent, { kind: 'message' }> =>
  event.kind === 'message' &&
  event.role === 'user' &&
  !hasImageBlock(event.content) &&
  event.content.some((block) => block.type === 'text' && block.text.includes('[图片]'))

const isSameNativeEvent = (
  existing: StoredEvent,
  nativeEvent: Extract<StoredEvent, { kind: 'message' }>,
): boolean =>
  existing === nativeEvent ||
  (existing.kind === 'message' &&
    existing.sessionId === nativeEvent.sessionId &&
    existing.seq === nativeEvent.seq)

const isSameHubImageEvent = (
  mergedEvent: StoredEvent,
  hubEvent: Extract<StoredEvent, { kind: 'message' }>,
): boolean =>
  mergedEvent === hubEvent ||
  (mergedEvent.kind === 'message' &&
    mergedEvent.role === 'user' &&
    (mergedEvent.content === hubEvent.content ||
      (mergedEvent.sessionId === hubEvent.sessionId &&
        (mergedEvent.seq === hubEvent.seq || mergedEvent.seq === hubEvent.seq + LIVE_SEQ_OFFSET) &&
        hasImageBlock(mergedEvent.content))))

const shouldPlaceNativePlaceholderBefore = (
  nativeEvent: Extract<StoredEvent, { kind: 'message' }>,
  candidate: StoredEvent,
): boolean => {
  if (
    'sessionId' in candidate &&
    candidate.sessionId === nativeEvent.sessionId &&
    candidate.seq < LIVE_SEQ_OFFSET
  ) {
    return candidate.seq > nativeEvent.seq
  }
  if (nativeEvent.ts > 0 && candidate.ts > 0) {
    return candidate.ts > nativeEvent.ts
  }
  return false
}

const shouldPlaceHubImageBefore = (
  hubEvent: Extract<StoredEvent, { kind: 'message' }>,
  candidate: StoredEvent,
): boolean => {
  const liftedSeq = hubEvent.seq + LIVE_SEQ_OFFSET
  if (candidate.seq > LIVE_SEQ_OFFSET) {
    return candidate.seq > liftedSeq
  }
  if (hubEvent.ts > 0 && candidate.ts > 0) {
    if (candidate.ts > hubEvent.ts) return true
    if (
      candidate.ts === hubEvent.ts &&
      !(candidate.kind === 'message' && candidate.role === 'user')
    ) {
      return true
    }
  }
  return false
}

/**
 * Preserve both unidentifiable native `[图片]` placeholders (even when `sharedTranscript` cut at
 * `startedAt` during a live turn) and every Hub-persisted user image message across failures,
 * refreshes and reopens, while deduplicating Hub's live tail.
 */
export function restoreHubUserImages(
  merged: readonly StoredEvent[],
  hubEvents: readonly StoredEvent[],
  nativeHistory?: readonly StoredEvent[] | null,
): StoredEvent[] {
  const result = [...merged]

  if (nativeHistory && nativeHistory.length > 0) {
    const cutNativePlaceholders = nativeHistory.filter(
      (event): event is Extract<StoredEvent, { kind: 'message' }> =>
        isNativeImagePlaceholder(event) &&
        !result.some((existing) => isSameNativeEvent(existing, event)),
    )
    let minNativeIndex = 0
    for (const placeholder of cutNativePlaceholders) {
      let insertAt = result.length
      for (let i = minNativeIndex; i < result.length; i += 1) {
        if (shouldPlaceNativePlaceholderBefore(placeholder, result[i])) {
          insertAt = i
          break
        }
      }
      result.splice(insertAt, 0, placeholder)
      minNativeIndex = insertAt + 1
    }
  }

  if (hubEvents.length === 0) return result

  const missingHubMessages = hubEvents.filter(
    (event): event is Extract<StoredEvent, { kind: 'message' }> =>
      isUserImageMessage(event) &&
      !result.some((existing) => isSameHubImageEvent(existing, event)),
  )

  if (missingHubMessages.length === 0) return result

  let minIndex = 0
  for (const hubMsg of missingHubMessages) {
    const lifted: StoredEvent = { ...hubMsg, seq: hubMsg.seq + LIVE_SEQ_OFFSET }
    let insertAt = result.length
    for (let i = minIndex; i < result.length; i += 1) {
      if (shouldPlaceHubImageBefore(hubMsg, result[i])) {
        insertAt = i
        break
      }
    }
    result.splice(insertAt, 0, lifted)
    minIndex = insertAt + 1
  }

  return result
}
