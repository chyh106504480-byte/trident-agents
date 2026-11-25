import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseOrg } from '../packages/core/dist/index.js'
import { BUILTIN_RULES, findLeaks, isExcluded, leakRules, publicOrg, resolveDataDir, trimTestScript } from './export-public.mjs'

test('excludes listed files, whole listed directories, and keeps only the named files of a partial directory', () => {
  const excludes = ['docs/roadmap.md', 'secret', { dir: 'codex/tasks', keep: ['T85-ceo-skill.md'] }]
  for (const path of ['docs/roadmap.md', 'secret/a.txt', 'secret/deep/b.txt', 'codex/tasks/T01.md']) {
    assert.equal(isExcluded(path, excludes), true, path)
  }
  for (const path of ['docs/roadmap.md.bak', 'docs/architecture.md', 'secrets.txt', 'codex/tasks/T85-ceo-skill.md', 'codex/codexctl.config.json']) {
    assert.equal(isExcluded(path, excludes), false, path)
  }
})

test('the default excludes keep the CEO skill source the plugin test compares against', () => {
  assert.equal(isExcluded('codex/tasks/T85-ceo-skill.md'), false)
  assert.equal(isExcluded('codex/tasks/T35.md'), true)
  assert.equal(isExcluded('.mcp.json'), true)
  assert.equal(isExcluded('plugins/trident/.mcp.json'), false)
})

test('the test script loses excluded test files and nothing else', () => {
  const script = 'node --test packages/core/dist/*.test.js scripts/trident-digest.test.mjs scripts/plugin.test.mjs'
  assert.equal(trimTestScript(script), 'node --test packages/core/dist/*.test.js scripts/plugin.test.mjs')
})

// Built at run time: this file ships in the public snapshot, which must pass its own scan.
const home = (name, ...rest) => ['', 'Users', name, ...rest].join('/')

test('private rules are labelled by number so a failure never prints the guarded value', () => {
  const rules = leakRules({ home: home('a.b'), denylist: '# comment\n\nsomeone@example\\.com\n', deny: ['CODENAME'] })
  assert.deepEqual(rules.slice(1).map((rule) => rule.label), ['私有规则 #1', '私有规则 #2', '私有规则 #3'])
  const text = `fine\npath ${home('a.b', 'x')}\n${home('aXb')} is someone else\nmail SOMEONE@example.com\ncodename here`
  assert.deepEqual(findLeaks(text, rules).map(({ line, label }) => [line, label]), [
    [2, '真实的 macOS 用户目录'],
    [2, '私有规则 #1'],
    [3, '真实的 macOS 用户目录'],
    [4, '私有规则 #2'],
    [5, '私有规则 #3'],
  ])
})

test('placeholder home directories in docs and tests are allowed, real ones are not even at the end of a path', () => {
  const rules = leakRules({ home: home('owner') })
  assert.deepEqual(findLeaks(`${home('you', 'projects')} ${home('x', 'repo')} ${home('alice')} ${home('Shared', 'b')} ${home('NAME')}`, rules), [])
  assert.deepEqual(findLeaks(`link -> ${home('example')}`, rules).map((hit) => hit.label), ['真实的 macOS 用户目录'])
  assert.deepEqual(findLeaks(home('youth', 'a'), rules).map((hit) => hit.label), ['真实的 macOS 用户目录'])
})

test('binary content is scanned whole in UTF-8 and Latin-1, so image metadata cannot hide a match', () => {
  const rules = leakRules({ home: home('owner'), deny: ['tiff:TileLength', '机密项目'] })
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])
  const latin = Buffer.concat([header, Buffer.from('<x:xmpmeta tiff:TileLength="512">')])
  assert.deepEqual(findLeaks(latin, rules).map((hit) => [hit.line, hit.label]), [[0, '私有规则 #2']])
  const utf8 = Buffer.concat([header, Buffer.from('<dc:title>机密项目</dc:title>', 'utf8')])
  assert.deepEqual(findLeaks(utf8, rules).map((hit) => [hit.line, hit.label]), [[0, '私有规则 #3']])
})

test('a Latin-1 text file without NUL bytes is still read as Latin-1', () => {
  const rules = leakRules({ home: home('owner'), deny: ['Café Secreto'] })
  assert.deepEqual(findLeaks(Buffer.from('menu\nCafé Secreto\n', 'latin1'), rules).map((hit) => [hit.line, hit.label]), [[0, '私有规则 #2']])
  assert.deepEqual(findLeaks('menu\nCafé Secreto\n', rules).map((hit) => [hit.line, hit.label]), [[2, '私有规则 #2']])
})

test('an invalid private pattern is reported by number, never by its text', () => {
  assert.throws(() => leakRules({ home: home('owner'), denylist: 'secret-name(' }), (error) => {
    assert.equal(error.message, '私有规则 #2 不是合法的正则表达式')
    return true
  })
})

test('an empty data directory variable falls back like the hub instead of the current directory', () => {
  assert.equal(resolveDataDir({ TRIDENT_DATA_DIR: '' }, '/h'), '/h/.trident')
  assert.equal(resolveDataDir({ TRIDENT_DATA_DIR: '', XDG_DATA_HOME: '/x' }, '/h'), '/x/trident')
  assert.equal(resolveDataDir({ TRIDENT_DATA_DIR: '/d' }, '/h'), '/d')
})

test('every tracked file headed for the public snapshot passes the built-in rules', (t) => {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..')
  let files
  try {
    files = execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean)
  } catch {
    // An exported snapshot without --init has no .git; the export already scanned it.
    t.skip('not a git checkout')
    return
  }
  const leaks = []
  for (const file of files.filter((path) => !isExcluded(path))) {
    const full = join(root, file)
    let info
    try {
      info = lstatSync(full)
    } catch {
      continue
    }
    const content = info.isSymbolicLink() ? readlinkSync(full) : readFileSync(full)
    for (const hit of [...findLeaks(file, BUILTIN_RULES), ...findLeaks(content, BUILTIN_RULES)]) leaks.push(`${file}:${hit.line}`)
  }
  assert.deepEqual(leaks, [])
})

test('the public organisation keeps consumer-login members listed but idle and rewires their duties', () => {
  const org = {
    version: 1,
    members: [
      { agentId: 'claude', role: 'ceo', reach: 'external', active: true },
      { agentId: 'codex', role: 'director', reach: 'hub', active: true, reviewedBy: 'agy', reviewFallback: 'codex' },
      { agentId: 'agy', role: 'engineer', reach: 'hub', active: true, reviewedBy: 'codex' },
      { agentId: 'dsh', role: 'engineer', reach: 'hub', active: true, reviewedBy: 'codex', finalReviewedBy: 'agy' },
    ],
    project: { defaultAssignee: 'agy', review: true },
  }
  const before = structuredClone(org)
  const out = publicOrg(org)
  assert.deepEqual(org, before)
  const byId = Object.fromEntries(out.members.map((member) => [member.agentId, member]))
  assert.equal(byId.agy.active, false)
  assert.equal(byId.agy.reviewedBy, 'codex')
  assert.equal(byId.codex.reviewedBy, 'codex')
  assert.equal('reviewFallback' in byId.codex, false)
  assert.equal(byId.dsh.reviewedBy, 'codex')
  assert.equal('finalReviewedBy' in byId.dsh, false)
  assert.equal(out.project.defaultAssignee, 'codex')
})

test('publicOrg output stays valid for orgs whose references all ran through agy', () => {
  const ids = ['claude', 'codex', 'agy', 'dsh']
  const repoOrg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'trident.org.json'), 'utf8'))
  const base = () => ({
    version: 1,
    members: [
      { agentId: 'claude', role: 'ceo', title: 'CEO', reach: 'external', active: true },
      { agentId: 'codex', role: 'director', title: 'D', reach: 'hub', active: true, reviewedBy: 'agy' },
      { agentId: 'agy', role: 'engineer', title: 'E', reach: 'hub', active: true, reviewedBy: 'agy', reviewFallback: 'codex', finalReviewedBy: 'agy' },
      { agentId: 'dsh', role: 'engineer', title: 'E2', reach: 'hub', active: false, reviewedBy: 'agy' },
    ],
    project: { ...structuredClone(repoOrg.project), defaultAssignee: 'agy' },
  })
  const cases = [
    base(),
    (() => { const org = base(); org.members[0].reviewedBy = 'agy'; return org })(),
    (() => { const org = base(); Object.assign(org.members[1], { reviewedBy: 'codex', reviewFallback: 'agy', finalReviewedBy: 'agy' }); return org })(),
  ]
  for (const org of cases) {
    assert.deepEqual(parseOrg(JSON.stringify(org), ids).problems, [], 'input must be valid')
    const out = publicOrg(org)
    assert.deepEqual(parseOrg(JSON.stringify(out), ids).problems, [])
    assert.equal(out.members.find((member) => member.agentId === 'agy').active, false)
    assert.equal(out.project.defaultAssignee, 'codex')
  }
  const onlyAgy = base()
  onlyAgy.members[1].active = false
  onlyAgy.members[1].reviewedBy = 'agy'
  delete onlyAgy.members[2].reviewFallback
  assert.deepEqual(parseOrg(JSON.stringify(onlyAgy), ids).problems, [], 'input must be valid')
  assert.throws(() => publicOrg(onlyAgy), /没有能接活的成员/u)
})

