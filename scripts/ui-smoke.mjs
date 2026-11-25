#!/usr/bin/env node
/**
 * Drives the real desktop app through Chrome DevTools Protocol and asserts on
 * the DOM.
 *
 * Why this exists: every earlier gate tested the HTTP API. Four separate
 * user-visible bugs — an undraggable window, a logo under the traffic lights,
 * answers that never rendered, a delete button that cancelled itself — all
 * passed those gates because none of them ever touched a DOM. The delete bug in
 * particular was a race between React 18's synchronous discrete-event flush and
 * an effect that registered a document-level listener, which only reproduces
 * when a genuine click bubbles to `document`.
 *
 * So the events here are real: `Input.dispatchMouseEvent` goes through the
 * browser's input pipeline and produces trusted pointerdown/mousedown/mouseup/
 * click in the right order, which `element.click()` does not.
 *
 * No new dependencies: CDP is plain JSON over a WebSocket, and Node >= 22 ships
 * a WebSocket client.
 *
 * A window becomes visible while this runs — Electron has no usable headless
 * mode. That is the cost of testing the thing that actually ships.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const BOOT_TIMEOUT_MS = 60_000

/**
 * Asks the OS for a free port instead of hard-coding one. A fixed debugging
 * port is worse than inconvenient: if any other Chromium-based app already
 * holds it, this script attaches to *that* program and starts clicking around
 * in someone else's window.
 */
const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })

let passed = 0
let failed = 0
const failures = []

const ok = (label) => {
  passed += 1
  console.log(`  ✓ ${label}`)
}
const bad = (label, detail) => {
  failed += 1
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
const check = (label, condition, detail) => (condition ? ok(label) : bad(label, detail))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Polls until `probe` resolves truthy, so boot races do not turn into flakes.
 *
 * `fatal` is checked outside the probe's try/catch on purpose: a probe throwing
 * means "not ready yet", but a dead child means waiting is pointless, and that
 * distinction is the difference between a useful message and a 60s timeout.
 */
async function waitFor(label, probe, timeoutMs = BOOT_TIMEOUT_MS, everyMs = 250, fatal = null) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const stop = fatal?.()
    if (stop) throw new Error(`${label} 等不到了：${stop}`)
    try {
      // Only `false`/`null`/`undefined` mean "not ready". Treating every falsy
      // value that way once turned a working delete — which correctly left a
      // count of 0 — into a timeout and a false failure.
      const value = await probe()
      if (value !== false && value !== null && value !== undefined) return value
    } catch {
      // Not ready yet; the deadline below is the only thing that ends this.
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(everyMs)
  }
}

/** A minimal CDP client: request/response by id, plus fire-and-forget events. */
function createCdp(url) {
  const socket = new WebSocket(url)
  const pending = new Map()
  let nextId = 1

  const ready = new Promise((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP socket failed')), { once: true })
  })

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id === undefined) return
    const slot = pending.get(message.id)
    if (!slot) return
    pending.delete(message.id)
    if (message.error) slot.reject(new Error(message.error.message))
    else slot.resolve(message.result)
  })

  const send = async (method, params = {}) => {
    await ready
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }

  return { send, close: () => socket.close() }
}

async function main() {
  const cdpPort = await freePort()
  const dataDir = mkdtempSync(join(tmpdir(), 'trident-ui-'))
  const electron = join(root, 'node_modules', '.bin', 'electron')
  const entry = join(root, 'packages', 'desktop', 'dist', 'main.js')

  console.log('▸ 启动桌面程序')
  const child = spawn(
    electron,
    [
      entry,
      `--remote-debugging-port=${cdpPort}`,
      // Electron's single-instance lock is keyed on the user-data path. Without
      // its own, this instance quits the moment it starts whenever the real
      // Trident is already open — and it quits *after* printing "DevTools
      // listening", so the only visible symptom is a connection refused on a
      // port that just announced itself. Give the test its own path and the two
      // can run side by side.
      `--user-data-dir=${join(dataDir, 'chromium')}`,
    ],
    {
      cwd: root,
      // A throwaway store and the credential-free agent: this must not touch the
      // user's real sessions, and it must pass with no agent logged in.
      env: { ...process.env, TRIDENT_DATA_DIR: dataDir, TRIDENT_MOCK: '1', TRIDENT_LOG: 'warn' },
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group. `node_modules/.bin/electron` is a shim that
      // spawns the real Electron binary, so signalling the shim alone leaves a
      // live app behind — which then holds the single-instance lock and stops
      // the user's own Trident from opening at all.
      detached: true,
    },
  )
  child.stdout.on('data', () => {})
  child.stderr.on('data', () => {})


  // A dead child cannot be waited into existence; say so instead of timing out.
  let childExit = null
  child.on('exit', (code, signal) => {
    childExit = signal ?? `code ${code}`
  })

  /** Signals the whole group, so the shim's real Electron goes down with it. */
  const signalGroup = (signal) => {
    if (child.pid === undefined) return
    try {
      process.kill(-child.pid, signal)
    } catch {
      // Group already gone, or never created; fall back to the direct child.
      try {
        child.kill(signal)
      } catch {
        // Nothing left to signal.
      }
    }
  }

  let cdp = null
  /** Synchronous last resort for `process.on('exit')`, which cannot await. */
  const stopNow = () => {
    cdp?.close()
    if (childExit === null) signalGroup('SIGKILL')
  }
  /**
   * Deleting the data directory out from under a still-running hub leaves it
   * writing into nothing, and SIGTERM alone is a request, not a guarantee — so
   * wait for the exit, escalate if it does not come, and only then clean up.
   */
  const stop = async () => {
    cdp?.close()
    if (childExit === null) {
      signalGroup('SIGTERM')
      const died = await Promise.race([
        new Promise((resolve) => child.once('exit', () => resolve(true))),
        sleep(5_000).then(() => false),
      ])
      if (!died) {
        signalGroup('SIGKILL')
        await Promise.race([
          new Promise((resolve) => child.once('exit', resolve)),
          sleep(2_000),
        ])
      }
    }
    rmSync(dataDir, { recursive: true, force: true })
  }
  process.on('exit', stopNow)

  try {
    const target = await waitFor(
      'renderer target',
      async () => {
        const response = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
        const targets = await response.json()
        return targets.find((t) => t.type === 'page' && t.url.startsWith('http://127.0.0.1'))
      },
      BOOT_TIMEOUT_MS,
      250,
      () => (childExit === null ? null : `桌面程序启动后立刻退出了（${childExit}）`),
    )
    cdp = createCdp(target.webSocketDebuggerUrl)
    await cdp.send('Runtime.enable')

    /** Evaluates in the page and returns the value, awaiting promises. */
    const evaluate = async (expression) => {
      const result = await cdp.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? 'page threw')
      }
      return result.result.value
    }

    /** A real click: the input pipeline synthesises pointer + mouse events. */
    const clickAt = async (x, y) => {
      const base = { x, y, button: 'left', buttons: 1, clickCount: 1 }
      await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' })
      await cdp.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 })
      // One frame for React to flush and effects to run before the next assert.
      await evaluate('new Promise((r) => requestAnimationFrame(() => r(1)))')
    }

    /**
     * Centre of the first element matching `selector` whose text passes
     * `textMatch`, in CSS pixels — the coordinate frame CDP input uses.
     */
    const centreOf = async (selector, textMatch = null) => {
      const expression = `(() => {
        const nodes = [...document.querySelectorAll(${JSON.stringify(selector)})]
        const match = ${textMatch === null ? 'nodes[0]' : `nodes.find((n) => n.textContent.trim().includes(${JSON.stringify(textMatch)}))`}
        if (!match) return null
        const r = match.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return null
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`
      return evaluate(expression)
    }

    /** One delete button per session row, so this counts sessions in the rail. */
    const rowCount = () =>
      evaluate('document.querySelectorAll(\'.left-rail [aria-label^="删除"]\').length')

    await waitFor('app shell', () => evaluate("!!document.querySelector('.app-shell')"))
    await waitFor('agents loaded', () =>
      evaluate('!!document.querySelector(\'.left-rail [aria-label="新建 Mock Agent 会话"]\')'),
    )
    console.log('  ✓ 界面已加载')

    console.log('\n▸ 窗口外观（这些是用户报过的 bug）')
    check(
      '顶栏是可拖动区域',
      await evaluate(
        "getComputedStyle(document.querySelector('.topbar')).webkitAppRegion === 'drag'",
      ),
      '窗口会拖不动',
    )
    check(
      'logo 避开了红黄绿三个按钮',
      await evaluate("document.querySelector('.brand').getBoundingClientRect().left >= 70"),
      'logo 会压在系统按钮下面',
    )
    check(
      '顶栏按钮不吃拖动区',
      await evaluate(
        "[...document.querySelectorAll('.topbar button')].every((b) => getComputedStyle(b).webkitAppRegion === 'no-drag')",
      ),
      '按钮点不动',
    )

    console.log('\n▸ 新建会话 → 提问 → 回答落到转录里')
    // The scripted agent on purpose: this must pass on a machine where nobody
    // has logged into dsh/claude/codex, and only it produces a known answer.
    const plus = await centreOf('.left-rail [aria-label="新建 Mock Agent 会话"]')
    if (!plus) throw new Error('找不到 Mock Agent 的新建会话按钮')
    await clickAt(plus.x, plus.y)
    const create = await waitFor('创建表单', () => centreOf('.left-rail button[type="submit"]'))
    // The runtimes treat files nothing alike — one edits without asking, one asks
    // before every write, one cannot write at all. The form is where a working
    // directory gets chosen, so that is where the difference has to be said.
    const accessNote = await evaluate(
      "document.querySelector('.left-rail form .file-access-note')?.textContent?.trim() ?? null",
    )
    check(
      '新建会话表单写明了这个 agent 能对目录做什么',
      typeof accessNote === 'string' && accessNote.length > 0,
      '表单里没有任何说明',
    )
    await clickAt(create.x, create.y)
    const sessionCount = await waitFor('会话出现', async () => {
      const n = await rowCount()
      return n > 0 ? n : false
    })
    check('新建会话成功', sessionCount > 0)

    const box = await centreOf('.composer textarea')
    if (box) {
      await clickAt(box.x, box.y)
      await cdp.send('Input.insertText', { text: 'ui-smoke' })
      const send = await centreOf('.composer button', '发送')
      await clickAt(send.x, send.y)
      // Scoped to the transcript panel, not the whole page: matching anywhere in
      // `body` would also pass on the text still sitting in the input box.
      const answered = await waitFor(
        '回答渲染出来',
        () =>
          evaluate(
            "[...document.querySelectorAll('.transcript-panel .msg-assistant')].some((n) => n.innerText.includes('PONG: ui-smoke'))",
          ),
        45_000,
      ).catch(() => false)
      check('回答真的渲染到转录里', answered === true, '回答只在流式期间出现过')
    } else {
      bad('找到输入框', '没有 .composer textarea')
    }

    // The mock echoes the prompt back as "PONG: <input>", and the leading/trailing
    // whitespace of the input is trimmed. A prompt whose first line is ordinary
    // text and whose second line opens a fenced code block therefore comes back
    // with the fence on its own line, which must render as a real code block (not
    // inline code) with a copy button. Input.insertText writes the newlines into
    // the textarea value without firing the Enter keydown the composer uses to
    // send, so sending still goes through the button below.
    await waitFor(
      '第一个回合结束',
      () =>
        evaluate(
          "![...document.querySelectorAll('.composer button')].some((b) => b.textContent.trim() === '取消')",
        ),
      20_000,
    )
    const codeBox = await centreOf('.composer textarea')
    if (codeBox) {
      await clickAt(codeBox.x, codeBox.y)
      await cdp.send('Input.insertText', { text: '代码示例\n```js\nconst x = 1\n```' })
      const sendCode = await centreOf('.composer button', '发送')
      await clickAt(sendCode.x, sendCode.y)
      const codeBlock = await waitFor(
        '代码块渲染出来',
        () =>
          evaluate(`(() => {
            const blocks = [...document.querySelectorAll('.transcript-panel .msg-assistant .code-block')]
            const hit = blocks.find((b) => (b.querySelector('pre')?.textContent ?? '').includes('const x = 1'))
            if (!hit) return false
            return {
              pre: hit.querySelector('pre')?.textContent ?? '',
              copy: hit.querySelector('.code-copy')?.textContent.trim() ?? '',
            }
          })()`),
        45_000,
      ).catch(() => null)
      check(
        '回答里的代码块渲染成 pre，并且有复制按钮',
        codeBlock !== null && codeBlock.pre.includes('const x = 1') && codeBlock.copy === '复制',
        codeBlock === null ? '没有代码块' : `按钮文案「${codeBlock.copy}」，代码「${codeBlock.pre}」`,
      )
      // Let the turn finish so the model-switch step below sees an idle session
      // instead of skipping itself on a still-running one.
      await waitFor(
        '代码消息回合结束',
        () =>
          evaluate(
            "![...document.querySelectorAll('.composer button')].some((b) => b.textContent.trim() === '取消')",
          ),
        20_000,
      )
    } else {
      bad('找到输入框', '没有 .composer textarea')
    }

    // The action row used to live in an `auto` grid column beside the textarea,
    // so each button added to it took its width out of the input — with 转交 and
    // the two 导出 buttons present the textarea collapsed to a sliver and its
    // placeholder rendered vertically behind 发送.
    const composerLayout = await evaluate(`(() => {
      const box = document.querySelector('.composer')
      const input = box?.querySelector('textarea')
      const actions = box?.querySelector('.composer-actions')
      if (!box || !input || !actions) return null
      const b = box.getBoundingClientRect()
      const i = input.getBoundingClientRect()
      const a = actions.getBoundingClientRect()
      return {
        share: i.width / b.width,
        overlaps: !(a.top >= i.bottom - 1 || a.bottom <= i.top + 1),
      }
    })()`)
    check(
      '输入框没有被按钮挤扁',
      composerLayout !== null && composerLayout.share > 0.8,
      composerLayout === null
        ? '找不到输入区'
        : `输入框只占了 ${Math.round(composerLayout.share * 100)}% 宽`,
    )
    check('按钮没有压在输入框上', composerLayout !== null && composerLayout.overlaps === false)

    console.log('\n▸ 会话中途换模型')
    // The backend always supported this and api.ts always had setModel, but no
    // control ever called it — and the client AgentRow type was missing the
    // `models` field the server had been sending, so the list could not be read.
    const modelSelect = await evaluate(`(() => {
      const select = document.querySelector('.composer [aria-label="切换模型"]')
      if (!select) return null
      return { value: select.value, options: [...select.options].map((o) => o.value), disabled: select.disabled }
    })()`)
    check('有模型切换器', modelSelect !== null, '会话建好了却没有地方换模型')
    check(
      '切换器里列出了 agent 公布的模型',
      modelSelect !== null && modelSelect.options.includes('mock-fast') && modelSelect.options.includes('mock-thinking'),
      modelSelect === null ? '没有切换器' : `只有：${modelSelect.options.join(', ')}`,
    )
    if (modelSelect !== null && !modelSelect.disabled) {
      const target = modelSelect.options.find((value) => value !== modelSelect.value)
      // Not arrow keys: on macOS a focused, closed <select> answers ArrowDown by
      // opening its native popup rather than changing value, so the keypress
      // never reaches onChange and the check fails for a reason unrelated to the
      // app. Setting the value through the element's own setter and dispatching
      // `change` is the event React's onChange actually listens for — the same
      // path a real pick from the popup ends in, so this still exercises the
      // component's handler and the round trip to the hub, not a shortcut.
      await evaluate(`(() => {
        const select = document.querySelector('.composer [aria-label=切换模型]')
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
        setter.call(select, ${JSON.stringify(target)})
        select.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()`)
      const switched = await waitFor(
        '模型切换生效',
        async () => {
          const now = await evaluate("document.querySelector('.composer [aria-label=切换模型]')?.value")
          return now === target ? now : false
        },
        10_000,
      ).catch(() => null)
      // The select is controlled by session.model, so it only stays on `target`
      // if the hub accepted the change and echoed a session.updated back.
      check('换模型之后会话真的换了（hub 确认过）', switched === target, `期望 ${target}`)
    }

    console.log('\n▸ 权限提示（会话被挡住时唯一的出路）')
    /** Sends the scripted agent's permission trigger and returns its buttons. */
    const raisePermission = async () => {
      const box = await centreOf('.composer textarea')
      if (!box) return null
      await clickAt(box.x, box.y)
      await cdp.send('Input.insertText', { text: '[permission] 请求一次权限' })
      const send = await centreOf('.composer button', '发送')
      if (!send) return null
      await clickAt(send.x, send.y)
      return waitFor(
        '权限按钮出现',
        async () => {
          const found = await evaluate(`(() => {
            const panel = document.querySelector('.transcript-panel')
            if (!panel) return null
            const row = [...panel.querySelectorAll('.row')].find((r) => r.querySelector('button'))
            if (!row) return null
            return [...row.querySelectorAll('button')].map((b) => b.textContent.trim())
          })()`)
          return found === null || found.length === 0 ? false : found
        },
        20_000,
      ).catch(() => null)
    }
    const promptGone = () =>
      waitFor(
        '权限条消失',
        async () =>
          (await evaluate(
            "[...document.querySelectorAll('.transcript-panel .row')].filter((r) => r.querySelector('button')).length === 0",
          )) === true,
        20_000,
      ).catch(() => false)

    const labels = await raisePermission()
    check('会话被权限挡住时能看到按钮', labels !== null, '一个按钮都没出现——会话会永远卡住')
    // The names come from the agent in English; a Chinese console showing
    // "Always Allow / Allow / Reject" at the exact moment the user has to make
    // a security decision is where mixed-language UI hurts most.
    check(
      '权限按钮是中文',
      labels !== null && labels.every((label) => !/[A-Za-z]/.test(label)),
      labels === null ? '没有按钮' : `按钮文案：${labels.join(' / ')}`,
    )
    check(
      '没有两个「拒绝」',
      labels !== null && labels.filter((label) => label === '拒绝').length === 1,
      labels === null ? '没有按钮' : `按钮文案：${labels.join(' / ')}`,
    )

    if (labels !== null) {
      const reject = await centreOf('.transcript-panel .row button', '拒绝')
      if (reject) {
        await clickAt(reject.x, reject.y)
        check('点「拒绝」之后会话不再被挡住', (await promptGone()) === true)
      } else {
        bad('找到「拒绝」按钮')
      }
    }

    // A turn parked on a permission prompt is the clearest case of "running and
    // going nowhere", so it is the right place to check 取消 — and that it takes
    // the now-unanswerable prompt down with it rather than leaving buttons that
    // silently do nothing.
    const second = await raisePermission()
    if (second !== null) {
      const cancelBtn = await centreOf('.composer button', '取消')
      check('会话运行中时「取消」按钮在', cancelBtn !== null)
      if (cancelBtn) {
        await clickAt(cancelBtn.x, cancelBtn.y)
        const stopped = await waitFor(
          '会话停下来',
          async () =>
            (await evaluate(
              "![...document.querySelectorAll('.composer button')].some((b) => b.textContent.trim() === '取消')",
            )) === true,
          20_000,
        ).catch(() => false)
        check('点「取消」之后会话不再是运行中', stopped === true)
        check('取消也收掉了已经答不了的权限提示', (await promptGone()) === true)
      }
    } else {
      bad('第二次触发权限提示')
    }

    console.log('\n▸ 出错的回合可以一键重试')
    // The scripted agent fails any prompt containing [fail], the only
    // credentials-free way to reach the "本轮出错" banner. Retry resends that
    // same prompt, so assert on what stays visible afterwards — a second user
    // message and the banner coming back — instead of trying to catch the
    // transient running state.
    const failBox = await centreOf('.composer textarea')
    if (failBox) {
      await clickAt(failBox.x, failBox.y)
      await cdp.send('Input.insertText', { text: '[fail] retry-smoke' })
      const sendFail = await centreOf('.composer button', '发送')
      if (sendFail) {
        await clickAt(sendFail.x, sendFail.y)
        const banner = await waitFor(
          '出错横条出现',
          () => evaluate("!!document.querySelector('.transcript-panel .session-error-banner')"),
          20_000,
        ).catch(() => false)
        check('回合出错后出现「本轮出错」横条', banner === true, '横条没出现')

        if (banner === true) {
          const retry = await centreOf('.transcript-panel .session-error-banner button', '重试')
          check('出错横条里有「重试」按钮', retry !== null, '找不到重试按钮')
          if (retry) {
            /** How many retry-smoke prompts the transcript has shown so far. */
            const retrySmokeMessages = () =>
              evaluate(
                "[...document.querySelectorAll('.transcript-panel article.msg-user')].filter((n) => n.innerText.includes('retry-smoke')).length",
              )
            const before = await retrySmokeMessages()
            await clickAt(retry.x, retry.y)
            const resent = await waitFor(
              '重试把上一句又发了一遍',
              async () => {
                const now = await retrySmokeMessages()
                return now === before + 1 ? now : false
              },
              20_000,
            ).catch(() => false)
            check(
              '点「重试」之后上一句又被发了一遍',
              resent === before + 1,
              `重试前 ${before} 条，重试后 ${await retrySmokeMessages()} 条`,
            )

            const ended = await waitFor(
              '重试的这一轮结束',
              async () =>
                (await evaluate(
                  "![...document.querySelectorAll('.composer button')].some((b) => b.textContent.trim() === '取消')",
                )) === true,
              20_000,
            ).catch(() => false)
            check(
              '重试的这一轮失败后「本轮出错」横条仍然在',
              ended === true &&
                (await evaluate("!!document.querySelector('.transcript-panel .session-error-banner')")),
            )
          }
        }
      } else {
        bad('找到发送按钮')
      }
    } else {
      bad('找到输入框', '没有 .composer textarea')
    }

    console.log('\n▸ 三栏视图')
    const agentCount = await evaluate("document.querySelectorAll('.agent-strip .chip').length")

    // Typed but not sent. Switching layouts unmounts one composer and mounts
    // another, and a draft kept in component state simply disappeared — the user
    // had written something and it was gone with no way back.
    const draft = '这段草稿必须活过布局切换'
    const composer = await centreOf('.composer textarea')
    if (composer) {
      await clickAt(composer.x, composer.y)
      await cdp.send('Input.insertText', { text: draft })
    }

    const toPanes = await centreOf('.topbar button', '三栏')
    if (toPanes) {
      await clickAt(toPanes.x, toPanes.y)
      check(
        '草稿活过了单栏 → 三栏',
        await evaluate(
          `[...document.querySelectorAll('.pane textarea')].some((t) => t.value === ${JSON.stringify(draft)})`,
        ),
        '切到三栏后草稿没了',
      )
      const paneCount = await waitFor(
        '三栏渲染',
        async () => {
          const n = await evaluate("document.querySelectorAll('.pane').length")
          return n > 0 ? n : false
        },
        10_000,
      ).catch(() => 0)
      check('每个 agent 一栏', paneCount === agentCount, `agent ${agentCount} 个，栏 ${paneCount} 个`)
      check('单栏视图已让位', (await evaluate("!!document.querySelector('.center-column')")) === false)

      // The layout bug this guards against is silent: a transcript that cannot
      // shrink pushes its own composer past the bottom of the window, so the
      // input is simply not there any more.
      const layout = await evaluate(`(() => {
        const panes = [...document.querySelectorAll('.pane')]
        return {
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
          offscreen: panes.some((p) => {
            const t = p.querySelector('textarea')
            return t ? t.getBoundingClientRect().bottom > window.innerHeight + 1 : false
          }),
          withInput: panes.filter((p) => p.querySelector('textarea')).length,
          narrowest: Math.min(...panes.map((p) => Math.round(p.getBoundingClientRect().width))),
        }
      })()`)
      check('页面没有被撑到横向滚动', layout.overflow === false)
      check('没有栏把自己的输入框挤出屏幕', layout.offscreen === false)
      check('有会话的栏才有输入框', layout.withInput >= 1, `${layout.withInput} 栏有输入框`)

      // Only reachable when two agents both have a session; on a machine where
      // nobody has logged in, one pane is all there is and there is nothing to
      // keep separate.
      if (layout.withInput >= 2) {
        const first = await centreOf('.pane textarea')
        await clickAt(first.x, first.y)
        await cdp.send('Input.insertText', { text: '草稿隔离检查' })
        const leaked = await evaluate(
          "[...document.querySelectorAll('.pane textarea')].filter((t) => t.value.includes('草稿隔离检查')).length",
        )
        check('草稿不会串栏', leaked === 1, `${leaked} 个输入框拿到了同一段草稿`)
      } else {
        console.log('  · 只有一栏有会话，跳过草稿隔离检查')
      }

      // 布局不再是一个按钮在两种文案之间切：三栏和对照各是一个独立按钮，
      // 再点一次当前那个就回到单栏。
      const toSingle = await centreOf('.topbar button', '三栏')
      if (toSingle) {
        await clickAt(toSingle.x, toSingle.y)
        check(
          '切回单栏恢复原样',
          (await evaluate("!!document.querySelector('.center-column')")) === true &&
            (await evaluate("document.querySelectorAll('.pane').length")) === 0,
        )
        check(
          '草稿也活过了三栏 → 单栏',
          await evaluate(
            `document.querySelector('.composer textarea')?.value === ${JSON.stringify(draft)}`,
          ),
          '切回单栏后草稿没了',
        )
        // Leave nothing behind for the delete step to trip over.
        await evaluate(`(() => {
          const t = document.querySelector('.composer textarea')
          if (!t) return false
          const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
          set.call(t, '')
          t.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        })()`)
      } else {
        bad('找到切回单栏的按钮')
      }
    } else {
      bad('找到三栏按钮')
    }

    console.log('\n▸ 对照视图：一个问题同时问三家')
    const toCompare = await centreOf('.topbar button', '对照')
    if (toCompare) {
      await clickAt(toCompare.x, toCompare.y)
      const ready = await waitFor(
        '对照视图渲染',
        () => evaluate("!!document.querySelector('.compare')"),
        10_000,
      ).catch(() => false)
      check('对照视图打得开', ready === true)

      if (ready === true) {
        const ask = await centreOf('.compare textarea')
        if (ask) {
          await clickAt(ask.x, ask.y)
          await cdp.send('Input.insertText', { text: 'compare-smoke' })
          const go = await centreOf('.compare button', '同时提问')
          if (go) {
            await clickAt(go.x, go.y)
            const cols = await waitFor(
              '结果列出现',
              async () => {
                const n = await evaluate("document.querySelectorAll('.compare-col').length")
                return n > 0 ? n : false
              },
              20_000,
            ).catch(() => 0)
            check('提问后出现结果列', cols > 0, `列数 ${cols}`)

            // The compare is saved to history the moment the broadcast reports
            // back, so the recent-compare list should already name this ask.
            check(
              '「最近的对照」里出现了这次提问',
              await evaluate(
                "document.querySelector('.compare-history')?.innerText.includes('compare-smoke') === true",
              ),
              '发起对照后历史列表里没有这次提问',
            )

            // The whole point of wait:false is that answers stream in rather
            // than appearing all at once when the slowest agent finishes.
            const answered = await waitFor(
              '至少一列答出来',
              () =>
                evaluate(
                  "[...document.querySelectorAll('.compare-col')].some((c) => c.innerText.includes('PONG: compare-smoke'))",
                ),
              60_000,
            ).catch(() => false)
            check('至少一列真的答出了内容', answered === true)

            check(
              '对照视图没有把页面撑到横向滚动',
              await evaluate(
                'document.documentElement.scrollWidth <= document.documentElement.clientWidth',
              ),
            )
          } else {
            bad('找到「同时提问」按钮')
          }
        } else {
          bad('找到对照视图的输入框')
        }
      }

      // Back to single so the delete step below sees the layout it expects.
      const home = await centreOf('.topbar button', '对照')
      if (home) await clickAt(home.x, home.y)
    } else {
      bad('找到「对照」按钮')
    }

    console.log('\n▸ 搜索与用量面板')
    const searchTab = await centreOf('.right-rail button', '搜索')
    if (searchTab) {
      await clickAt(searchTab.x, searchTab.y)
      const box = await centreOf('.right-rail [aria-label="搜索会话内容"]')
      if (box) {
        await clickAt(box.x, box.y)
        await cdp.send('Input.insertText', { text: 'PONG' })
        // Scoped to the result rows, not the whole rail: the rail also holds the
        // query box and other panels, so matching anywhere in it passes even
        // when the search returned nothing at all.
        const hit = await waitFor(
          '搜索出结果',
          () =>
            evaluate(
              "[...document.querySelectorAll('.search-result')].some((n) => n.innerText.includes('PONG'))",
            ),
          15_000,
        ).catch(() => false)
        check('搜索能搜到转录里的内容', hit === true)
      } else {
        bad('找到搜索框')
      }
    } else {
      bad('找到「搜索」标签')
    }

    const usageTab = await centreOf('.right-rail button', '用量')
    if (usageTab) {
      await clickAt(usageTab.x, usageTab.y)
      const shown = await waitFor(
        '用量面板渲染',
        () =>
          evaluate(
            "/(token|回合|还没有用量记录)/.test(document.querySelector('.right-rail').innerText)",
          ),
        10_000,
      ).catch(() => false)
      check('用量面板有内容（数字或那句解释）', shown === true)
    } else {
      bad('找到「用量」标签')
    }

    console.log('\n▸ 命令面板')
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80, modifiers: 4,
    })
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80, modifiers: 4,
    })
    const palette = await waitFor(
      '命令面板打开',
      () => evaluate("!!document.querySelector('[role=\"dialog\"][aria-modal=\"true\"]')"),
      5_000,
    ).catch(() => false)
    check('⌘P 打开命令面板', palette === true)
    if (palette === true) {
      const paletteGroups = await evaluate(
        "(() => { const d = document.querySelector('[role=\"dialog\"][aria-modal=\"true\"]'); return d ? [...d.querySelectorAll('.command-palette-group')].map((g) => g.textContent.trim()) : [] })()",
      )
      const paletteOptions = await evaluate(
        "(() => { const d = document.querySelector('[role=\"dialog\"][aria-modal=\"true\"]'); return d ? [...d.querySelectorAll('[role=\"option\"]')].map((o) => o.textContent.trim()) : [] })()",
      )
      check(
        '命令面板有「新建」分组和「新建 … 会话」命令',
        Array.isArray(paletteGroups) &&
          paletteGroups.includes('新建') &&
          Array.isArray(paletteOptions) &&
          paletteOptions.some((text) => /新建 .+ 会话/.test(text)),
        JSON.stringify({ groups: paletteGroups, options: paletteOptions }).slice(0, 200),
      )
      check(
        '「外观」组里有回合结束提醒的开关命令',
        await evaluate(`(() => {
          const d = document.querySelector('[role="dialog"][aria-modal="true"]')
          if (!d) return false
          const entries = [...d.querySelectorAll('.command-palette-entry')]
          let inAppearance = false
          for (const entry of entries) {
            const group = entry.querySelector('.command-palette-group')?.textContent.trim()
            if (group) inAppearance = group === '外观'
            if (inAppearance && /回合结束提醒/.test(entry.textContent)) return true
          }
          return false
        })()`),
        '「外观」组里找不到回合结束提醒的开关命令',
      )
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      const closed = await waitFor(
        '命令面板关闭',
        async () => (await evaluate("!document.querySelector('[role=\"dialog\"][aria-modal=\"true\"]')")) === true,
        5_000,
      ).catch(() => false)
      check('Esc 关闭命令面板', closed === true)
    }

    console.log('\n▸ 会话改名（T47）')
    const renameButton = await centreOf('.left-rail [aria-label^="改名"]')
    if (renameButton) {
      await clickAt(renameButton.x, renameButton.y)
      const renameInput = await waitFor('重命名输入框', () =>
        centreOf('.left-rail input[aria-label^="重命名"]'),
      ).catch(() => null)
      if (renameInput) {
        await clickAt(renameInput.x, renameInput.y)
        // The editor opens with the existing title; select all before typing so
        // the assertion sees a genuinely new title, not the old one plus suffix.
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4,
        })
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4,
        })
        await cdp.send('Input.insertText', { text: '筛选目标会话' })
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
        })
        await cdp.send('Input.dispatchKeyEvent', {
          type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
        })
        const renamed = await waitFor(
          '新标题出现',
          () =>
            evaluate(
              "[...document.querySelectorAll('.left-rail [aria-label^=\"删除\"]')].some((b) => b.getAttribute('aria-label') === '删除 筛选目标会话')",
            ),
          10_000,
        ).catch(() => false)
        check('改名后列表里出现新标题', renamed === true)
      } else {
        bad('找到重命名输入框', '点「改名」后没有出现输入框')
      }
    } else {
      bad('找到改名按钮', '没有「改名」按钮')
    }

    console.log('\n▸ 会话筛选：按标题或目录过滤')
    const filterBox = await centreOf('.left-rail [aria-label="筛选会话"]')
    if (filterBox) {
      const beforeFilter = await rowCount()
      await clickAt(filterBox.x, filterBox.y)
      await cdp.send('Input.insertText', { text: '筛选目标会话' })
      const onlyMatch = await waitFor(
        '只剩匹配的会话',
        async () => {
          const n = await rowCount()
          return n === 1 ? n : false
        },
        10_000,
      ).catch(() => null)
      check('筛选后只显示匹配的会话', onlyMatch === 1, `还剩 ${await rowCount()} 个`)

      // Swap the query for one that cannot match any session.
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4,
      })
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4,
      })
      await cdp.send('Input.insertText', { text: '不可能匹配的词zzz' })
      const noMatch = await waitFor(
        '出现「没有匹配的会话」',
        () =>
          evaluate(
            "[...document.querySelectorAll('.left-rail .empty')].some((n) => n.textContent.includes('没有匹配的会话'))",
          ),
        5_000,
      ).catch(() => false)
      check('谁都不匹配时显示「没有匹配的会话」', noMatch === true)

      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
      })
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27,
      })
      const restored = await waitFor(
        'Esc 清空筛选后恢复',
        async () => {
          const n = await rowCount()
          return n === beforeFilter ? { count: n } : false
        },
        5_000,
      ).catch(() => null)
      check(
        'Esc 清空筛选后列表恢复',
        restored !== null,
        `期望 ${beforeFilter} 个，实际 ${await rowCount()} 个`,
      )
    } else {
      bad('找到筛选框', '没有 aria-label="筛选会话" 的输入框')
    }

    console.log('\n▸ 删除会话：确认框不能自己取消掉')
    const before = await rowCount()
    const remove = await centreOf('.left-rail [aria-label^="删除"]')
    if (remove) {
      await clickAt(remove.x, remove.y)
      const confirmVisible = await evaluate(
        "document.body.innerText.includes('确认删除')",
      )
      check('确认框点出来后还在（不会被自己的监听器取消）', confirmVisible === true)

      const confirm = await centreOf('.left-rail [aria-label^="确认删除"]')
      if (confirm) {
        await clickAt(confirm.x, confirm.y)
        // Wrapped in an object on purpose: deleting the only session leaves a
        // count of 0, and a bare 0 reads as "not ready yet" to `waitFor` — which
        // turns a working delete into a 15s timeout and a false failure.
        const gone = await waitFor(
          '会话消失',
          async () => {
            const now = await rowCount()
            return now < before ? { count: now } : false
          },
          15_000,
        ).catch(() => null)
        check(
          '确认后会话真的被删掉',
          gone !== null,
          `删除前 ${before}，删除后 ${await rowCount()}`,
        )
      } else {
        bad('找到确认按钮', '确认框消失了')
      }
    } else {
      bad('找到删除按钮', '没有 × 按钮')
    }
  } finally {
    await stop()
    process.off('exit', stopNow)
  }

  console.log(`\n${failed === 0 ? '✓' : '✗'}  ${passed} passed · ${failed} failed`)
  if (failed > 0) {
    console.log('\n失败项：')
    for (const line of failures) console.log(`  - ${line}`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(`\n✗ UI 冒烟测试崩了：${error.message}`)
  process.exitCode = 1
})
