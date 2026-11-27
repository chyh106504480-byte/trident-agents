import assert from 'node:assert/strict'
import test from 'node:test'
import type { ContentBlock } from '@trident/protocol'
import { mergeTextBlocks } from './content-segments.ts'

test('mergeTextBlocks merges adjacent text blocks', () => {
  const content: ContentBlock[] = [
    { type: 'text', text: '```js\n' },
    { type: 'text', text: 'x\n```' },
  ]
  assert.deepEqual(mergeTextBlocks(content), [{ type: 'text', text: '```js\nx\n```' }])
})

test('mergeTextBlocks keeps non-text blocks as separators between text runs', () => {
  const content: ContentBlock[] = [
    { type: 'text', text: 'before' },
    { type: 'resource_link', name: 'doc', uri: 'https://example.com' },
    { type: 'text', text: 'after' },
  ]
  assert.deepEqual(mergeTextBlocks(content), [
    { type: 'text', text: 'before' },
    { type: 'resource_link', name: 'doc', uri: 'https://example.com' },
    { type: 'text', text: 'after' },
  ])
})

test('mergeTextBlocks merges runs on both sides of an image block', () => {
  const content: ContentBlock[] = [
    { type: 'text', text: 'a' },
    { type: 'text', text: 'b' },
    { type: 'image', mimeType: 'image/png', data: 'x' },
    { type: 'text', text: 'c' },
    { type: 'text', text: 'd' },
  ]
  assert.deepEqual(mergeTextBlocks(content), [
    { type: 'text', text: 'ab' },
    { type: 'image', mimeType: 'image/png', data: 'x' },
    { type: 'text', text: 'cd' },
  ])
})

test('mergeTextBlocks preserves consecutive image blocks and their base64 data in order', () => {
  const content: ContentBlock[] = [
    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    { type: 'image', mimeType: 'image/jpeg', data: 'BBBB' },
  ]
  assert.deepEqual(mergeTextBlocks(content), [
    { type: 'image', mimeType: 'image/png', data: 'AAAA' },
    { type: 'image', mimeType: 'image/jpeg', data: 'BBBB' },
  ])
})
