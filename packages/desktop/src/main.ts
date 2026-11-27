import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { app, BrowserWindow, Menu, dialog, screen, shell } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import { createServer } from 'node:net'
import { isSafeExternalUrl } from './external-links.js'

const HUB_START_TIMEOUT_MS = 30_000
/** One health look at the standard port; the slowest first answer seen after a hub restart was 5 s. */
const HUB_PROBE_TIMEOUT_MS = 15_000
/** How long an unanswered port is retried before the app refuses to guess. */
const HUB_ADOPT_BUDGET_MS = 60_000
const HUB_SHUTDOWN_TIMEOUT_MS = 30_000
const WINDOW_STATE_DEBOUNCE_MS = 500
const MIN_WINDOW_WIDTH = 640
const MIN_WINDOW_HEIGHT = 480
const DEFAULT_WINDOW_WIDTH = 1440
const DEFAULT_WINDOW_HEIGHT = 900
const FALLBACK_MAX_WINDOW_WIDTH = 4096
const FALLBACK_MAX_WINDOW_HEIGHT = 4096
const TITLE_BAR_HEIGHT = 32
const MIN_VISIBLE_TITLE_BAR_WIDTH = 120
const MIN_VISIBLE_TITLE_BAR_AREA_RATIO = 0.2

/** How long to wait for the kernel to reap the hub after SIGKILL. */
const SIGKILL_GRACE_MS = 3_000
// The hub stopped printing `?token=` (54c9f6e) so logs never hold it; the page gets the
// token from the hub's boot script, so the bare URL is enough. Older hubs still match.
const HUB_URL_PATTERN = /^trident:\s+(http:\/\/127\.0\.0\.1:\d+\/)(?:\?token=\S+)?\s*$/

let mainWindow: BrowserWindow | null = null
let hubProcess: ChildProcess | null = null
let quitting = false
let shutdownComplete = false
let fatalErrorShown = false
/** Kept so re-opening the window after a close does not need a new hub. */
let hubUrl: string | null = null
/** Set when the hub had to take a random port; reported once the window is up. */
let portFallbackWarning = false
const hubStderrLines: string[] = []

type WindowState = {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized: boolean
}

/** Trident's registered port; the MCP bridge in all three agents targets it. */
const DEFAULT_HUB_PORT = 4317

/** Whether we can bind the port, i.e. no other hub already owns it. */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, '127.0.0.1')
  })
}

function hasExited(child: ChildProcess): boolean {
  return child.pid === undefined || child.exitCode !== null || child.signalCode !== null
}

function rememberHubStderr(line: string): void {
  hubStderrLines.push(line)
  if (hubStderrLines.length > 20) hubStderrLines.shift()
  console.error(`Hub：${line}`)
}

function hubStderrTail(): string {
  return hubStderrLines.length > 0 ? hubStderrLines.join('\n') : '（没有错误输出）'
}

function reportStartupFailure(error: unknown): void {
  if (fatalErrorShown) return
  fatalErrorShown = true
  const reason = error instanceof Error ? error.message : String(error)
  console.error('Trident Hub 启动失败：', error)
  dialog.showErrorBox(
    'Trident 启动失败',
    `无法启动本地后端 Trident Hub（Trident 依赖它运行）。\n\n原因：${reason}\n\n请重新打开 Trident 再试一次；若反复失败，请把下面的错误输出一并反馈。\n\nHub 错误输出（最后 20 行）：\n${hubStderrTail()}`,
  )
}

function reportUnexpectedHubExit(code: number | null, signal: NodeJS.Signals | null): void {
  if (fatalErrorShown) return
  fatalErrorShown = true
  const detail = signal === null ? `退出码 ${code ?? '未知'}` : `信号 ${signal}`
  console.error(`Trident Hub 意外退出：${detail}`)
  dialog.showErrorBox(
    'Trident Hub 意外退出',
    `Trident Hub 已意外退出（${detail}），桌面程序将关闭。\n\nHub 错误输出（最后 20 行）：\n${hubStderrTail()}`,
  )
}

/**
 * The hub's bearer token, from the same file the hub itself mints it into.
 *
 * The directory rule must mirror `resolveDataDir` in the hub's `bin.ts` exactly;
 * disagreeing about it means failing to recognise a hub we started ourselves.
 */
function readHubToken(): string | null {
  const explicit = process.env.TRIDENT_DATA_DIR
  const xdg = process.env.XDG_DATA_HOME
  const dataDir = explicit ?? (xdg ? join(xdg, 'trident') : join(homedir(), '.trident'))
  try {
    const token = readFileSync(join(dataDir, 'token'), 'utf8').trim()
    return token.length > 0 ? token : null
  } catch {
    return null
  }
}

/**
 * The URL of a Trident hub already listening on the standard port, or null.
 *
 * A hub can outlive its app — a force quit, a crash, or a SIGKILL leaves the
 * detached child holding 4317. Spawning a second hub on a random port next to
 * it looks like it works: the window opens, sessions load, and nothing says
 * that every agent's MCP registration still points at the *other* hub, so
 * cross-agent calls quietly go nowhere. Attaching to the one that is already
 * there is both correct and invisible to the user.
 */
type Adoption = { kind: 'hub'; url: string } | { kind: 'foreign' } | { kind: 'unconfirmed' }

/** One look at whatever listens on the standard port. A slow answer is not an answer: it stays `unconfirmed`. */
async function probeStandardPort(): Promise<Adoption> {
  const token = readHubToken()
  if (token === null) return { kind: 'foreign' }
  const signal = AbortSignal.timeout(HUB_PROBE_TIMEOUT_MS)
  try {
    let response = await fetch(`http://127.0.0.1:${DEFAULT_HUB_PORT}/api/ping`, {
      headers: { authorization: `Bearer ${token}` },
      signal,
    })
    let legacyHealth = false
    if (response.status === 404) {
      legacyHealth = true
      response = await fetch(`http://127.0.0.1:${DEFAULT_HUB_PORT}/api/health`, {
        headers: { authorization: `Bearer ${token}` },
        signal,
      })
    }
    if (!response.ok) return { kind: 'foreign' }
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return { kind: 'foreign' }
    // A valid token proves access, not identity. Requiring the full shape of a
    // Trident health response as well means a different service that happens to
    // answer 200 on this port cannot be mistaken for the hub and have the whole
    // window pointed at it.
    const health = body as Record<string, unknown>
    const looksLikeTrident = health.ok === true &&
      typeof health.version === 'string' &&
      typeof health.protocolVersion === 'number' &&
      (!legacyHealth || Array.isArray(health.agents))
    if (!looksLikeTrident) return { kind: 'foreign' }
    return { kind: 'hub', url: `http://127.0.0.1:${DEFAULT_HUB_PORT}/?token=${token}` }
  } catch (error) {
    // A connection that was made but did not answer in time proves nothing either way.
    const name = error instanceof Error ? error.name : ''
    return name === 'TimeoutError' || name === 'AbortError' ? { kind: 'unconfirmed' } : { kind: 'foreign' }
  }
}

/**
 * The URL of a Trident hub already listening on the standard port, or null when what
 * listens there is not one.
 *
 * A hub can outlive its app — a force quit, a crash, or a SIGKILL leaves the
 * detached child holding 4317. Spawning a second hub on a random port next to
 * it looks like it works: the window opens, sessions load, and nothing says
 * that every agent's MCP registration still points at the *other* hub, so
 * cross-agent calls quietly go nowhere. Attaching to the one that is already
 * there is both correct and invisible to the user.
 *
 * A service that does not answer in time is retried for `HUB_ADOPT_BUDGET_MS`; if it still
 * has not said what it is, this throws instead of guessing, because guessing "foreign"
 * is exactly how a second hub gets started next to a healthy one.
 */
async function adoptRunningHub(): Promise<string | null> {
  const deadline = Date.now() + HUB_ADOPT_BUDGET_MS
  for (;;) {
    const result = await probeStandardPort()
    if (result.kind === 'hub') return result.url
    if (result.kind === 'foreign') return null
    if (Date.now() >= deadline) {
      throw new Error(
        `端口 ${DEFAULT_HUB_PORT} 上有程序在监听，但 ${Math.round(HUB_ADOPT_BUDGET_MS / 1000)} 秒内没能确认它是不是 Trident Hub（电脑可能很卡）。` +
          '为避免再起一个重复的 Hub，没有继续启动；请稍等片刻后重新打开。',
      )
    }
    await new Promise((done) => setTimeout(done, 1_000))
  }
}

type HubLaunch = { child: ChildProcess | null; url: string }

async function launchHub(spawnTimeoutMs: number): Promise<HubLaunch> {
  const repoRoot = resolve(__dirname, '..', '..', '..')
  const hubEntry = resolve(repoRoot, 'packages', 'server', 'dist', 'bin.js')
  // The standard port matters: every agent's MCP registration points at
  // http://127.0.0.1:4317, so a random port would silently break the very
  // interconnect this app exists to drive.
  let port = String(DEFAULT_HUB_PORT)
  if (!(await isPortFree(DEFAULT_HUB_PORT))) {
    const adopted = await adoptRunningHub()
    if (adopted !== null) {
      console.error(`端口 ${DEFAULT_HUB_PORT} 上已经有一个 Trident Hub，直接接管它。`)
      return { child: null, url: adopted }
    }
    port = '0'
    console.error(
      `端口 ${DEFAULT_HUB_PORT} 被别的程序占用，改用随机端口；` +
        '注意：三个 agent 经 MCP 互通的通道仍指向固定端口 4317，agent 之间的互相调用会失效。',
    )
    // Silent degradation is the failure mode this warning exists to prevent, and
    // stderr is not somewhere a desktop user ever looks. But it is deferred until
    // the window exists: an app-modal dialog raised before there is any window
    // blocks the app from finishing its own startup, so the warning about a
    // degraded launch would prevent the launch entirely.
    portFallbackWarning = true
  }
  // Starts here, not at the call: waiting on a slow existing hub must not eat the budget
  // a freshly spawned one needs to report its address.
  const signal = AbortSignal.timeout(spawnTimeoutMs)
  const child = spawn('node', [hubEntry, '--port', port], {
    cwd: repoRoot,
    // Inherit the environment untouched. The scripted `mock` agent used to be
    // forced on here: it needs no credentials, which made it the only way to
    // demonstrate relay/broadcast/pipelines while the three real runtimes were
    // still unauthenticated. All three are authenticated now, so a fourth,
    // fake agent in a product about three real ones is just noise. Launch with
    // TRIDENT_MOCK=1 in the environment to get it back for debugging.
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  hubProcess = child
  hubStderrLines.length = 0

  const stdout = createInterface({ input: child.stdout })
  const stderr = createInterface({ input: child.stderr })
  stderr.on('line', rememberHubStderr)

  return new Promise((resolveLaunch, rejectLaunch) => {
    let settled = false

    const cleanup = (): void => {
      stdout.off('line', onStdoutLine)
      child.off('error', onError)
      child.off('exit', onExit)
      signal.removeEventListener('abort', onAbort)
    }
    const succeed = (url: string): void => {
      if (settled) return
      settled = true
      cleanup()
      resolveLaunch({ child, url })
    }
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      rejectLaunch(error)
    }
    const onStdoutLine = (line: string): void => {
      const match = HUB_URL_PATTERN.exec(line)
      if (match) succeed(match[1])
    }
    const onError = (error: Error): void => {
      fail(new Error(`无法创建 Hub 进程：${error.message}`))
    }
    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
      const detail = exitSignal === null ? `退出码 ${code ?? '未知'}` : `信号 ${exitSignal}`
      fail(new Error(`Hub 在报告地址前退出（${detail}）`))
    }
    const onAbort = (): void => {
      fail(new Error('等待 Hub 报告地址超过 30 秒'))
    }

    stdout.on('line', onStdoutLine)
    child.once('error', onError)
    child.once('exit', onExit)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

function installMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: 'Trident',
      role: 'appMenu',
      submenu: [
        { label: '关于 Trident', role: 'about' },
        { type: 'separator' },
        { label: '隐藏 Trident', role: 'hide' },
        { type: 'separator' },
        { label: '退出 Trident', role: 'quit' },
      ],
    },
    {
      // On macOS ⌘C / ⌘V / ⌘X / ⌘A / ⌘Z reach a text field only through these menu roles;
      // without this menu, pasting into the composer silently does nothing.
      label: '编辑',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '拷贝', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '粘贴并匹配样式', role: 'pasteAndMatchStyle' },
        { label: '删除', role: 'delete' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { type: 'separator' },
        { label: '实际大小', role: 'resetZoom' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
        { label: '开发者工具', role: 'toggleDevTools' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '缩放', role: 'zoom' },
        { type: 'separator' },
        { label: '前置全部窗口', role: 'front' },
      ],
    },
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

/** Adds the marker the page uses to switch on desktop-only chrome. */
function withDesktopFlag(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.searchParams.set('desktop', '1')
    return parsed.toString()
  } catch {
    return url
  }
}

/** The scheme alone, so a warning never echoes a URL that may carry the hub token. */
function protocolOf(target: string): string {
  try {
    return new URL(target).protocol
  } catch {
    return '无法解析'
  }
}

/** Whether `target` stays on the hub's own origin, token and query aside. */
function isSameOrigin(target: string, interfaceUrl: string): boolean {
  try {
    return new URL(target).origin === new URL(interfaceUrl).origin
  } catch {
    return false
  }
}

function windowStatePath(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

function maximumWindowSize(): { width: number; height: number } {
  try {
    const workAreas = screen.getAllDisplays().map(({ workArea }) => workArea)
    if (workAreas.length === 0) {
      return { width: FALLBACK_MAX_WINDOW_WIDTH, height: FALLBACK_MAX_WINDOW_HEIGHT }
    }

    const left = Math.min(...workAreas.map((area) => area.x))
    const top = Math.min(...workAreas.map((area) => area.y))
    const right = Math.max(...workAreas.map((area) => area.x + area.width))
    const bottom = Math.max(...workAreas.map((area) => area.y + area.height))
    const width = right - left
    const height = bottom - top
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { width: FALLBACK_MAX_WINDOW_WIDTH, height: FALLBACK_MAX_WINDOW_HEIGHT }
    }
    return { width, height }
  } catch {
    return { width: FALLBACK_MAX_WINDOW_WIDTH, height: FALLBACK_MAX_WINDOW_HEIGHT }
  }
}

function intersectsDisplay(state: Required<Pick<WindowState, 'x' | 'y' | 'width' | 'height'>>): boolean {
  return screen.getAllDisplays().some(({ workArea }) => {
    const intersectionWidth = Math.max(
      0,
      Math.min(state.x + state.width, workArea.x + workArea.width) - Math.max(state.x, workArea.x),
    )
    const intersectionHeight = Math.max(
      0,
      Math.min(state.y + TITLE_BAR_HEIGHT, workArea.y + workArea.height) -
        Math.max(state.y, workArea.y),
    )
    const intersectionArea = intersectionWidth * intersectionHeight
    const requiredArea = state.width * TITLE_BAR_HEIGHT * MIN_VISIBLE_TITLE_BAR_AREA_RATIO

    // 能看见不等于能操作；标题栏无法拖动的窗口等于打不开。
    return intersectionWidth >= MIN_VISIBLE_TITLE_BAR_WIDTH && intersectionArea >= requiredArea
  })
}

function readWindowState(): WindowState | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(windowStatePath(), 'utf8'))
    if (typeof parsed !== 'object' || parsed === null) return null

    const candidate = parsed as Record<string, unknown>
    const numericFields = [candidate.x, candidate.y, candidate.width, candidate.height]
    if (!numericFields.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      return null
    }

    const maximumSize = maximumWindowSize()
    const state = {
      x: candidate.x as number,
      y: candidate.y as number,
      width: Math.min(
        maximumSize.width,
        Math.max(MIN_WINDOW_WIDTH, candidate.width as number),
      ),
      height: Math.min(
        maximumSize.height,
        Math.max(MIN_WINDOW_HEIGHT, candidate.height as number),
      ),
      isMaximized: candidate.isMaximized === true,
    }
    if (intersectsDisplay(state)) return state
    return { width: state.width, height: state.height, isMaximized: state.isMaximized }
  } catch {
    return null
  }
}

function writeWindowState(window: BrowserWindow): void {
  if (window.isDestroyed()) return
  const bounds = window.getNormalBounds()
  const state: WindowState = {
    x: bounds.x,
    y: bounds.y,
    width: Math.max(MIN_WINDOW_WIDTH, bounds.width),
    height: Math.max(MIN_WINDOW_HEIGHT, bounds.height),
    isMaximized: window.isMaximized(),
  }

  try {
    writeFileSync(windowStatePath(), `${JSON.stringify(state)}\n`, 'utf8')
  } catch (error) {
    console.error('无法保存窗口大小和位置：', error)
  }
}

function openMainWindow(url: string): BrowserWindow {
  const savedState = readWindowState()
  const savedPosition =
    savedState?.x !== undefined && savedState.y !== undefined
      ? { x: savedState.x, y: savedState.y }
      : { center: true }
  const window = new BrowserWindow({
    width: savedState?.width ?? DEFAULT_WINDOW_WIDTH,
    height: savedState?.height ?? DEFAULT_WINDOW_HEIGHT,
    ...savedPosition,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    title: 'Trident · 三个 Agent 的控制台',
    backgroundColor: '#111111',
    titleBarStyle: 'hiddenInset',
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
    },
  })
  mainWindow = window
  let stateWriteTimer: NodeJS.Timeout | null = null

  const scheduleStateWrite = (): void => {
    if (stateWriteTimer !== null) clearTimeout(stateWriteTimer)
    stateWriteTimer = setTimeout(() => {
      stateWriteTimer = null
      writeWindowState(window)
    }, WINDOW_STATE_DEBOUNCE_MS)
    stateWriteTimer.unref?.()
  }

  window.once('ready-to-show', () => {
    if (window.isDestroyed()) return
    if (savedState?.isMaximized) window.maximize()
    window.show()
  })
  window.on('resize', scheduleStateWrite)
  window.on('move', scheduleStateWrite)
  window.on('maximize', scheduleStateWrite)
  window.on('unmaximize', scheduleStateWrite)
  window.on('close', () => {
    if (stateWriteTimer !== null) {
      clearTimeout(stateWriteTimer)
      stateWriteTimer = null
    }
    writeWindowState(window)
  })
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null
  })
  window.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    let isLoopback = false
    try {
      isLoopback = new URL(targetUrl).hostname === '127.0.0.1'
    } catch {
      // Not a URL at all, so certainly not loopback; the filter below decides.
    }

    if (isLoopback) return { action: 'allow' }

    if (isSafeExternalUrl(targetUrl)) {
      void shell.openExternal(targetUrl).catch((error: unknown) => {
        console.error('无法用系统浏览器打开外部链接：', error)
      })
    } else {
      console.warn(`已拒绝把非安全协议的链接交给系统打开（协议：${protocolOf(targetUrl)}）`)
    }
    return { action: 'deny' }
  })

  // `will-navigate` covers links without a target and script-driven navigation,
  // which the window-open handler never sees. Anything off the hub's own origin
  // would replace the console, so it is blocked here and, when safe, handed to
  // the system browser instead.
  window.webContents.on('will-navigate', (event, targetUrl) => {
    if (isSameOrigin(targetUrl, url)) return

    event.preventDefault()
    if (isSafeExternalUrl(targetUrl)) {
      void shell.openExternal(targetUrl).catch((error: unknown) => {
        console.error('无法用系统浏览器打开外部链接：', error)
      })
    } else {
      console.warn(`已阻止跳转到非安全协议的地址（协议：${protocolOf(targetUrl)}）`)
    }
  })


  // `desktop=1` is what switches on the title-bar styling inside the page. Doing
  // it there rather than with insertCSS means the same CSS is visible, testable
  // and debuggable in a plain browser.
  const desktopUrl = withDesktopFlag(url)
  void window.loadURL(desktopUrl).catch((error: unknown) => {
    if (quitting || fatalErrorShown) return
    fatalErrorShown = true
    const reason = error instanceof Error ? error.message : String(error)
    console.error('无法加载 Trident 界面：', error)
    dialog.showErrorBox('Trident 界面加载失败', `无法加载 Trident 界面。\n\n原因：${reason}`)
    app.quit()
  })
  return window
}

function waitForExit(child: ChildProcess, signal: AbortSignal): Promise<boolean> {
  if (hasExited(child)) return Promise.resolve(true)

  return new Promise((resolveWait) => {
    let settled = false
    const cleanup = (): void => {
      child.off('exit', onExit)
      signal.removeEventListener('abort', onAbort)
    }
    const finish = (exited: boolean): void => {
      if (settled) return
      settled = true
      cleanup()
      resolveWait(exited)
    }
    const onExit = (): void => finish(true)
    const onAbort = (): void => finish(false)

    child.once('exit', onExit)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

async function stopHub(signal: AbortSignal): Promise<void> {
  const child = hubProcess
  if (child === null || hasExited(child)) return

  const exit = waitForExit(child, signal)
  if (!child.kill('SIGTERM')) console.error('无法向 Trident Hub 发送 SIGTERM')
  const exited = await exit
  if (exited || hasExited(child)) return

  // SIGKILL is not instantaneous. Returning here would let Electron exit while
  // the hub — and the agent subprocesses it owns — are still winding down, which
  // is exactly the orphan the hub's own shutdown works so hard to avoid.
  console.error('Trident Hub 在 30 秒内未退出，发送 SIGKILL')
  child.kill('SIGKILL')
  const reaped = await waitForExit(child, AbortSignal.timeout(SIGKILL_GRACE_MS))
  if (!reaped && !hasExited(child)) {
    console.error(`Trident Hub 在 SIGKILL 后 ${SIGKILL_GRACE_MS} 毫秒内仍未退出，可能残留子进程`)
  }
}

function beginShutdown(): void {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), HUB_SHUTDOWN_TIMEOUT_MS)
  timer.unref?.()

  void stopHub(controller.signal)
    .catch((error: unknown) => {
      console.error('关闭 Trident Hub 时出错：', error)
    })
    .finally(() => {
      clearTimeout(timer)
      shutdownComplete = true
      app.quit()
    })
}

const hasSingleInstanceLock = app.requestSingleInstanceLock()

if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const window = mainWindow
    if (window === null || window.isDestroyed()) return
    if (window.isMinimized()) window.restore()
    window.show()
    window.focus()
  })

  app.on('before-quit', (event) => {
    if (shutdownComplete) return
    event.preventDefault()
    if (quitting) return
    quitting = true
    beginShutdown()
  })

  // ⌘Q goes through `before-quit`; a signal does not. Without this, a `kill`, a
  // Ctrl-C on a terminal launch, or a logout takes Electron down and leaves the
  // hub — a detached child — orphaned on port 4317, where it silently degrades
  // the next launch. Routing signals through `app.quit()` reuses the one
  // shutdown path that actually stops the hub.
  for (const received of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(received, () => {
      console.error(`收到 ${received}，正在关闭 Trident Hub…`)
      app.quit()
    })
  }

  // macOS convention, and the right behaviour for this product: closing the
  // window must not kill the agents. Sessions are long-running, so the hub keeps
  // going and the icon stays in the Dock; ⌘Q is what actually quits.
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  // Clicking the Dock icon (or launching again) brings the console back.
  app.on('activate', () => {
    if (quitting) return
    const existing = BrowserWindow.getAllWindows()[0]
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.focus()
      return
    }
    if (hubUrl !== null) openMainWindow(hubUrl)
  })

  void app.whenReady().then(async () => {
    installMenu()
    // The launcher execs the stock Electron binary, so without this the Dock
    // shows Electron's atom instead of the bundle icon.
    app.dock?.setIcon(join(__dirname, '..', 'assets', 'icon.png'))

    try {
      const launch = await launchHub(HUB_START_TIMEOUT_MS)
      // Null when we attached to a hub someone else started. It is not ours to
      // watch and not ours to kill — `stopHub` already no-ops on a null child.
      // Deliberately no supervision either: if an adopted hub goes away the UI
      // shows 已断开 and reconnects when it returns, which is a better outcome
      // than this window force-quitting over a process it does not own.
      launch.child?.once('exit', (code, signal) => {
        if (hubProcess === launch.child) hubProcess = null
        if (quitting) return
        reportUnexpectedHubExit(code, signal)
        app.quit()
      })
      // A signal can arrive while the hub is still starting. The shutdown it
      // triggered ran when `hubProcess` was still null, found nothing to stop,
      // and marked itself complete — so this hub, spawned moments later, would
      // never be stopped by anything. Stop it here instead.
      if (quitting) {
        await stopHub(AbortSignal.timeout(HUB_SHUTDOWN_TIMEOUT_MS)).catch((error: unknown) => {
          console.error('关闭启动中途被打断的 Hub 时出错：', error)
        })
        shutdownComplete = true
        app.quit()
        return
      }

      hubUrl = launch.url
      const window = openMainWindow(launch.url)
      if (portFallbackWarning) {
        // Attached to the window, so macOS renders it as a sheet the user can
        // dismiss rather than a floating box that steals the whole app.
        window.once('ready-to-show', () => {
          if (window.isDestroyed()) return
          void dialog.showMessageBox(window, {
            type: 'warning',
            title: 'Trident 端口被占用',
            message: `端口 ${DEFAULT_HUB_PORT} 被别的程序占用了。`,
            detail:
              'Trident 会改用随机端口启动，界面可以正常使用，' +
              '但三个 agent 经 MCP 互通的通道仍指向固定端口 4317，agent 之间的互相调用会失效。\n\n' +
              `释放 ${DEFAULT_HUB_PORT} 端口后重启 Trident 即可恢复。`,
            buttons: ['知道了'],
          })
        })
      }
    } catch (error) {
      reportStartupFailure(error)
      app.quit()
    }
  })
}
