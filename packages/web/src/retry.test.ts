import assert from 'node:assert/strict'
import test from 'node:test'
import type { ContentBlock, StoredEvent } from '@trident/protocol'
import { lastUserMessageText, lastUserPrompt } from './retry.ts'

const message = (
  role: 'user' | 'assistant' | 'thought',
  content: ContentBlock[],
  seq: number,
): StoredEvent => ({ kind: 'message', sessionId: 's', role, content, seq, ts: seq })

test('lastUserMessageText returns the last user message, not the first', () => {
  const events = [
    message('user', [{ type: 'text', text: '第一个问题' }], 1),
    message('assistant', [{ type: 'text', text: '回答' }], 2),
    message('user', [{ type: 'text', text: '第二个问题' }], 3),
  ]

  assert.equal(lastUserMessageText(events), '第二个问题')
})

test('lastUserMessageText joins multiple text blocks in order', () => {
  const events = [
    message(
      'user',
      [
        { type: 'text', text: '第一段' },
        { type: 'text', text: '第二段' },
        { type: 'text', text: '第三段' },
      ],
      1,
    ),
  ]

  assert.equal(lastUserMessageText(events), '第一段\n第二段\n第三段')
})

test('lastUserMessageText keeps only text blocks and skips links and images', () => {
  const events = [
    message(
      'user',
      [
        { type: 'text', text: '看这张图' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'text', text: '还有这个文件' },
        { type: 'resource_link', name: '说明', uri: 'file:///readme.md' },
      ],
      1,
    ),
  ]

  assert.equal(lastUserMessageText(events), '看这张图\n还有这个文件')
})

test('lastUserMessageText returns null when there is no user message', () => {
  const events = [
    message('assistant', [{ type: 'text', text: '只有回答' }], 1),
    message('thought', [{ type: 'text', text: '只有思考' }], 2),
  ]

  assert.equal(lastUserMessageText(events), null)
})

test('lastUserMessageText returns null when the text is only whitespace', () => {
  const events = [message('user', [{ type: 'text', text: '  \n\t  ' }], 1)]

  assert.equal(lastUserMessageText(events), null)
})

test('a whitespace-only last user message does not fall back to an earlier one', () => {
  const events = [
    message('user', [{ type: 'text', text: '更早的提问' }], 1),
    message('user', [{ type: 'text', text: '   ' }], 2),
  ]

  assert.equal(lastUserMessageText(events), null)
})

test('lastUserPrompt preserves both text and attached images in order', () => {
  const events = [
    message(
      'user',
      [
        { type: 'text', text: '对比这两张图' },
        { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        { type: 'image', mimeType: 'image/webp', data: 'BBBB' },
      ],
      1,
    ),
  ]

  assert.deepEqual(lastUserPrompt(events), {
    ok: true,
    text: '对比这两张图',
    images: [
      { mimeType: 'image/png', data: 'AAAA' },
      { mimeType: 'image/webp', data: 'BBBB' },
    ],
  })
})

test('lastUserPrompt allows retrying an image-only user message', () => {
  const events = [
    message('user', [{ type: 'image', mimeType: 'image/gif', data: 'R0lGODlh' }], 1),
  ]

  assert.deepEqual(lastUserPrompt(events), {
    ok: true,
    text: '',
    images: [{ mimeType: 'image/gif', data: 'R0lGODlh' }],
  })
})

test('lastUserPrompt explicitly refuses unsendable images instead of dropping them or falling back', () => {
  const badBase64 = [
    message('user', [{ type: 'text', text: '更早的正常消息' }], 1),
    message(
      'user',
      [
        { type: 'text', text: '带坏图的消息' },
        { type: 'image', mimeType: 'image/png', data: 'data:image/png;base64,AAAA' },
      ],
      2,
    ),
  ]
  const badResult = lastUserPrompt(badBase64)
  assert.ok(badResult !== null && !badResult.ok)
  assert.match(badResult.reason, /图片/)

  const unsupportedMime = [
    message('user', [{ type: 'image', mimeType: 'image/svg+xml', data: 'AAAA' }], 1),
  ]
  const mimeResult = lastUserPrompt(unsupportedMime)
  assert.ok(mimeResult !== null && !mimeResult.ok)

  const tooMany = [
    message(
      'user',
      Array.from({ length: 7 }, () => ({ type: 'image' as const, mimeType: 'image/png', data: 'AAAA' })),
      1,
    ),
  ]
  const countResult = lastUserPrompt(tooMany)
  assert.ok(countResult !== null && !countResult.ok)
  assert.match(countResult.reason, /6/)
})

test('lastUserPrompt validates the last user message once while streamed events keep arriving', () => {
  let dataReads = 0
  const image = {
    type: 'image' as const,
    mimeType: 'image/png',
    get data(): string {
      dataReads += 1
      return 'AAAA'
    },
  }
  const question = message('user', [{ type: 'text', text: '看图' }, image], 1)
  const first = lastUserPrompt([question])
  assert.ok(first !== null && first.ok)
  const readsAfterFirst = dataReads
  assert.ok(readsAfterFirst > 0)

  let events: StoredEvent[] = [question]
  for (let seq = 2; seq < 40; seq += 1) {
    events = [...events, message('assistant', [{ type: 'text', text: `chunk ${seq}` }], seq)]
    assert.equal(lastUserPrompt(events), first)
  }
  assert.equal(dataReads, readsAfterFirst)

  const next = message('user', [{ type: 'text', text: '再问一句' }], 50)
  const second = lastUserPrompt([...events, next])
  assert.deepEqual(second, { ok: true, text: '再问一句', images: [] })
  assert.equal(dataReads, readsAfterFirst)
})

test('lastUserPrompt refuses an image over the 5,000,000-byte limit and accepts exactly 5,000,000 bytes', () => {
  // 5,000,000 bytes encode to 6,666,668 base64 chars with one padding char; one more byte needs none.
  const exact = `${'A'.repeat(6_666_667)}=`
  const over = 'A'.repeat(6_666_668)
  const ok = lastUserPrompt([message('user', [{ type: 'image', mimeType: 'image/png', data: exact }], 1)])
  assert.ok(ok !== null && ok.ok)
  const refused = lastUserPrompt([message('user', [{ type: 'image', mimeType: 'image/png', data: over }], 2)])
  assert.ok(refused !== null && !refused.ok)
  assert.match(refused.reason, /图片/)
})
