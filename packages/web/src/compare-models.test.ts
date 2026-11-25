import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentRow } from './api.ts'
import { compareModelOptions, selectedCompareModels } from './compare-models.ts'

test('compare model choices add 默认模型 before an agent published options', () => {
  const agent = {
    models: [
      { value: 'deepseek-v4-pro', name: 'DeepSeek V4-Pro' },
      { value: 'deepseek-v4-flash', name: 'DeepSeek V4-Flash' },
    ],
  } as Pick<AgentRow, 'models'>

  assert.deepEqual(compareModelOptions(agent), [
    { value: '', name: '默认模型' },
    ...agent.models!,
  ])
  assert.deepEqual(compareModelOptions({ models: null }), [])
  assert.deepEqual(compareModelOptions({ models: [] }), [])
})

test('compare request models include only selected agents with a concrete model', () => {
  assert.deepEqual(
    selectedCompareModels(['dsh', 'codex'], {
      dsh: 'deepseek-v4-pro',
      codex: '',
      claude: 'claude-opus',
    }),
    { dsh: 'deepseek-v4-pro' },
  )
  assert.equal(
    selectedCompareModels(['dsh', 'codex'], { dsh: '', codex: '' }),
    undefined,
  )
})
