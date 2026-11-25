#!/usr/bin/env node
/**
 * Builds the public snapshot of this repository in a new directory.
 *
 *   node scripts/export-public.mjs <out-dir> [--ref <git ref>] [--deny <regex>]... [--init --author "Name <email>"]
 *
 * Development stays in the private repository; the public one receives a squashed snapshot.
 * The snapshot is `git archive <ref>` (so only committed, tracked files) minus the paths in
 * PUBLIC_EXCLUDES, with the root `test` script trimmed of excluded test files. Every path, file
 * (binary ones too) and symbolic-link target is then scanned against BUILTIN_RULES, the exporting
 * user's home directory, each `--deny` pattern and the patterns in `<data dir>/public-denylist`
 * (one regex per line, kept outside the repository). All of this happens in a private staging
 * directory next to the target, which only becomes the target once nothing was found. With
 * `--init` the snapshot becomes a git repository holding a single commit; nothing is pushed.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** Paths left out of the public snapshot: machine-specific config and internal process records. */
export const PUBLIC_EXCLUDES = [
  '.mcp.json',
  'docs/roadmap.md',
  'docs/handoff.md',
  'docs/efficiency-issues.md',
  'scripts/trident-digest.mjs',
  'scripts/trident-digest.test.mjs',
  // Internal task briefs; the CEO skill's source stays because the plugin test pins the copy.
  { dir: 'codex/tasks', keep: ['T85-ceo-skill.md'] },
]

/** Every agent id the public hub ships an adapter for; the mock agent only exists with TRIDENT_MOCK. */
export const PUBLIC_AGENT_IDS = ['dsh', 'claude', 'codex', 'glm', 'gemini', 'agy']

/** Files a usable public snapshot must contain; a ref without them predates the release work. */
export const REQUIRED_FILES = ['LICENSE', 'README.md', 'trident.org.json', 'plugins/trident/scripts/mcp.mjs', 'plugins/trident/.mcp.json']

/** Rules that hold on every machine: no real macOS home directories, only the placeholder ones docs use. */
export const BUILTIN_RULES = [
  { label: '真实的 macOS 用户目录', pattern: /\/Users\/(?!(?:you|x|alice|NAME|Shared)(?![A-Za-z0-9._-]))[A-Za-z0-9._-]+/i, builtin: true },
]

/**
 * Agents whose only supported login is a consumer subscription that may not be driven by a
 * third-party application. Google's Antigravity FAQ says wrapping `agy` in third-party agents is
 * not supported on consumer plans, so public defaults never put such a member to work.
 */
export const CONSUMER_LOGIN_AGENTS = ['agy']

/**
 * The organisation a public user starts with. Every consumer-login member stays listed but
 * inactive. Then every reference is repaired against the final set of active hub members: a
 * reviewer that is not one becomes the member itself when that member is an active hub member (a
 * fresh read-only session of the same agent), otherwise the first active hub member; a fallback or
 * final reviewer that is not one is dropped, as is a fallback equal to the reviewer; the default
 * assignee moves to the first active hub member. Throws when no active hub member is left. Returns
 * a new object; the input is not changed.
 */
export function publicOrg(org) {
  const out = structuredClone(org)
  const members = out.members ?? []
  const off = new Set(CONSUMER_LOGIN_AGENTS)
  for (const member of members) if (off.has(member.agentId)) member.active = false
  const working = members.filter((member) => member.reach === 'hub' && member.active === true).map((member) => member.agentId)
  if (working.length === 0) throw new Error('公开组织图里没有能接活的成员：停用订阅登录的成员后，hub 成员全都不在岗')
  const canWork = (id) => working.includes(id)
  for (const member of members) {
    if (member.reviewedBy !== undefined && !canWork(member.reviewedBy)) {
      member.reviewedBy = canWork(member.agentId) ? member.agentId : working[0]
    }
    if (member.reviewFallback !== undefined && (!canWork(member.reviewFallback) || member.reviewFallback === member.reviewedBy)) {
      delete member.reviewFallback
    }
    if (member.finalReviewedBy !== undefined && !canWork(member.finalReviewedBy)) delete member.finalReviewedBy
  }
  if (out.project && !canWork(out.project.defaultAssignee)) out.project.defaultAssignee = working[0]
  return out
}

/** Whether a repository-relative POSIX path is left out of the snapshot. */
export function isExcluded(path, excludes = PUBLIC_EXCLUDES) {
  return excludes.some((rule) => {
    if (typeof rule === 'string') return path === rule || path.startsWith(`${rule}/`)
    if (!path.startsWith(`${rule.dir}/`)) return false
    return !rule.keep.includes(path.slice(rule.dir.length + 1))
  })
}

/** Drops excluded files from the root `test` script so the snapshot's `npm test` still runs. */
export function trimTestScript(script, excludes = PUBLIC_EXCLUDES) {
  return script.split(' ').filter((word) => !isExcluded(word, excludes)).join(' ')
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The rules no public content may match. Private patterns are labelled by number only, so a
 * failed export never prints the private value it was guarding.
 */
export function leakRules({ home = homedir(), denylist = '', deny = [] } = {}) {
  const privateSources = [
    escapeRegExp(home),
    ...denylist.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#')),
    ...deny,
  ]
  return [
    ...BUILTIN_RULES,
    ...privateSources.map((source, index) => {
      const label = `私有规则 #${index + 1}`
      try {
        return { label, pattern: new RegExp(source, 'i') }
      } catch {
        // The engine's message quotes the expression, which may be the private value itself.
        throw new Error(`${label} 不是合法的正则表达式`)
      }
    }),
  ]
}

/**
 * Where `content` matches a rule, as `{ line, label, builtin }`. Text is checked line by line as
 * UTF-8; a rule that only matches when the bytes are read whole as Latin-1 (a Latin-1 text file,
 * or binary content such as image metadata) is reported as line 0.
 */
export function findLeaks(content, rules) {
  const bytes = typeof content === 'string' ? Buffer.from(content, 'utf8') : content
  const hit = (rule, line) => ({ line, label: rule.label, builtin: rule.builtin === true })
  const binary = bytes.includes(0)
  const hits = []
  if (binary) {
    const utf8 = bytes.toString('utf8')
    for (const rule of rules) if (rule.pattern.test(utf8)) hits.push(hit(rule, 0))
  } else {
    bytes.toString('utf8').split('\n').forEach((line, index) => {
      for (const rule of rules) if (rule.pattern.test(line)) hits.push(hit(rule, index + 1))
    })
  }
  const latin1 = bytes.toString('latin1')
  for (const rule of rules) {
    if (!hits.some((found) => found.label === rule.label) && rule.pattern.test(latin1)) hits.push(hit(rule, 0))
  }
  return hits
}

/** Resolves Trident state storage with the hub's precedence; empty variables count as unset. */
export const resolveDataDir = (env = process.env, home = homedir()) => env.TRIDENT_DATA_DIR
  || (env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'trident') : join(home, '.trident'))

/**
 * Every entry under `root` as POSIX paths, children before their directory; directories are
 * marked, symbolic links are listed and never followed.
 */
function walk(root, dir = root, entries = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const path = relative(root, full).split(sep).join('/')
    if (entry.isDirectory()) {
      walk(root, full, entries)
      entries.push({ path, dir: true })
    } else {
      entries.push({ path, dir: false })
    }
  }
  return entries
}

/** Whether `path` names a regular file inside `root` with no symbolic link anywhere on the way. */
function isPlainFile(root, path) {
  let current = root
  const parts = path.split('/')
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    let info
    try {
      info = lstatSync(current)
    } catch {
      return false
    }
    if (info.isSymbolicLink()) return false
    if (index < parts.length - 1 ? !info.isDirectory() : !info.isFile()) return false
  }
  return true
}

/** Git with a clean environment, so inherited GIT_DIR or identity variables cannot redirect it. */
function gitIn(dir, args, extraEnv = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  return execFileSync('git', ['-C', dir, ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** Git for the new public repository: no user or system config, no hooks, no template. */
const ISOLATED_GIT = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const gitNew = (dir, args, extraEnv = {}) => gitIn(dir, ['-c', 'core.hooksPath=/dev/null', ...args], { ...ISOLATED_GIT, ...extraEnv })

function parseArgs(argv) {
  const opts = { out: null, ref: 'HEAD', deny: [], init: false, author: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      const value = argv[++i]
      if (value === undefined) throw new Error(`${arg} 需要一个值`)
      return value
    }
    if (arg === '--ref') opts.ref = next()
    else if (arg === '--deny') opts.deny.push(next())
    else if (arg === '--init') opts.init = true
    else if (arg === '--author') opts.author = next()
    else if (arg.startsWith('--')) throw new Error(`不认识的参数 ${arg}`)
    else if (opts.out === null) opts.out = resolve(arg)
    else throw new Error(`多余的参数 ${arg}`)
  }
  if (!opts.out) throw new Error('用法：node scripts/export-public.mjs <输出目录> [--ref <git ref>] [--deny <正则>]... [--init --author "名字 <邮箱>"]')
  if (opts.init && !/^[^<>]+ <[^<>\s]+@[^<>\s]+>$/.test(opts.author ?? '')) throw new Error('--init 需要 --author "名字 <邮箱>"，建议用 GitHub 的 noreply 邮箱')
  return opts
}

/** Filters and checks the snapshot in `tree`; returns how many files were removed, the problems found and the files kept. */
function prepare(tree, rules) {
  let removed = 0
  for (const { path, dir } of walk(tree)) {
    if (!dir && isExcluded(path)) {
      rmSync(join(tree, path))
      removed += 1
    }
  }
  // git archive never yields empty directories, so any empty one was emptied by an exclusion.
  for (const { path, dir } of walk(tree)) {
    if (dir && readdirSync(join(tree, path)).length === 0) rmSync(join(tree, path), { recursive: true })
  }

  const problems = REQUIRED_FILES.filter((file) => !isPlainFile(tree, file)).map((file) => `${file} 缺失或不是普通文件（这个 ref 还没有开源准备的改动？）`)
  // Git would convert such files on `add`, so the bytes scanned here would not be the bytes committed.
  for (const { path, dir } of walk(tree)) {
    if (!dir && (path === '.gitattributes' || path.endsWith('/.gitattributes'))
      && /working-tree-encoding|\bfilter=|\btext\b|\beol=/.test(readFileSync(join(tree, path), 'utf8'))) {
      problems.push(`${path} 声明了编码转换或过滤器，导出不支持`)
    }
  }
  if (isPlainFile(tree, 'package.json')) {
    const manifestPath = join(tree, 'package.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    manifest.scripts.test = trimTestScript(manifest.scripts.test)
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  } else {
    problems.push('package.json 缺失或不是普通文件')
  }
  // The repository's own organisation drives its author's agents; the public copy gets the public defaults.
  if (isPlainFile(tree, 'trident.org.json')) {
    const orgPath = join(tree, 'trident.org.json')
    try {
      writeFileSync(orgPath, `${JSON.stringify(publicOrg(JSON.parse(readFileSync(orgPath, 'utf8'))), null, 2)}\n`)
    } catch (error) {
      problems.push(`trident.org.json 不能转成公开默认值：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const kept = walk(tree)
  for (const { path, dir } of kept) {
    const pathHits = findLeaks(path, rules)
    // A private value in a name must not be printed either, so such a path is shown hidden.
    const shown = pathHits.some((hit) => !hit.builtin) ? '（已隐藏的路径）' : path
    for (const hit of pathHits) problems.push(`${shown}（路径）  ${hit.label}`)
    if (dir) continue
    const full = join(tree, path)
    const content = lstatSync(full).isSymbolicLink() ? readlinkSync(full) : readFileSync(full)
    for (const hit of findLeaks(content, rules)) problems.push(`${shown}${hit.line > 0 ? `:${hit.line}` : '（二进制或链接）'}  ${hit.label}`)
  }
  return { removed, problems, files: kept.filter((entry) => !entry.dir).map((entry) => entry.path).sort() }
}

/** Validates the snapshot's organisation with the hub's own parser, built from the exporting checkout. */
async function orgProblems(repoRoot, tree) {
  if (!isPlainFile(tree, 'trident.org.json')) return []
  const core = join(repoRoot, 'packages', 'core', 'dist', 'index.js')
  if (!existsSync(core)) return ['无法校验 trident.org.json：先在导出用的仓库里运行 npm run build']
  const { parseOrg } = await import(pathToFileURL(core).href)
  const out = []
  // The agents a public install can know, independent of the exporting machine's TRIDENT_* settings.
  const { problems } = parseOrg(readFileSync(join(tree, 'trident.org.json'), 'utf8'), PUBLIC_AGENT_IDS)
  // Only the field location: parser messages can quote raw values a private rule exists to hide.
  for (const problem of problems) out.push(`trident.org.json 校验失败：${problem.split('：')[0]}`)
  const sandbox = join(tree, 'packages', 'core', 'src', 'antigravity-sandbox.ts')
  if (!existsSync(sandbox) || !readFileSync(sandbox, 'utf8').includes('TRIDENT_ANTIGRAVITY')) {
    out.push('这个 ref 还没有 TRIDENT_ANTIGRAVITY 开关，公开后 hub 仍会驱动 agy')
  }
  return out
}

async function main() {
  const opts = parseArgs(process.argv.slice(2))
  const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
  if (existsSync(opts.out) && readdirSync(opts.out).length > 0) throw new Error(`${opts.out} 不是空目录`)
  const sha = gitIn(repoRoot, ['rev-parse', '--verify', `${opts.ref}^{commit}`])
  // git archive writes a submodule as an empty directory, which the snapshot would silently lose.
  if (/^160000 /m.test(gitIn(repoRoot, ['ls-tree', '-r', sha]))) throw new Error(`${sha.slice(0, 12)} 含子模块，导出不支持`)

  const denylistFile = join(resolveDataDir(), 'public-denylist')
  if (!existsSync(denylistFile)) console.warn('! 没有私有禁用词表 <数据目录>/public-denylist，只检查内置规则、本机用户目录和 --deny')
  const rules = leakRules({ denylist: existsSync(denylistFile) ? readFileSync(denylistFile, 'utf8') : '', deny: opts.deny })

  mkdirSync(dirname(opts.out), { recursive: true })
  // A fresh private directory next to the target, so the final rename never crosses file systems.
  // The archive sits beside the tree, never inside it, and only the checked tree is renamed.
  const stage = mkdtempSync(join(dirname(opts.out), `.${basename(opts.out)}.staging-`))
  const tree = join(stage, 'tree')
  let cancelled = null
  const cancel = (signal) => { cancelled = signal }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const signal of signals) process.on(signal, cancel)
  try {
    mkdirSync(tree, { mode: 0o700 })
    const archive = join(stage, 'snapshot.tar')
    gitIn(repoRoot, ['archive', '--format=tar', '-o', archive, sha])
    execFileSync('tar', ['-xf', archive, '-C', tree])

    const { removed, problems, files } = prepare(tree, rules)
    problems.push(...await orgProblems(repoRoot, tree))
    if (problems.length > 0) {
      console.error(`✗ ${sha.slice(0, 12)} 不能公开，有 ${problems.length} 个问题：`)
      for (const problem of problems) console.error(`  ${problem}`)
      process.exitCode = 1
      return
    }

    if (opts.init) {
      const [, name, email] = /^([^<>]+) <([^<>\s]+)>$/.exec(opts.author)
      const identity = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email }
      gitNew(tree, ['init', '-q', '--template=', '-b', 'main'])
      // --force: the snapshot holds only files the source repository tracks, ignored or not.
      gitNew(tree, ['add', '--force', '--all'])
      gitNew(tree, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Initial public release'], identity)
      const top = gitNew(tree, ['rev-parse', '--show-toplevel'])
      const parents = gitNew(tree, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').length - 1
      const actual = gitNew(tree, ['log', '-1', '--format=%an <%ae>|%cn <%ce>'])
      // -z keeps non-ASCII names unquoted so they compare with the walked names.
      const committed = gitNew(tree, ['ls-tree', '-r', '-z', '--name-only', 'HEAD']).split('\0').filter(Boolean).sort()
      const status = gitNew(tree, ['status', '--porcelain', '--ignored'])
      if (realpathSync(top) !== realpathSync(tree) || parents !== 0 || actual !== `${opts.author}|${opts.author}`
        || committed.join('\0') !== files.join('\0') || status !== '') {
        throw new Error(`新仓库校验没通过：父提交 ${parents} 个，身份 ${actual}，提交了 ${committed.length}/${files.length} 个文件，工作区${status === '' ? '干净' : '不干净'}`)
      }
    }

    // Signals that arrived during the synchronous work are delivered here, before anything is published.
    await new Promise((resolve) => setImmediate(resolve))
    if (cancelled) throw new Error(`收到 ${cancelled}，已取消，没有生成 ${opts.out}`)
    renameSync(tree, opts.out)
    console.log(`✓ 已把 ${opts.ref}（${sha.slice(0, 12)}）导出：去掉 ${removed} 个文件，${rules.length} 条规则扫描无命中`)
    if (opts.init) console.log(`✓ 已建好只有一个提交的仓库，作者和提交者都是 ${opts.author}；推送由你来做`)
  } finally {
    rmSync(stage, { recursive: true, force: true })
    for (const signal of signals) process.removeListener(signal, cancel)
  }
}

/** True only when this module is the process entry; real paths, since /tmp and /private/tmp are one place. */
const isEntryPoint = () => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  main().catch((error) => {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
