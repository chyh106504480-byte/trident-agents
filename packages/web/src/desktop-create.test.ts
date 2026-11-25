import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildDesktopCreateRequest, desktopCreateLocations, emptyDesktopCreateDraft, projectNameProblem } from './desktop-create.js'

test('a new project folder is the default and sends only the trimmed project name', () => {
  const draft = { ...emptyDesktopCreateDraft('codex'), title: '  周计划 ', prompt: '开始\n', project: ' 记账应用 ', cwd: '/ignored' }
  assert.equal(draft.location, 'project')
  assert.deepEqual(buildDesktopCreateRequest(draft), { request: { surface: 'codex', title: '周计划', prompt: '开始\n', project: '记账应用' } })
})

test('codex can use an existing absolute directory; antigravity cannot', () => {
  const codex = { ...emptyDesktopCreateDraft('codex'), title: 't', prompt: 'p', location: 'existing' as const, cwd: ' /Users/you/app ', model: ' gpt-6.2-astra ' }
  assert.deepEqual(buildDesktopCreateRequest(codex), { request: { surface: 'codex', title: 't', prompt: 'p', model: 'gpt-6.2-astra', cwd: '/Users/you/app' } })
  assert.deepEqual(buildDesktopCreateRequest({ ...codex, cwd: 'relative/app' }), { problem: '项目目录要填绝对路径' })
  assert.deepEqual(desktopCreateLocations('antigravity'), ['project', 'none'])
  const agy = { ...emptyDesktopCreateDraft('antigravity'), title: 't', prompt: 'p', location: 'existing' as const, cwd: '/x' }
  assert.deepEqual(buildDesktopCreateRequest(agy), { problem: '这个应用不支持所选的位置' })
})

test('antigravity without a folder sends neither project nor cwd', () => {
  const draft = { ...emptyDesktopCreateDraft('antigravity'), title: 't', prompt: 'p', location: 'none' as const, project: 'x', model: 'flash' }
  assert.deepEqual(buildDesktopCreateRequest(draft), { request: { surface: 'antigravity', title: 't', prompt: 'p', model: 'flash' } })
  assert.deepEqual(buildDesktopCreateRequest({ ...emptyDesktopCreateDraft('codex'), location: 'none', title: 't', prompt: 'p' }), { problem: '这个应用不支持所选的位置' })
})

test('missing fields and bad project names are reported before any request', () => {
  const base = { ...emptyDesktopCreateDraft('antigravity'), title: 't', prompt: 'p', project: 'ok' }
  assert.deepEqual(buildDesktopCreateRequest({ ...base, title: ' ' }), { problem: '请填写标题' })
  assert.deepEqual(buildDesktopCreateRequest({ ...base, prompt: '\n' }), { problem: '请填写开场内容' })
  for (const name of ['', ' ', '.hidden', 'a/b', 'a\\b', 'tab\there', 'x'.repeat(81)]) assert.ok(projectNameProblem(name), name)
  assert.equal(projectNameProblem('x'.repeat(80)), null)
  assert.equal(projectNameProblem('🌱'.repeat(80)), null)
  assert.ok(projectNameProblem('🌱'.repeat(81)))
  assert.ok(projectNameProblem('a\u0085b'))
  assert.ok(projectNameProblem('name\n'))
  assert.equal(projectNameProblem('中文 项目-1'), null)
})

test('a new chat form starts on Codex, since Antigravity is opt-in', () => {
  assert.equal(emptyDesktopCreateDraft().surface, 'codex')
})

