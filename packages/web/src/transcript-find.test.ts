import assert from 'node:assert/strict'
import test from 'node:test'
import type { ContentBlock } from '@trident/protocol'
import {
  advanceTranscriptMatchIndex,
  findTranscriptMatchKeys,
  transcriptFindClassName,
  transcriptFindItems,
  type TranscriptFindItem,
} from './transcript-find.ts'

const text = (value: string): ContentBlock => ({ type: 'text', text: value })

test('findTranscriptMatchKeys ignores case and preserves display order', () => {
  const items: TranscriptFindItem[] = [
    { kind: 'message', key: 'user-first', role: 'user', content: [text('needle after')] },
    { kind: 'thought', key: 'thought-second', text: 'NEEDLE during reasoning' },
    { kind: 'tool', key: 'tool-third', title: 'Needle tool' },
    { kind: 'message', key: 'assistant-fourth', role: 'assistant', content: [text('needle before')] },
  ]

  assert.deepEqual(findTranscriptMatchKeys(items, 'nEeDlE'), [
    'user-first',
    'thought-second',
    'tool-third',
    'assistant-fourth',
  ])
})

test('findTranscriptMatchKeys joins text blocks in one message before matching', () => {
  const items: TranscriptFindItem[] = [
    {
      kind: 'message',
      key: 'assistant',
      role: 'assistant',
      content: [text('project/very/'), text('specific-path')],
    },
  ]

  assert.deepEqual(findTranscriptMatchKeys(items, 'very/specific'), ['assistant'])
})

test('findTranscriptMatchKeys does not search a whitespace-only query', () => {
  const items: TranscriptFindItem[] = [
    { kind: 'message', key: 'user', role: 'user', content: [text('has text')] },
    { kind: 'thought', key: 'thought', text: 'has thought' },
    { kind: 'tool', key: 'tool', title: 'has title' },
  ]

  assert.deepEqual(findTranscriptMatchKeys(items, '  \n\t '), [])
})

test('advanceTranscriptMatchIndex cycles forward and backward', () => {
  assert.equal(advanceTranscriptMatchIndex(2, 3, 'next'), 0)
  assert.equal(advanceTranscriptMatchIndex(0, 3, 'previous'), 2)
  assert.equal(advanceTranscriptMatchIndex(1, 3, 'next'), 2)
  assert.equal(advanceTranscriptMatchIndex(1, 3, 'previous'), 0)
})

test('advanceTranscriptMatchIndex represents an empty result as null', () => {
  assert.equal(advanceTranscriptMatchIndex(null, 0, 'next'), null)
  assert.equal(advanceTranscriptMatchIndex(0, 0, 'previous'), null)
})

test('transcriptFindClassName keeps the base classes separate from the match classes', () => {
  const find = { open: true, matches: new Set(['a', 'b']), current: 'a' }
  assert.equal(transcriptFindClassName('msg msg-assistant', 'a', find), 'msg msg-assistant transcript-find-current')
  assert.equal(transcriptFindClassName('msg msg-thought', 'b', find), 'msg msg-thought transcript-find-match')
  assert.equal(transcriptFindClassName('tool-card', 'c', find), 'tool-card')
  assert.equal(transcriptFindClassName('msg msg-user', 'a', { ...find, open: false }), 'msg msg-user')
})

test('transcriptFindItems appends the thought and answer still streaming after the committed items', () => {
  const items: TranscriptFindItem[] = [
    { kind: 'message', key: 'user', role: 'user', content: [text('find the needle')] },
  ]
  const all = transcriptFindItems(items, { thought: 'thinking about the needle', assistant: 'the needle is here' })
  assert.deepEqual(findTranscriptMatchKeys(all, 'needle'), ['user', 'streaming-thought', 'streaming-assistant'])
  assert.deepEqual(transcriptFindItems(items, { thought: '', assistant: '' }).map((item) => item.key), ['user'])
})
