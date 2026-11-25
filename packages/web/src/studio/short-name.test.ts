import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultShortName, needsAutoName, shortNameFromPrompt, uniqueShortName } from './short-name.ts'

test('chinese: strips polite prefixes and keeps the first meaningful characters', () => {
  assert.equal(shortNameFromPrompt('帮我修一下登录页的样式'), '修登录页的样')
  assert.equal(shortNameFromPrompt('请帮我看看这个报错'), '这个报错')
  assert.equal(shortNameFromPrompt('我想重构订单模块的代码'), '重构订单模块')
  assert.equal(shortNameFromPrompt('你好，麻烦你写个单元测试吧'), '写个单元测试')
})

test('chinese: never longer than 6 characters, only the first clause is used', () => {
  const name = shortNameFromPrompt('把整个仓库的依赖全部升级到最新版，然后跑一遍测试')
  assert.ok(name !== null && Array.from(name).length <= 6)
  assert.equal(shortNameFromPrompt('部署文档，顺便检查链接'), '部署文档')
})

test('english: first meaningful word, at most 8 characters', () => {
  assert.equal(shortNameFromPrompt('Please refactor the auth module'), 'refactor')
  assert.equal(shortNameFromPrompt('can you fix the flaky test'), 'fix')
  assert.equal(shortNameFromPrompt('internationalization is broken'), 'internat')
  assert.equal(shortNameFromPrompt('git 冲突怎么解决'), 'git')
})

test('code fences and urls are ignored; unusable input gives null', () => {
  assert.equal(shortNameFromPrompt('```ts\nconst a = 1\n```\n优化这段循环'), '优化这段循环')
  assert.equal(shortNameFromPrompt('https://example.com/x'), null)
  assert.equal(shortNameFromPrompt('   '), null)
  assert.equal(shortNameFromPrompt('请帮我'), null)
  assert.equal(shortNameFromPrompt('嗯'), null)
})

test('trailing particles are dropped after truncation', () => {
  assert.equal(shortNameFromPrompt('看看登录能不能用吧'), '登录能不能用')
})

test('uniqueShortName: first clash gets A, then B, and ignores case', () => {
  assert.equal(uniqueShortName('修登录', []), '修登录')
  assert.equal(uniqueShortName('修登录', ['修登录']), '修登录A')
  assert.equal(uniqueShortName('修登录', ['修登录', '修登录A']), '修登录B')
  assert.equal(uniqueShortName('Fix', ['fix']), 'FixA')
})

test('uniqueShortName: suffix stays inside the 6 character budget', () => {
  const name = uniqueShortName('重构订单模块', ['重构订单模块'])
  assert.equal(name, '重构订单模A')
  assert.equal(Array.from(name).length, 6)
})

test('needsAutoName only matches the untouched default', () => {
  assert.equal(needsAutoName(defaultShortName), true)
  assert.equal(needsAutoName(' 新话题 '), true)
  assert.equal(needsAutoName('我改过的名字'), false)
  assert.equal(needsAutoName('Claude · repo'), false)
})
