import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { renderPlist } from './hub-service.mjs'

const exec = promisify(execFile)
const doctor = fileURLToPath(new URL('./doctor.mjs', import.meta.url))

// Stub successful CLI probes so the diagnostic assertions do not depend on
// launching three shell processes within the production timeout under gate load.
const runDoctor = `
  import assert from "node:assert/strict"
  import childProcess from "node:child_process"
  import { syncBuiltinESMExports } from "node:module"
  import { promisify } from "node:util"

  const exec = promisify(childProcess.execFile)
  const stalledAuth = process.argv[2] === "stalled-auth"
  const loggedOut = process.argv[2] === "logged-out"
  let authFailure
  childProcess.execFile = Object.assign(function execFile() {}, {
    [promisify.custom]: async (bin, args, options) => {
      if (args[0] === "--version") return { stdout: "fixture-version\\n" }
      if (bin === "claude" && args.join(" ") === "auth status") {
        if (stalledAuth) {
          try {
            return await exec(process.execPath, ["--eval",
              'process.on("SIGTERM", () => {}); setTimeout(() => {}, 8000)'], options)
          } catch (error) {
            authFailure = error
            throw error
          }
        }
        if (loggedOut) {
          throw Object.assign(new Error("Not logged in"), { code: 1, stdout: JSON.stringify({ loggedIn: false }) })
        }
        return { stdout: JSON.stringify({ loggedIn: true }) }
      }
      throw new Error("Unexpected CLI probe: " + bin + " " + args.join(" "))
    },
  })
  syncBuiltinESMExports()
  globalThis.fetch = async () => ({ ok: false, status: 503 })
  await import(process.argv[1])
  if (stalledAuth) {
    assert.equal(authFailure?.killed, true)
    assert.equal(authFailure.signal, "SIGKILL")
  }
`

async function fixture(t, enabled, { unbuilt = false, brokenLogin = false, linkedLogin = false, stalledAuth = false, loggedOut = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'trident-doctor-'))
  t.after(() => rm(home, { force: true, recursive: true }))
  const consentDir = join(home, '.trident')
  if (enabled) {
    const launchAgents = join(home, 'Library', 'LaunchAgents')
    await mkdir(launchAgents, { recursive: true })
    const env = { TRIDENT_ANTIGRAVITY: '1', TRIDENT_DATA_DIR: join(home, 'hub state') }
    await writeFile(join(launchAgents, 'com.trident.hub.plist'), renderPlist({ nodePath: process.execPath, repoRoot: home, home, env }))
    const legacyLogin = join(home, '.gemini', 'antigravity-cli')
    await mkdir(legacyLogin, { recursive: true })
    await writeFile(join(legacyLogin, 'antigravity-oauth-token'), 'fixture')
  }
  if (brokenLogin || linkedLogin) {
    await mkdir(consentDir)
    const loginHome = join(consentDir, 'agy-login')
    if (linkedLogin) await symlink(home, loginHome)
    else await writeFile(loginHome, 'not a directory')
  }
  if (loggedOut) {
    await writeFile(join(home, '.claude.json'), JSON.stringify({ oauthAccount: {} }))
  }
  const authScenario = stalledAuth ? 'stalled-auth' : loggedOut ? 'logged-out' : 'normal'
  let entry = doctor
  if (unbuilt) {
    const scripts = join(home, 'scripts')
    await mkdir(scripts)
    for (const name of ['doctor.mjs', 'antigravity-risk.mjs', 'hub-service.mjs']) {
      await copyFile(new URL(name, import.meta.url), join(scripts, name))
    }
    entry = join(scripts, 'doctor.mjs')
  }
  return () => exec(process.execPath, [
    '--input-type=module', '--eval', runDoctor, entry, authScenario,
  ], { env: { HOME: home, PATH: '' }, timeout: 10_000, killSignal: 'SIGKILL' })
}

test('doctor suggests full mode when all three CLIs are installed', { timeout: 15_000 }, async (t) => {
  const run = await fixture(t, false)
  const { stdout } = await run()
  assert.match(stdout, /三个员工都已安装，可以开启满血模式.*确认 Google 条款风险/)
  assert.match(stdout, /node scripts\/init-project.mjs <项目目录> --full/)
  assert.match(stdout, /npm run hub -- install --full/)
})

test('doctor rejects enabled agy without its dedicated login', { timeout: 15_000 }, async (t) => {
  const run = await fixture(t, true)
  await assert.rejects(run(), (error) => error.code === 1 &&
    /✗\s+Antigravity 专用 HOME 尚未登录/.test(error.stdout) &&
    /AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true HOME='[^']+\/\.trident\/agy-login' agy/.test(error.stdout))
})

test('doctor reports missing builds and continues without installed dependencies', { timeout: 15_000 }, async (t) => {
  const run = await fixture(t, false, { unbuilt: true })
  const { stdout, stderr } = await run()
  assert.match(stdout, /工具链/)
  assert.match(stdout, /@trident\/protocol 未构建/)
  assert.match(stdout, /npm install && npm run build/)
  assert.match(stdout, /agy 未启用.*已安装 fixture-version/)
  assert.match(stdout, /MCP 注册/)
  assert.doesNotMatch(stderr, /ERR_MODULE_NOT_FOUND/)
})

test('doctor reports a broken dedicated login path before continuing', { timeout: 15_000 }, async (t) => {
  const run = await fixture(t, true, { brokenLogin: true })
  await assert.rejects(run(), (error) => error.code === 1 &&
    /无法检查 Antigravity 专用 HOME .*agy-login/.test(error.stdout) &&
    /专用 HOME 必须是目录/.test(error.stdout) && /MCP 注册/.test(error.stdout) && /Hub/.test(error.stdout))
})

test('doctor bounds a stalled Claude auth probe and continues checking full mode', { timeout: 15_000 }, async (t) => {
  const run = await fixture(t, true, { stalledAuth: true })
  await assert.rejects(run(), (error) => error.code === 1 &&
    /Claude 未登录/.test(error.stdout) &&
    /Antigravity 专用 HOME 尚未登录/.test(error.stdout) &&
    /MCP 注册/.test(error.stdout) && /Hub/.test(error.stdout))
})

test('doctor honors Claude logged-out JSON on exit 1 despite stale credentials', { timeout: 15_000 }, async (t) => {
  const run = await fixture(t, false, { loggedOut: true })
  const { stdout } = await run()
  assert.match(stdout, /Claude 未登录/)
  assert.doesNotMatch(stdout, /Claude 凭据存在|Claude 已登录/)
})

test('doctor rejects a symlink to the regular HOME as an agy login', { timeout: 15_000 }, async (t) => {
  const run = await fixture(t, true, { linkedLogin: true })
  await assert.rejects(run(), (error) => error.code === 1 &&
    /专用 HOME.*不能是符号链接/.test(error.stdout) &&
    !/专用 HOME 登录文件已就绪/.test(error.stdout) && /MCP 注册/.test(error.stdout))
})
