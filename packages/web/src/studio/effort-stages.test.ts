import assert from 'node:assert/strict'
import test from 'node:test'
import type { EffortOption } from '@trident/protocol'
import {
  effortChoices,
  effortText,
  effortNameOf,
  effortSlots,
  groupModels,
  hasEffortSheet,
  pillLabel,
  sheetAgents,
  slotIndexOf,
  slotPercent,
  snapSlot,
  stageOf,
  stageTints,
  stageTone,
  stepPose,
  stepSlot,
} from './effort-stages.ts'

const lv = (...values: string[]): EffortOption[] => values.map((value) => ({ value, name: value.toUpperCase() }))

test('stageOf: Claude has default + 4 levels; default is plain, lowest plain, highest top', () => {
  const v = ['default', 'low', 'medium', 'high', 'max']
  assert.deepEqual(v.map((x) => stageOf(v, x)), [0, 0, 2, 3, 5])
  assert.equal(stageOf(v, 'default'), 0)
  assert.equal(stageOf(v, 'low'), 0)
  assert.equal(stageOf(v, 'max'), 5)
})

test('stageOf: five real levels spread 0..5 evenly', () => {
  const v = ['default', 'low', 'medium', 'high', 'xhigh', 'max']
  assert.deepEqual(v.map((x) => stageOf(v, x)), [0, 0, 1, 3, 4, 5])
})

test('stageOf: Codex six levels hit every stage', () => {
  const v = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  assert.deepEqual(v.map((x) => stageOf(v, x)), [0, 1, 2, 3, 4, 5])
})

test('stageOf: two and three levels; one level stays plain; unknown value is plain', () => {
  assert.deepEqual(['a', 'b'].map((x) => stageOf(['a', 'b'], x)), [0, 5])
  assert.deepEqual(['a', 'b', 'c'].map((x) => stageOf(['a', 'b', 'c'], x)), [0, 3, 5])
  assert.equal(stageOf(['only'], 'only'), 0)
  assert.equal(stageOf(['a', 'b'], 'zzz'), 0)
  assert.equal(stageOf(['a', 'b'], null), 0)
})

test('effortChoices: null, empty, unrestricted and restricted lists', () => {
  assert.deepEqual(effortChoices(null, 'm1'), [])
  assert.deepEqual(effortChoices(undefined, 'm1'), [])
  assert.deepEqual(effortChoices([], 'm1'), [])
  const free = lv('low', 'high')
  assert.equal(effortChoices(free, null).length, 2)
  const mixed: EffortOption[] = [
    { value: 'low', name: 'L' },
    { value: 'ultra', name: 'U', models: ['m2'] },
    { value: 'xhigh', name: 'X', models: ['m1', 'm2'] },
  ]
  assert.deepEqual(effortChoices(mixed, 'm1').map((e) => e.value), ['low', 'xhigh'])
  assert.deepEqual(effortChoices(mixed, 'm2').map((e) => e.value), ['low', 'ultra', 'xhigh'])
  assert.deepEqual(effortChoices(mixed, 'm3').map((e) => e.value), ['low'])
  assert.deepEqual(effortChoices(mixed, null).map((e) => e.value), ['low'])
})

test('effortSlots: no virtual start when a default level exists; virtual start otherwise', () => {
  const claude = effortSlots(lv('default', 'low', 'high'))
  assert.equal(claude.length, 3)
  assert.ok(claude.every((s) => !s.virtual))
  const codex = effortSlots(lv('low', 'high'))
  assert.equal(codex.length, 3)
  assert.deepEqual([codex[0].virtual, codex[0].value, codex[0].name], [true, null, '默认'])
  assert.deepEqual(codex.map((s) => s.stage), [0, 0, 5])
  assert.deepEqual(effortSlots([]), [])
})

test('slotIndexOf: matches the value; null picks default, else the virtual start', () => {
  const claude = effortSlots(lv('default', 'low', 'high'))
  assert.equal(slotIndexOf(claude, 'high'), 2)
  assert.equal(slotIndexOf(claude, null), 0)
  const codex = effortSlots(lv('low', 'high'))
  assert.equal(slotIndexOf(codex, null), 0)
  assert.equal(slotIndexOf(codex, 'high'), 2)
  assert.equal(slotIndexOf(codex, 'gone'), 0)
  assert.equal(slotIndexOf([], 'x'), -1)
})

test('snapSlot rounds to the nearest stop and never lands on the virtual one', () => {
  const claude = effortSlots(lv('default', 'low', 'high'))
  assert.deepEqual([0, 0.24, 0.26, 0.9, 1, 2, -1].map((t) => snapSlot(claude, t)), [0, 0, 1, 2, 2, 2, 0])
  const codex = effortSlots(lv('low', 'high'))
  assert.equal(snapSlot(codex, 0), 1)
  assert.equal(snapSlot(codex, 1), 2)
})

test('stepSlot clamps and skips the virtual start', () => {
  const codex = effortSlots(lv('low', 'mid', 'high'))
  assert.equal(stepSlot(codex, 1, -1), 1)
  assert.equal(stepSlot(codex, 1, 1), 2)
  assert.equal(stepSlot(codex, 3, 1), 3)
  assert.equal(stepSlot(codex, 2, 'start'), 1)
  assert.equal(stepSlot(codex, 1, 'end'), 3)
})

test('slotPercent, pillLabel, effortNameOf', () => {
  assert.equal(slotPercent(0, 1), 0)
  assert.equal(slotPercent(1, 3), 50)
  assert.equal(pillLabel('Opus', null), 'Opus')
  assert.equal(pillLabel('Opus', '高'), 'Opus · 高')
  assert.equal(effortNameOf([{ value: 'high', name: '高' }], 'high'), '高')
  assert.equal(effortNameOf([{ value: 'high', name: '高' }], null), null)
  assert.equal(effortNameOf(null, 'high'), null)
})

test('groupModels: groups by first appearance in order; ungrouped stay flat', () => {
  const m = (value: string, group?: string) => ({ value, name: value, ...(group ? { group } : {}) })
  assert.deepEqual(groupModels([m('a'), m('b')]), [{ group: null, items: [m('a'), m('b')] }])
  const grouped = groupModels([m('a', 'G1'), m('b', 'G2'), m('c', 'G1')])
  assert.deepEqual(grouped.map((s) => [s.group, s.items.map((i) => i.value)]), [['G1', ['a', 'c']], ['G2', ['b']]])
  assert.deepEqual(groupModels([]), [])
})

test('groupModels: a single group value is treated as no grouping (DeepSeek stays as it was)', () => {
  const m = (value: string, group?: string) => ({ value, name: value, ...(group ? { group } : {}) })
  const same = groupModels([m('a', 'deepseek-official'), m('b', 'deepseek-official'), m('c', 'deepseek-official')])
  assert.deepEqual(same.map((s) => [s.group, s.items.length]), [[null, 3]])
  const oneAndNone = groupModels([m('a', 'G'), m('b')])
  assert.deepEqual(oneAndNone.map((s) => [s.group, s.items.length]), [[null, 2]])
  const codex = groupModels([m('a', 'GPT-6.1'), m('b', 'GPT-6'), m('c', 'GPT-5.6')])
  assert.deepEqual(codex.map((s) => s.group), ['GPT-6.1', 'GPT-6', 'GPT-5.6'])
})

test('effortText: Chinese by value, agent wording only for unknown values', () => {
  assert.deepEqual(effortText({ value: 'xhigh', name: 'Xhigh' }), { name: '极高', description: '更深的推理，耗时更长' })
  assert.deepEqual(effortText({ value: 'default', name: 'Default (recommended)', description: 'x' }), { name: '默认', description: '由员工自己决定' })
  for (const v of ['low', 'medium', 'high', 'max', 'ultra']) assert.notEqual(effortText({ value: v, name: 'En' }).name, 'En')
  assert.deepEqual(effortText({ value: 'turbo', name: 'Turbo', description: 'fast' }), { name: 'Turbo', description: 'fast' })
  assert.deepEqual(effortText({ value: 'turbo', name: 'Turbo' }), { name: 'Turbo', description: '' })
})

test('slots and the pill use the Chinese names', () => {
  const slots = effortSlots([{ value: 'default', name: 'Default' }, { value: 'high', name: 'High' }])
  assert.deepEqual(slots.map((s) => s.name), ['默认', '高'])
  assert.equal(effortNameOf([{ value: 'default', name: 'Default (recommended)' }], 'default'), '默认')
})

test('hasEffortSheet: only the three current employees are drawn', () => {
  assert.deepEqual(['claude', 'codex', 'agy', 'dsh', 'glm', 'gemini'].map(hasEffortSheet), [true, true, true, false, false, false])
})

test('stageTone: drawn employees use their own six tones, others the shared ramp, stage clamped', () => {
  assert.equal(stageTone('claude', 0), '#c48865')
  assert.equal(stageTone('codex', 5), '#9f76bb')
  assert.equal(stageTone('agy', 3), '#748fc8')
  assert.equal(stageTone('dsh', 5), stageTints[5])
  assert.equal(stageTone('claude', 9), stageTone('claude', 5))
  assert.equal(stageTone('claude', -1), stageTone('claude', 0))
  for (const agent of sheetAgents) assert.equal(new Set([0, 1, 2, 3, 4, 5].map((s) => stageTone(agent, s))).size, 6)
})

test('stepPose: walks one look at a time towards the target and stays once there', () => {
  assert.equal(stepPose(0, 5), 1)
  assert.equal(stepPose(5, 2), 4)
  assert.equal(stepPose(3, 3), 3)
  let pose = 5
  const seen: number[] = []
  while (pose !== 0) seen.push((pose = stepPose(pose, 0)))
  assert.deepEqual(seen, [4, 3, 2, 1, 0])
})
