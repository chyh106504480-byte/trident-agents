import assert from 'node:assert/strict'
import test from 'node:test'
import type { ContentBlock, StoredEvent } from '@trident/protocol'
import { lastUserMessageText } from './retry.ts'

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
