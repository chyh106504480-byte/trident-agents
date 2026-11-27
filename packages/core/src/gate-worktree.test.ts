import assert from 'node:assert/strict'
import childProcess, { ChildProcess, execFile } from 'node:child_process'
import { once } from 'node:events'
import { proveQuiescence } from './quiescence.js'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { delimiter, join, relative } from 'node:path'
import { describe, it, mock } from 'node:test'
import { TridentError } from '@trident/protocol'
import type { GateSpec } from '@trident/protocol'
import { checkProtected, checkRules, checkScope, codexSandboxArgv, commandFindings, runGate } from './gate.js'
import { matchGlob } from './glob.js'
import { createTaskSupervisor } from './task-supervisor.js'
import { createWorktreeManager } from './worktree.js'
import type { WorktreeManager } from './worktree.js'
import {
  FAKE_SETUP_COMMAND_TIMEOUT_MS,
  FAKE_SETUP_TEST_TIMEOUT_MS,
  taskGate,
  orgFile,
  workerReportReply,
  supervisorOrg,
  createSupervisorFixture,
  assignSupervisorTask,
  closeSupervisorFixture,
  git,
  gitFixture,
  testLogger,
  waitForTestEvent,
  waitForPath,
  waitForProcessesGone,
  waitForPidMarker,
  setupTreeCommand,
  emptyGateSpec,
  gateFixture,
  gateTreeCommand,
  canStartPs,
  deferredTest,
  fixture,
} from './test-support.js'

describe('matchGlob', () => {
  it('matches recursive, segment and single-character wildcards', () => {
    assert.equal(matchGlob('packages/**/*.ts', 'packages/a.ts'), true)
    assert.equal(matchGlob('packages/**/*.ts', 'packages/x/y/a.ts'), true)
    assert.equal(matchGlob('packages/*/package.json', 'packages/x/package.json'), true)
    assert.equal(matchGlob('packages/*/package.json', 'packages/x/y/package.json'), false)
    assert.equal(matchGlob('file?.ts', 'file1.ts'), true)
    assert.equal(matchGlob('file?.ts', 'file12.ts'), false)
  })

  it('treats regular-expression metacharacters literally', () => {
    assert.equal(matchGlob('src/a+b.(ts)', 'src/a+b.(ts)'), true)
    assert.equal(matchGlob('src/a+b.(ts)', 'src/aaabXts'), false)
    assert.equal(matchGlob('literal[1].ts', 'literal[1].ts'), true)
  })
})

describe('gate pure checks', () => {
  it('protects glob matches and only accepts an exact task allowance', () => {
    const changed = ['package.json', 'packages/core/package.json', 'packages/core/src/gate.ts']
    const protectedFiles = ['package.json', 'packages/*/package.json']
    assert.deepEqual(
      checkProtected(changed, protectedFiles, ['package.json', 'packages/**']),
      [{
        source: 'protected',
        severity: 'error',
        id: null,
        file: 'packages/core/package.json',
        line: null,
        message: '受保护文件 packages/core/package.json 不能修改；只有任务在 files 中逐字点名该路径时才允许修改。',
      }],
    )
  })

  it('reports files outside task globs and applies ** across zero or more directories', () => {
    const findings = checkScope(
      ['packages/core/src/gate.ts', 'packages/gate.ts', 'docs/readme.md'],
      ['packages/**/*.ts'],
    )
    assert.deepEqual(findings.map((finding) => finding.file), ['docs/readme.md'])
  })

  it('applies include and per-rule exclude globs while checking comment lines and line numbers', () => {
    const spec = emptyGateSpec({
      include: ['packages/**/*.ts'],
      rules: [{
        id: 'comment-rule',
        severity: 'error',
        pattern: 'FORBIDDEN',
        message: '命中规则',
        exclude: ['**/*.test.ts'],
      }],
    })
    const findings = checkRules([
      { path: 'docs/example.ts', text: '// FORBIDDEN' },
      { path: 'packages/core/src/skip.test.ts', text: '// FORBIDDEN' },
      { path: 'packages/core/src/source.ts', text: 'const ok = true\n\n// FORBIDDEN\n' },
    ], spec)
    assert.equal(findings.length, 1)
    assert.deepEqual(findings[0], {
      source: 'rule',
      severity: 'error',
      id: 'comment-rule',
      file: 'packages/core/src/source.ts',
      line: 3,
      message: '命中规则',
    })
  })

  it('turns an unexpectedly invalid rule pattern into an error finding', () => {
    const findings = checkRules([], emptyGateSpec({
      rules: [{ id: 'broken', severity: 'warn', pattern: '[', message: 'broken' }],
    }))
    assert.equal(findings.length, 1)
    assert.equal(findings[0].severity, 'error')
    assert.equal(findings[0].id, 'broken')
  })

  it('matches and ignores examples for every real organisation rule', () => {
    const realGate = (JSON.parse(readFileSync(orgFile, 'utf8')) as { project: { gate: GateSpec } }).project.gate
    // These samples specify the repository's coding rules, independent of staffing and limits.
    const cases: Record<string, { hit: string; miss: string }> = {
      G01: { hit: ['console', ".log('debug')"].join(''), miss: 'logger.info(\'kept\')' },
      G02: {
        hit: ["import { value } from '", "./value'"].join(''),
        miss: ["import { value } from '", "./value.js'"].join(''),
      },
      G03: { hit: '// @ts-' + 'ignore', miss: '// explanation' },
      G04: { hit: '// TO' + 'DO remove this', miss: '// complete' },
    }
    for (const rule of realGate.rules) {
      const sample = cases[rule.id]
      assert.ok(sample, `missing test sample for ${rule.id}`)
      const spec = emptyGateSpec({ include: realGate.include, rules: [rule] })
      const path = 'packages/core/src/example.ts'
      assert.equal(checkRules([{ path, text: sample.hit }], spec).length, 1, `${rule.id} hit`)
      assert.equal(checkRules([{ path, text: sample.miss }], spec).length, 0, `${rule.id} miss`)
    }
  })
})

describe('gate command findings', () => {
  const realGate = (JSON.parse(readFileSync(orgFile, 'utf8')) as { project: { gate: GateSpec } }).project.gate
  // Compiler diagnostic parsing is a gate contract; the build command must expose its pattern.
  const tscPattern = realGate.commands.find((command) => command.id === 'build')?.errorPattern

  it('parses every tsc error with the real organisation pattern', () => {
    assert.ok(tscPattern)
    const findings = commandFindings(
      'build',
      [
        "packages/core/src/a.ts(12,4): error TS2322: Type 'string' is not assignable",
        'packages/core/src/b.ts(7,1): error TS2304: Cannot find name X',
      ].join('\n'),
      2,
      false,
      tscPattern,
    )
    assert.deepEqual(findings.map(({ file, line, message }) => ({ file, line, message })), [
      { file: 'packages/core/src/a.ts', line: 12, message: "TS2322: Type 'string' is not assignable" },
      { file: 'packages/core/src/b.ts', line: 7, message: 'TS2304: Cannot find name X' },
    ])
  })

  it('falls back to the last 40 output lines when nothing parses', () => {
    const output = Array.from({ length: 50 }, (_, index) => `line-${index + 1}`).join('\n')
    const [finding] = commandFindings('test', output, 1, false, '^never$')
    assert.equal(finding.message.includes('line-10'), false)
    assert.equal(finding.message.includes('line-11'), true)
    assert.equal(finding.message.includes('line-50'), true)
  })

  it('reports timeouts without treating output as diagnostics', () => {
    const [finding] = commandFindings('test', 'ignored.ts(1,1): error TS1: ignored', null, true, tscPattern)
    assert.match(finding.message, /超时/)
    assert.equal(finding.file, null)
  })

  it('deduplicates the same parsed file, line and message', () => {
    assert.ok(tscPattern)
    const line = 'packages/core/src/a.ts(2,3): error TS9999: duplicate'
    const findings = commandFindings('build', `${line}\n${line}\n`, 1, false, tscPattern)
    assert.equal(findings.length, 1)
  })
})

describe('runGate', () => {
  const identitySandbox = (argv: readonly string[]): string[] => [...argv]
  const writeMarkerCommand = (marker: string): string[] => [
    process.execPath,
    '-e',
    "require('node:fs').writeFileSync(process.argv[1], 'ran')",
    marker,
  ]

  it('runs successful and failing commands, writes both logs and aggregates failure', async () => {
    const worktree = gateFixture()
    const logDir = join(worktree, 'logs')
    const numberedLines = Array.from({ length: 50 }, (_, index) => `line-${index + 1}`).join('\n')
    const expectedFailureOutput = `${numberedLines}\n${'汉'.repeat(70_000)}`
    writeFileSync(join(worktree, 'failure-output'), expectedFailureOutput)
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [
          { id: 'success', argv: ['/bin/sh', '-c', 'printf success-output'], timeoutMs: 30_000 },
          { id: 'failure', argv: ['/bin/sh', '-c', 'cat failure-output; exit 2'], timeoutMs: 30_000 },
        ],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir,
      logPrefix: 'gate-c1-a1',
      sandbox: identitySandbox,
    })

    assert.equal(result.passed, false)
    assert.deepEqual(result.commands.map((command) => command.id), ['success', 'failure'])
    assert.equal(readFileSync(join(logDir, 'gate-c1-a1-success.log'), 'utf8'), 'success-output')
    assert.equal(readFileSync(join(logDir, 'gate-c1-a1-failure.log'), 'utf8'), expectedFailureOutput)
    const outputTail = result.commands[1].outputTail
    assert.equal(outputTail.split('\n').length <= 40, true)
    assert.equal(Buffer.byteLength(outputTail) <= 8 * 1024, true)
    assert.equal(outputTail.includes('\uFFFD'), false)
    assert.equal(expectedFailureOutput.endsWith(outputTail), true)
    assert.equal(result.findings.some((finding) => finding.id === 'success'), false)
    assert.equal(result.findings.some((finding) => finding.id === 'failure'), true)
  })

  it('keeps a successful gate passing when its command log cannot be opened', async () => {
    const worktree = gateFixture()
    const logDir = join(worktree, 'not-a-directory')
    writeFileSync(logDir, 'blocks mkdir')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'no-log',
          argv: ['/bin/sh', '-c', 'printf still-ran'],
          timeoutMs: 30_000,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir,
      logPrefix: 'gate',
      sandbox: identitySandbox,
    })
    const warning = result.findings.find((finding) => finding.id === 'no-log')
    assert.equal(result.passed, true)
    assert.equal(result.commands[0].exitCode, 0)
    assert.equal(result.commands[0].log, null)
    assert.equal(warning?.severity, 'warn')
  })

  it('reads changed text while skipping deleted, binary and symlink files for rules', async () => {
    const worktree = gateFixture()
    mkdirSync(join(worktree, 'src'))
    writeFileSync(join(worktree, 'src', 'text.ts'), '// BLOCKED\n')
    writeFileSync(join(worktree, 'src', 'binary.ts'), Buffer.from([0, 66, 76, 79, 67, 75, 69, 68]))
    writeFileSync(join(worktree, 'src', 'target.ts'), '// BLOCKED through link\n')
    symlinkSync('target.ts', join(worktree, 'src', 'linked.ts'))
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        include: ['src/**/*.ts'],
        rules: [{ id: 'blocked', severity: 'error', pattern: 'BLOCKED', message: 'blocked' }],
      }),
      changedFiles: ['src/text.ts', 'src/binary.ts', 'src/deleted.ts', 'src/linked.ts'],
      allowedFiles: ['src/**'],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
    })
    assert.deepEqual(result.findings.map((finding) => finding.file), ['src/text.ts'])
  })

  it('kills a timed-out command process group with no child left behind', async () => {
    const worktree = gateFixture()
    const marker = join(worktree, 'timeout-pids.txt')
    const running = runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{ id: 'timeout', argv: gateTreeCommand(marker), timeoutMs: 3_000 }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: identitySandbox,
    })
    const result = await running
    assert.equal(result.commands[0].timedOut, true)
    assert.equal(result.commands[0].exitCode, null)
    assert.equal(result.findings.some((finding) => finding.id === 'timeout' && /超时/.test(finding.message)), true)
    if (existsSync(marker)) {
      const pids = readFileSync(marker, 'utf8')
        .trim()
        .split('\n')
        .map(Number)
        .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
      if (pids.length === 2) await waitForProcessesGone(pids)
    }
  })

  it('distinguishes an exited command whose background process reaches the timeout', async () => {
    const worktree = gateFixture()
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'background-timeout',
          argv: ['/bin/sh', '-c', 'sleep 60 >/dev/null 2>&1 & exit 7'],
          timeoutMs: 3_000,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: identitySandbox,
    })
    const finding = result.findings.find((item) => item.id === 'background-timeout')
    assert.equal(result.commands[0].timedOut, true)
    assert.equal(result.commands[0].exitCode, null)
    assert.match(finding?.message ?? '', /本身已退出（退出码 7）/)
    assert.match(finding?.message ?? '', /启动的进程到超时仍未退出/)
  })

  it('cleans up children five seconds after the command exits without calling it a timeout', async () => {
    const worktree = gateFixture()
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'background-cleanup',
          argv: ['/bin/sh', '-c', 'sleep 60 >/dev/null 2>&1 & exit 7'],
          timeoutMs: 30_000,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: identitySandbox,
    })
    const warning = result.findings.find((item) => (
      item.id === 'background-cleanup' && item.severity === 'warn'
    ))
    const failure = result.findings.find((item) => (
      item.id === 'background-cleanup' && item.severity === 'error'
    ))
    assert.equal(result.commands[0].timedOut, false)
    assert.equal(result.commands[0].exitCode, 7)
    assert.equal(warning?.message, '命令退出后还有子进程没有结束，已清理')
    assert.match(failure?.message ?? '', /退出码 7/)
  })

  it('starts the child cleanup grace at exit even while a child holds stdout open', async () => {
    const worktree = gateFixture()
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'background-open-stdout',
          argv: ['/bin/sh', '-c', 'sleep 60 & exit 0'],
          timeoutMs: 30_000,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: identitySandbox,
    })
    const warning = result.findings.find((item) => (
      item.id === 'background-open-stdout' && item.severity === 'warn'
    ))
    assert.equal(result.commands[0].timedOut, false)
    assert.equal(result.commands[0].exitCode, 0)
    assert.equal(warning?.message, '命令退出后还有子进程没有结束，已清理')
  })

  it('reports a process group that still appears alive after SIGKILL as not cleaned', async (t) => {
    const psAvailable = await canStartPs()
    const worktree = gateFixture()
    const marker = join(worktree, 'surviving-group-pids.txt')
    const running = runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'background-survives',
          argv: ['/bin/sh', '-c', 'sleep 60 >/dev/null 2>&1 & child=$!; printf "%s\\n%s\\n" "$$" "$child" > "$1"; exit 7', 'gate-survivor', marker],
          timeoutMs: 30_000,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: identitySandbox,
    })
    const pids = await waitForPidMarker(marker)
    const groupId = pids[0]!
    const originalKill = process.kill
    process.kill = ((pid: number, signal?: NodeJS.Signals | number): true => {
      if (pid === -groupId && signal === 0) return originalKill(pid, signal)
      if (pid === -groupId && (signal === 'SIGTERM' || signal === 'SIGKILL')) return true
      return signal === undefined ? originalKill(pid) : originalKill(pid, signal)
    }) as typeof process.kill
    // Only this simulated unkillable group needs virtual deadlines; other cleanup tests use wall time.
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
    const advancing = setInterval(() => t.mock.timers.tick(200), 1)
    let result: Awaited<ReturnType<typeof runGate>>
    try {
      result = await running
    } finally {
      clearInterval(advancing)
      t.mock.timers.reset()
      process.kill = originalKill
      try {
        originalKill(-groupId, 'SIGKILL')
      } catch {
        // The group may have exited between the final probe and test cleanup.
      }
      await waitForProcessesGone(pids)
    }
    const warnings = result.findings.filter((item) => item.id === 'background-survives' && item.severity === 'warn')
    const failure = result.findings.find((item) => item.id === 'background-survives' && /杀不掉/u.test(item.message))
    assert.equal(result.commands[0].timedOut, false)
    assert.equal(result.commands[0].exitCode, 7)
    assert.equal(warnings.some((item) => item.message === '命令退出后还有子进程没有结束，已清理'), false)
    assert.equal(failure?.severity, 'error')
    assert.match(failure?.message ?? '', new RegExp(`子进程组 ${groupId} 杀不掉`, 'u'))
    if (psAvailable) assert.match(failure?.message ?? '', new RegExp(`\\b${pids[1]}\\b`, 'u'))
    else assert.match(failure?.message ?? '', /还剩这些进程：没能列出/u)
  })

  it('turns a command that cannot start into a Chinese finding', async () => {
    const worktree = gateFixture()
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'missing',
          argv: ['/nonexistent/trident-command-that-does-not-exist'],
          timeoutMs: 30_000,
          sandbox: false,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: identitySandbox,
    })
    assert.equal(result.passed, false)
    assert.equal(result.commands[0].exitCode, null)
    assert.match(result.findings[0].message, /无法启动命令 missing/)
  })

  it('never falls back to the inner command when the sandbox program is missing', async () => {
    const worktree = gateFixture()
    const marker = join(worktree, 'inner-command-ran.txt')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'missing-sandbox',
          argv: [
            process.execPath,
            '-e',
            "require('node:fs').writeFileSync(process.argv[1], 'ran')",
            marker,
          ],
          timeoutMs: 30_000,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: (argv) => ['/nonexistent/trident-missing-sandbox-program', ...argv],
    })
    const finding = result.findings.find((item) => item.id === 'missing-sandbox')
    assert.equal(result.passed, false)
    assert.equal(result.commands[0].exitCode, null)
    assert.match(finding?.message ?? '', /需要在 codex 的沙箱里运行/)
    assert.match(finding?.message ?? '', /sandbox: false/)
    assert.equal(existsSync(marker), false)
  })

  it('does not run the inner command when the sandbox wrapper throws', async () => {
    const worktree = gateFixture()
    const marker = join(worktree, 'throwing-sandbox-inner-ran.txt')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{
          id: 'throwing-sandbox',
          argv: [
            process.execPath,
            '-e',
            "require('node:fs').writeFileSync(process.argv[1], 'ran')",
            marker,
          ],
          timeoutMs: 30_000,
        }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: () => { throw new Error('sandbox wrapper failed') },
    })
    const finding = result.findings.find((item) => item.id === 'throwing-sandbox')
    assert.equal(result.passed, false)
    assert.equal(finding?.severity, 'error')
    assert.equal(existsSync(marker), false)
  })

  it('kills the active process group and throws cancelled on signal abort', async () => {
    const worktree = gateFixture()
    const marker = join(worktree, 'abort-pids.txt')
    const controller = new AbortController()
    const running = runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [{ id: 'abort', argv: gateTreeCommand(marker), timeoutMs: 120_000 }],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
      sandbox: identitySandbox,
      signal: controller.signal,
    })
    const rejected = assert.rejects(
      running,
      (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
    )
    const pids = await waitForPidMarker(marker)
    controller.abort()
    await rejected
    await waitForProcessesGone(pids)
  })

  it('skips subsequent commands with warn findings after a command exits non-zero', async () => {
    const worktree = gateFixture()
    const secondMarker = join(worktree, 'second-ran.txt')
    const thirdMarker = join(worktree, 'third-ran.txt')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [
          {
            id: 'build',
            argv: [process.execPath, '-e', 'process.exit(1)'],
            timeoutMs: 30_000,
            sandbox: false,
          },
          { id: 'test', argv: writeMarkerCommand(secondMarker), timeoutMs: 30_000, sandbox: false },
          { id: 'lint', argv: writeMarkerCommand(thirdMarker), timeoutMs: 30_000, sandbox: false },
        ],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
    })

    assert.equal(result.passed, false)
    assert.deepEqual(result.commands.map((command) => command.id), ['build'])
    assert.equal(existsSync(secondMarker), false)
    assert.equal(existsSync(thirdMarker), false)
    assert.deepEqual(
      result.findings.filter((finding) => finding.severity === 'warn'),
      [
        {
          source: 'command',
          severity: 'warn',
          id: 'test',
          file: null,
          line: null,
          message: '命令 build 失败，跳过了 test',
        },
        {
          source: 'command',
          severity: 'warn',
          id: 'lint',
          file: null,
          line: null,
          message: '命令 build 失败，跳过了 lint',
        },
      ],
    )
    assert.equal(
      result.findings.some((finding) => finding.id === 'build' && finding.severity === 'error'),
      true,
    )
  })

  it('skips subsequent commands when a command times out', async () => {
    const worktree = gateFixture()
    const secondMarker = join(worktree, 'after-timeout-ran.txt')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [
          {
            id: 'slow',
            argv: [process.execPath, '-e', 'setTimeout(() => {}, 60_000)'],
            timeoutMs: 500,
            sandbox: false,
          },
          {
            id: 'after-slow',
            argv: writeMarkerCommand(secondMarker),
            timeoutMs: 30_000,
            sandbox: false,
          },
        ],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
    })

    assert.equal(result.passed, false)
    assert.deepEqual(result.commands.map((command) => command.id), ['slow'])
    assert.equal(result.commands[0].timedOut, true)
    assert.equal(existsSync(secondMarker), false)
    assert.deepEqual(
      result.findings.find((finding) => finding.id === 'after-slow'),
      {
        source: 'command',
        severity: 'warn',
        id: 'after-slow',
        file: null,
        line: null,
        message: '命令 slow 失败，跳过了 after-slow',
      },
    )
  })

  it('continues running later commands when an earlier command only emits a warn finding', async () => {
    const worktree = gateFixture()
    const logDir = join(worktree, 'not-a-directory')
    writeFileSync(logDir, 'blocks mkdir')
    const secondMarker = join(worktree, 'after-warn-ran.txt')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [
          {
            id: 'warn-only',
            argv: [process.execPath, '-e', 'process.exit(0)'],
            timeoutMs: 30_000,
            sandbox: false,
          },
          {
            id: 'second',
            argv: writeMarkerCommand(secondMarker),
            timeoutMs: 30_000,
            sandbox: false,
          },
        ],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir,
      logPrefix: 'gate',
    })

    assert.equal(result.passed, true)
    assert.deepEqual(result.commands.map((command) => command.id), ['warn-only', 'second'])
    assert.equal(existsSync(secondMarker), true)
    assert.equal(
      result.findings.some((finding) => finding.id === 'warn-only' && finding.severity === 'warn'),
      true,
    )
  })

  it('still runs all commands when static checks produce errors', async () => {
    const worktree = gateFixture()
    const firstMarker = join(worktree, 'static-first.txt')
    const secondMarker = join(worktree, 'static-second.txt')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [
          { id: 'first', argv: writeMarkerCommand(firstMarker), timeoutMs: 30_000, sandbox: false },
          { id: 'second', argv: writeMarkerCommand(secondMarker), timeoutMs: 30_000, sandbox: false },
        ],
      }),
      changedFiles: ['outside.ts'],
      allowedFiles: ['allowed.ts'],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
    })

    assert.equal(result.passed, false)
    assert.deepEqual(result.commands.map((command) => command.id), ['first', 'second'])
    assert.equal(existsSync(firstMarker), true)
    assert.equal(existsSync(secondMarker), true)
    assert.equal(
      result.findings.some((finding) => finding.source === 'scope' && finding.severity === 'error' && finding.file === 'outside.ts'),
      true,
    )
  })

  it('runs all commands and passes when every command succeeds', async () => {
    const worktree = gateFixture()
    const firstMarker = join(worktree, 'ok-first.txt')
    const secondMarker = join(worktree, 'ok-second.txt')
    const result = await runGate({
      worktree,
      spec: emptyGateSpec({
        commands: [
          { id: 'first', argv: writeMarkerCommand(firstMarker), timeoutMs: 30_000, sandbox: false },
          { id: 'second', argv: writeMarkerCommand(secondMarker), timeoutMs: 30_000, sandbox: false },
        ],
      }),
      changedFiles: [],
      allowedFiles: [],
      logDir: join(worktree, 'logs'),
      logPrefix: 'gate',
    })

    assert.equal(result.passed, true)
    assert.deepEqual(result.commands.map((command) => command.id), ['first', 'second'])
    assert.deepEqual(result.findings, [])
    assert.equal(existsSync(firstMarker), true)
    assert.equal(existsSync(secondMarker), true)
  })
})

describe('codexSandboxArgv', () => {
  it('selects the gate profile and passes only allowlisted variables to the inner command', () => {
    const keys = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM']
    const argv = codexSandboxArgv(['npm', 'test'])
    assert.deepEqual(argv.slice(0, 7), ['codex', 'sandbox', '-P', 'trident_gate', '--', '/usr/bin/env', '-i'])
    assert.deepEqual(argv.slice(7, -2).sort(), keys.filter((key) => process.env[key] !== undefined)
      .map((key) => `${key}=${process.env[key]}`).sort())
    assert.deepEqual(argv.slice(-2), ['npm', 'test'])
  })
})

describe('worktree manager', () => {
  it('preflight rejects a subdirectory, a visible .trident directory and dirty protected files', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const subdirectory = join(root, 'nested')
    mkdirSync(subdirectory)
    await assert.rejects(
      manager.preflight(subdirectory, []),
      (error: unknown) => error instanceof TridentError
        && error.code === 'bad_request'
        && /根目录/.test(error.message),
    )

    const visible = gitFixture({ ignored: false })
    await assert.rejects(
      manager.preflight(visible, []),
      (error: unknown) => error instanceof TridentError
        && error.code === 'bad_request'
        && /.trident/.test(error.message),
    )

    writeFileSync(join(root, 'contract.txt'), 'dirty contract\n')
    await assert.rejects(
      manager.preflight(root, ['contract.*']),
      (error: unknown) => error instanceof TridentError
        && error.code === 'bad_request'
        && error.message.includes('contract.txt'),
    )
    await manager.dispose()
  })

  it('preflight returns HEAD for a clean repository', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    assert.deepEqual(await manager.preflight(root, ['contract.*']), {
      baseRef: git(root, ['rev-parse', 'HEAD']).trim(),
    })
    await manager.dispose()
  })

  it('creates the expected branch and exposes setup environment variables', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const info = await manager.create({
      project: root,
      name: 'task-env',
      baseRef,
      setup: [['/bin/sh', '-c',
        `printf '{"root":"%s","worktree":"%s","task":"%s","extra":"%s"}' "$TRIDENT_PROJECT_ROOT" "$TRIDENT_WORKTREE" "$TRIDENT_TASK_ID" "$EXTRA" > setup-env.json`,
      ]],
      env: { EXTRA: 'visible' },
    })
    assert.equal(info.path, join(root, '.trident', 'worktrees', 'task-env'))
    assert.equal(info.branch, 'trident/task-env')
    assert.equal(git(info.path, ['branch', '--show-current']).trim(), info.branch)
    assert.deepEqual(JSON.parse(readFileSync(join(info.path, 'setup-env.json'), 'utf8')), {
      root,
      worktree: info.path,
      task: 'task-env',
      extra: 'visible',
    })
    await manager.remove(info)
    await manager.dispose()
  })

  it('rolls back setup failures and reports the command output tail', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    await assert.rejects(
      manager.create({
        project: root,
        name: 'task-failure',
        baseRef,
        setup: [['/bin/sh', '-c', "printf 'setup broke\\n' >&2; exit 7"]],
      }),
      (error: unknown) => error instanceof TridentError
        && error.code === 'adapter_failed'
        && error.message.includes('setup broke'),
    )
    assert.equal(existsSync(join(root, '.trident', 'worktrees', 'task-failure')), false)
    assert.equal(git(root, ['branch', '--list', 'trident/task-failure']).trim(), '')
    await manager.dispose()
  })

  it('kills and rolls back a setup command that times out', async () => {
    const manager = createWorktreeManager({ logger: testLogger(), setupTimeoutMs: 500 })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    await assert.rejects(
      manager.create({
        project: root,
        name: 'task-timeout',
        baseRef,
        setup: [[process.execPath, '-e', "process.stdout.write('waiting\\n'); setInterval(() => {}, 1000)"]],
      }),
      (error: unknown) => error instanceof TridentError
        && error.code === 'timeout'
        && error.message.includes(process.execPath),
    )
    assert.equal(existsSync(join(root, '.trident', 'worktrees', 'task-timeout')), false)
    assert.equal(git(root, ['branch', '--list', 'trident/task-timeout']).trim(), '')
    await manager.dispose()
  })

  it('cleans a same-name residual before recreating it', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const first = await manager.create({ project: root, name: 'same-name', baseRef, setup: [] })
    writeFileSync(join(first.path, 'residual.txt'), 'old\n')
    const second = await manager.create({ project: root, name: 'same-name', baseRef, setup: [] })
    assert.equal(second.path, first.path)
    assert.equal(existsSync(join(second.path, 'residual.txt')), false)
    assert.equal(git(second.path, ['branch', '--show-current']).trim(), 'trident/same-name')
    await manager.remove(second)
    await manager.dispose()
  })

  it('includes modifications, additions, deletions and both sides of a rename in changes and diff', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const info = await manager.create({ project: root, name: 'changes', baseRef, setup: [] })
    writeFileSync(join(info.path, 'modify.txt'), 'after\n')
    writeFileSync(join(info.path, 'new.txt'), 'new file body\n')
    unlinkSync(join(info.path, 'delete.txt'))
    renameSync(join(info.path, 'rename-old.txt'), join(info.path, 'rename-new.txt'))

    assert.deepEqual(await manager.changedFiles(info), [
      'delete.txt',
      'modify.txt',
      'new.txt',
      'rename-new.txt',
      'rename-old.txt',
    ])
    const patch = await manager.diff(info)
    assert.match(patch, /new file body/)
    assert.match(patch, /rename-old\.txt/)
    assert.match(patch, /rename-new\.txt/)
    assert.match(await manager.diffStat(info), /new\.txt/)
    await manager.remove(info)
    await manager.dispose()
  })

  it('applies a checked patch without committing and leaves a conflicting tree byte-identical', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const info = await manager.create({ project: root, name: 'patch-source', baseRef, setup: [] })
    writeFileSync(join(info.path, 'modify.txt'), 'patched\n')
    const patch = await manager.diff(info)
    await manager.remove(info)

    const headBefore = await manager.head(root)
    await manager.applyPatch(root, patch)
    assert.equal(readFileSync(join(root, 'modify.txt'), 'utf8'), 'patched\n')
    assert.equal(await manager.head(root), headBefore)

    const conflictRoot = gitFixture()
    const conflictBase = git(conflictRoot, ['rev-parse', 'HEAD']).trim()
    const conflictInfo = await manager.create({ project: conflictRoot, name: 'conflict-source', baseRef: conflictBase, setup: [] })
    writeFileSync(join(conflictInfo.path, 'contract.txt'), 'patch version\n')
    const conflictingPatch = await manager.diff(conflictInfo)
    await manager.remove(conflictInfo)
    writeFileSync(join(conflictRoot, 'contract.txt'), 'main version\n')
    const before = readFileSync(join(conflictRoot, 'contract.txt'))
    await assert.rejects(
      manager.applyPatch(conflictRoot, conflictingPatch),
      (error: unknown) => error instanceof TridentError && error.code === 'conflict',
    )
    assert.deepEqual(readFileSync(join(conflictRoot, 'contract.txt')), before)
    await manager.dispose()
  })

  it('finishes a started project apply during disposal while ordinary applies are cancelled', { timeout: FAKE_SETUP_TEST_TIMEOUT_MS }, async () => {
    const source = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const info = await source.create({ project: root, name: 'shutdown-patch-source', baseRef, setup: [] })
    writeFileSync(join(info.path, 'modify.txt'), 'patched\n')
    writeFileSync(join(info.path, 'contract.txt'), 'updated contract\n')
    const patch = await source.diff(info)
    await source.remove(info)
    await source.dispose()

    const checkStarted = deferredTest()
    const checkRelease = deferredTest()
    const applyStarted = deferredTest()
    const applyRelease = deferredTest()
    const ordinaryRelease = deferredTest()
    const realExecFile = childProcess.execFile
    // A built-in read blocks a real child without polling or launching an on-disk wrapper.
    const blockedGit = (
      args: Parameters<typeof execFile>, started: ReturnType<typeof deferredTest<void>>, release: ReturnType<typeof deferredTest<void>>,
    ) => {
      const forwarded = [...args] as Parameters<typeof execFile>
      forwarded[0] = '/bin/sh'
      forwarded[1] = ['-c', 'read barrier; exec "$@"', 'trident-git-test', args[0], ...args[1] as string[]]
      const child = realExecFile(...forwarded)
      child.once('spawn', () => started.resolve())
      child.stdin?.on('error', () => {})
      void release.promise.then(() => { child.stdin?.end('\n') })
      return child
    }
    childProcess.execFile = ((...args: Parameters<typeof execFile>) => {
      const argv = args[1] as string[]
      if (!args[0].endsWith('/git') || argv[2] !== 'apply') return realExecFile(...args)
      const checking = argv[3] === '--check'
      const started = checking ? checkStarted : applyStarted
      const release = checking ? checkRelease : applyRelease
      return blockedGit(args, started, release)
    }) as typeof execFile
    syncBuiltinESMExports()
    try {
      const project = createWorktreeManager({ logger: testLogger() })
      const applying = project.applyToProject(root, patch)
      await waitForTestEvent(checkStarted.promise)
      project.beginDispose()
      let disposed = false
      const disposing = project.dispose().then(() => { disposed = true })
      checkRelease.resolve()
      await waitForTestEvent(applyStarted.promise)
      assert.equal(disposed, false)
      assert.equal(readFileSync(join(root, 'modify.txt'), 'utf8'), 'before\n')
      assert.equal(readFileSync(join(root, 'contract.txt'), 'utf8'), 'contract\n')
      applyRelease.resolve()
      await applying
      await disposing
      assert.equal(readFileSync(join(root, 'modify.txt'), 'utf8'), 'patched\n')
      assert.equal(readFileSync(join(root, 'contract.txt'), 'utf8'), 'updated contract\n')

      const refused = gitFixture()
      await assert.rejects(
        project.applyToProject(refused, patch),
        (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
      )
      assert.equal(readFileSync(join(refused, 'modify.txt'), 'utf8'), 'before\n')
      assert.equal(readFileSync(join(refused, 'contract.txt'), 'utf8'), 'contract\n')

      // The ordinary child must really be running when disposal aborts its signal.
      childProcess.execFile = realExecFile
      syncBuiltinESMExports()
      const ordinaryCheck = deferredTest()
      childProcess.execFile = ((...args: Parameters<typeof execFile>) => {
        const argv = args[1] as string[]
        if (args[0].endsWith('/git') && argv[2] === 'apply' && argv[3] === '--check') {
          return blockedGit(args, ordinaryCheck, ordinaryRelease)
        }
        return realExecFile(...args)
      }) as typeof execFile
      syncBuiltinESMExports()
      const ordinary = createWorktreeManager({ logger: testLogger() })
      const ordinaryRoot = gitFixture()
      const ordinaryApply = ordinary.applyPatch(ordinaryRoot, patch)
      await waitForTestEvent(ordinaryCheck.promise)
      ordinary.beginDispose()
      ordinaryRelease.resolve()
      await assert.rejects(
        ordinaryApply,
        (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
      )
      await ordinary.dispose()
      assert.equal(readFileSync(join(ordinaryRoot, 'modify.txt'), 'utf8'), 'before\n')
      assert.equal(readFileSync(join(ordinaryRoot, 'contract.txt'), 'utf8'), 'contract\n')
    } finally {
      checkRelease.resolve()
      applyRelease.resolve()
      ordinaryRelease.resolve()
      childProcess.execFile = realExecFile
      syncBuiltinESMExports()
    }
  })

  it('removes idempotently and reconcile keeps named and outside directories', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const removable = await manager.create({ project: root, name: 'remove-twice', baseRef, setup: [] })
    await manager.remove(removable)
    await manager.remove(removable)

    const kept = await manager.create({ project: root, name: 'keep-me', baseRef, setup: [] })
    const dropped = await manager.create({ project: root, name: 'tsk_0123456789ab', baseRef, setup: [] })
    const decoy = join(root, '.trident', 'outside-decoy')
    mkdirSync(decoy, { recursive: true })
    writeFileSync(join(decoy, 'untouched.txt'), 'bait\n')
    await manager.reconcile(root, ['keep-me'])
    assert.equal(existsSync(kept.path), true)
    assert.equal(existsSync(dropped.path), false)
    assert.equal(readFileSync(join(decoy, 'untouched.txt'), 'utf8'), 'bait\n')
    await manager.remove(kept)
    await manager.dispose()
  })

  it('reconcile skips unsafe entries, removes real residuals and never follows an outside link', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const dropped = await manager.create({ project: root, name: 'tsk_fedcba987654', baseRef, setup: [] })
    const worktreeRoot = join(root, '.trident', 'worktrees')
    const invalid = join(worktreeRoot, 'bad name')
    mkdirSync(invalid)
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'trident-outside-decoy-')))
    writeFileSync(join(outside, 'untouched.txt'), 'outside\n')
    const escape = join(worktreeRoot, 'escape')
    symlinkSync(outside, escape)

    await manager.reconcile(root, [])
    assert.equal(existsSync(dropped.path), false)
    assert.equal(git(root, ['branch', '--list', dropped.branch]).trim(), '')
    assert.equal(existsSync(invalid), true)
    assert.equal(existsSync(escape), true)
    assert.equal(readFileSync(join(outside, 'untouched.txt'), 'utf8'), 'outside\n')

    await assert.rejects(
      manager.remove({ project: root, name: 'escape', path: escape, branch: 'trident/escape', baseRef }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.equal(existsSync(escape), true)
    assert.equal(readFileSync(join(outside, 'untouched.txt'), 'utf8'), 'outside\n')
    await manager.dispose()
  })

  it('reconcile removes only worktrees the hub made and leaves everyone else\'s directories alone', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const worktreeRoot = join(root, '.trident', 'worktrees')
    const orphanTask = await manager.create({ project: root, name: 'tsk_0123456789ab', baseRef, setup: [] })
    const orphanVerify = await manager.create({ project: root, name: 'tsk_fedcba987654-verify', baseRef, setup: [] })
    const owned = await manager.create({ project: root, name: 'tsk_aaaaaaaaaaaa', baseRef, setup: [] })
    // Somebody else's scratch space: nothing the hub made, so no task owning it proves nothing.
    const investigation = join(worktreeRoot, 'investigation')
    mkdirSync(investigation, { recursive: true })
    writeFileSync(join(investigation, 'notes.md'), 'half-finished work\n')
    writeFileSync(join(worktreeRoot, 'notes.txt'), 'a loose file\n')
    // (No upper-case variant: the default macOS file system ignores case, so it would be the orphan's own directory.)
    const lookalikes = ['tsk_zzzzzzzzzzzz', 'tsk_0123456789ab-other', 'tsk_0123456789', 'tsk_0123456789ab.bak', 'tsk_0123456789abc']
    for (const name of lookalikes) {
      mkdirSync(join(worktreeRoot, name))
      writeFileSync(join(worktreeRoot, name, 'keep.txt'), `${name}\n`)
    }

    await manager.reconcile(root, ['tsk_aaaaaaaaaaaa'])

    assert.equal(existsSync(orphanTask.path), false)
    assert.equal(existsSync(orphanVerify.path), false)
    assert.equal(git(root, ['branch', '--list', orphanTask.branch]).trim(), '')
    assert.equal(existsSync(owned.path), true)
    assert.equal(readFileSync(join(investigation, 'notes.md'), 'utf8'), 'half-finished work\n')
    assert.equal(readFileSync(join(worktreeRoot, 'notes.txt'), 'utf8'), 'a loose file\n')
    for (const name of lookalikes) {
      assert.equal(readFileSync(join(worktreeRoot, name, 'keep.txt'), 'utf8'), `${name}\n`, name)
    }
    await manager.remove(owned)
    await manager.dispose()
  })

  it('rejects dot-only names and base refs that are not full commit hashes', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    await assert.rejects(
      manager.runDir(root, '..'),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await assert.rejects(
      manager.create({ project: root, name: '..', baseRef, setup: [] }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    await assert.rejects(
      manager.create({ project: root, name: 'bad-base', baseRef: 'HEAD', setup: [] }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )

    const outputDir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-ref-output-')))
    const injected = join(outputDir, 'should-not-exist')
    await assert.rejects(
      manager.diff({
        project: root,
        name: 'bad-diff-base',
        path: root,
        branch: 'trident/bad-diff-base',
        baseRef: `--output=${injected}`,
      }),
      (error: unknown) => error instanceof TridentError && error.code === 'bad_request',
    )
    assert.equal(existsSync(injected), false)
    await manager.dispose()
  })

  it('removes a locked worktree, its record and its branch', async () => {
    const manager = createWorktreeManager({ logger: testLogger() })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const info = await manager.create({ project: root, name: 'locked', baseRef, setup: [] })
    git(root, ['worktree', 'lock', info.path])
    await manager.remove(info)
    assert.equal(existsSync(info.path), false)
    assert.equal(git(root, ['branch', '--list', info.branch]).trim(), '')
    assert.equal(git(root, ['worktree', 'list', '--porcelain']).includes(info.path), false)
    await manager.dispose()
  })

  it('dispose cancels a running setup group and waits for rollback', { timeout: FAKE_SETUP_TEST_TIMEOUT_MS }, async () => {
    const manager = createWorktreeManager({ logger: testLogger(), setupTimeoutMs: FAKE_SETUP_COMMAND_TIMEOUT_MS })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const markerDir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-setup-marker-')))
    const marker = join(markerDir, 'started.json')
    const creating = manager.create({
      project: root,
      name: 'dispose-running',
      baseRef,
      setup: [setupTreeCommand(marker)],
    })
    const rejected = assert.rejects(
      creating,
      (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
    )
    await waitForPath(marker)
    const pids = JSON.parse(readFileSync(marker, 'utf8')) as number[]
    manager.beginDispose()
    await manager.dispose()
    await rejected
    await waitForProcessesGone(pids)
    assert.equal(existsSync(join(root, '.trident', 'worktrees', 'dispose-running')), false)
    assert.equal(git(root, ['branch', '--list', 'trident/dispose-running']).trim(), '')
  })

  it('caller abort kills the setup group, rolls back and leaves the manager usable', { timeout: FAKE_SETUP_TEST_TIMEOUT_MS }, async () => {
    const manager = createWorktreeManager({ logger: testLogger(), setupTimeoutMs: FAKE_SETUP_COMMAND_TIMEOUT_MS })
    const root = gitFixture()
    const baseRef = git(root, ['rev-parse', 'HEAD']).trim()
    const markerDir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-abort-marker-')))
    const marker = join(markerDir, 'started.json')
    const controller = new AbortController()
    const creating = manager.create({
      project: root,
      name: 'abort-running',
      baseRef,
      setup: [setupTreeCommand(marker)],
      signal: controller.signal,
    })
    const rejected = assert.rejects(
      creating,
      (error: unknown) => error instanceof TridentError && error.code === 'cancelled',
    )
    await waitForPath(marker)
    const pids = JSON.parse(readFileSync(marker, 'utf8')) as number[]
    controller.abort()
    await rejected
    await waitForProcessesGone(pids)
    assert.equal(existsSync(join(root, '.trident', 'worktrees', 'abort-running')), false)
    assert.equal(git(root, ['branch', '--list', 'trident/abort-running']).trim(), '')

    const recovered = await manager.create({ project: root, name: 'after-abort', baseRef, setup: [] })
    assert.equal(existsSync(recovered.path), true)
    await manager.remove(recovered)
    await manager.dispose()
  })
})

describe('unsafe gate process quarantine', () => {
  it('does not repair or remove a task whose gate reports surviving writers', async () => {
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), [], async () => taskGate({ passed: false,
      findings: [{ source: 'command', severity: 'error', id: 'test', file: null, line: null, message: '进程组 123 在 SIGKILL 之后仍未退出' }] }), undefined, undefined, undefined, async () => false)
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
      fixture.supervisor.start()
      const task = await assignSupervisorTask(fixture)
      const result = await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })
      assert.equal(result.task.attention?.reason, 'interrupted')
      assert.match(result.task.attention?.message ?? '', /已隔离/u)
      assert.equal(fixture.fakeHub.prompts.length, 1)
      await assert.rejects(fixture.supervisor.decide(task.id, { action: 'cancel' }, 'claude'), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
      assert.equal(fixture.worktrees.removed.length, 0)
    } finally { await closeSupervisorFixture(fixture) }
  })

  it('keeps a verification worktree and snapshot durably owned when its gate cannot drain', async () => {
    let calls = 0
    const fixture = createSupervisorFixture(supervisorOrg({ review: false }), [], async () => {
      calls += 1
      return calls === 1 ? taskGate({ passed: true }) : taskGate({ passed: false, findings: [
        { source: 'command', severity: 'error', id: 'test', file: null, line: null, message: '进程组 123 在 SIGKILL 之后仍未退出' },
      ] })
    })
    try {
      fixture.fakeHub.scripts.push({ kind: 'reply', reply: workerReportReply() })
      fixture.supervisor.start()
      const task = await assignSupervisorTask(fixture)
      await fixture.supervisor.wait(task.id, { timeoutMs: 5_000 })
      await assert.rejects(fixture.supervisor.decide(task.id, { action: 'accept' }, 'claude'), (error: unknown) => error instanceof TridentError && error.code === 'conflict')
      const journal = fixture.store.journals()[0]!
      assert.equal(journal.phase, 'conflict')
      assert.equal(journal.quarantine?.worktree.name, `${task.id}-verify`)
      assert.equal(fixture.worktrees.removed.length, 0)
      assert.equal(fixture.worktrees.appliedToProject.length, 0)
      assert.equal(fixture.store.get(task.id)?.status, 'awaiting_acceptance')
      const reconciledBefore = fixture.worktrees.reconciled.length
      await fixture.supervisor.dispose()
      fixture.supervisor = createTaskSupervisor({ hub: fixture.fakeHub.hub, tasks: fixture.store, worktrees: fixture.worktrees.manager,
        bus: fixture.bus, logger: testLogger(), gate: async () => taskGate({ passed: true }) })
      fixture.supervisor.start()
      const deadline = Date.now() + 5_000
      while (fixture.worktrees.reconciled.length <= reconciledBefore) {
        if (Date.now() > deadline) throw new Error('quarantine reconciliation timed out')
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      assert.ok(fixture.worktrees.reconciled.at(-1)?.keep.includes(`${task.id}-verify`))
      assert.equal(fixture.store.journals()[0]?.phase, 'conflict')
    } finally { await closeSupervisorFixture(fixture) }
  })
})

describe('absolute git path resolution', () => {
  const withLookup = async (
    name: string,
    check: (fixture: {
      root: string
      createManager: () => WorktreeManager
      calls: { command: string; args: string[] }[]
    }) => Promise<void>,
  ): Promise<void> => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trident-git-lookup-')))
    const previousPath = process.env.PATH
    const managers: WorktreeManager[] = []
    const calls: { command: string; args: string[] }[] = []
    const guards = (['spawn', 'spawnSync', 'exec', 'execSync', 'execFileSync'] as const).map((method) =>
      mock.method(childProcess, method, () => { throw new Error(`Unexpected ${method} during Git lookup`) }),
    )
    // Only the final Git invocation is permitted; lookup cannot hide extra execFile probes here.
    const execution = mock.method(childProcess, 'execFile', (...values: unknown[]) => {
      calls.push({ command: values[0] as string, args: values[1] as string[] })
      const callback = values.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
      queueMicrotask(() => callback(null, 'a'.repeat(40) + '\n', ''))
      return new ChildProcess()
    })
    syncBuiltinESMExports()
    process.env.PATH = root
    try {
      // Separate module instances keep these tests independent of the hub's lifetime cache.
      const module = await import(new URL(`./worktree.js?git-lookup=${name}`, import.meta.url).href) as typeof import('./worktree.js')
      const createManager = (): WorktreeManager => {
        const manager = module.createWorktreeManager({ logger: testLogger() })
        managers.push(manager)
        return manager
      }
      await check({ root, createManager, calls })
      for (const guard of guards) assert.equal(guard.mock.callCount(), 0)
      assert.equal(execution.mock.callCount(), calls.length)
    } finally {
      await Promise.all(managers.map((manager) => manager.dispose()))
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      execution.mock.restore()
      for (const guard of guards) guard.mock.restore()
      syncBuiltinESMExports()
    }
  }

  it('resolves past missing and unusable PATH entries without spawning lookup processes', async () => {
    await withLookup('long-path', async ({ root, createManager, calls }) => {
      const nonExecutable = join(root, 'non-executable')
      const directory = join(root, 'directory')
      const bin = join(root, 'bin')
      mkdirSync(nonExecutable)
      mkdirSync(directory)
      mkdirSync(join(directory, 'git'))
      mkdirSync(bin)
      writeFileSync(join(nonExecutable, 'git'), '', { mode: 0o644 })
      const target = join(root, 'target')
      writeFileSync(target, '', { mode: 0o755 })
      symlinkSync(target, join(bin, 'git'))
      process.env.PATH = [
        ...Array.from({ length: 24 }, (_, index) => join(root, `missing-${index}`)),
        nonExecutable, directory, relative(process.cwd(), bin),
      ].join(delimiter)
      assert.equal(await createManager().head(root), 'a'.repeat(40))
      assert.deepEqual(calls, [{ command: join(bin, 'git'), args: ['-C', root, 'rev-parse', 'HEAD'] }])
    })
  })

  it('reports missing git with the existing internal error code before executing a process', async () => {
    await withLookup('missing', async ({ root, createManager, calls }) => {
      writeFileSync(join(root, 'git'), '', { mode: 0o644 })
      const manager = createManager()
      await assert.rejects(manager.head(root), (error: unknown) =>
        error instanceof TridentError && error.code === 'internal' && /无法执行 git/u.test(error.message),
      )
      assert.equal(calls.length, 0)
      // A failed lookup must not pin a missing result for the rest of the hub's lifetime.
      chmodSync(join(root, 'git'), 0o755)
      assert.equal(await manager.head(root), 'a'.repeat(40))
      assert.equal(calls[0]?.command, join(root, 'git'))
    })
  })

  it('caches the successful absolute git path across managers and PATH changes', async () => {
    await withLookup('cached', async ({ root, createManager, calls }) => {
      const command = join(root, 'git')
      writeFileSync(command, '', { mode: 0o755 })
      assert.equal(await createManager().head(root), 'a'.repeat(40))
      unlinkSync(command)
      process.env.PATH = join(root, 'no-longer-searchable')
      assert.equal(await createManager().head(root), 'a'.repeat(40))
      assert.deepEqual(calls.map((call) => call.command), [command, command])
    })
  })
})

describe('absolute process inspection paths', () => {
  it('uses fixed lsof and ps paths regardless of PATH ordering', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trident-inspection-paths-')))
    const previousPath = process.env.PATH
    const commands: unknown[] = []
    const inspection = mock.method(childProcess, 'execFile', (...values: unknown[]) => {
      const command = values[0]
      commands.push(command)
      const callback = values.at(-1) as (error: Error | null, stdout: string, stderr: string) => void
      const output = command === '/usr/sbin/lsof'
        ? `p${process.pid}\0fcwd\0n${process.cwd()}\0`
        : `PID COMMAND\n${process.pid} node\n`
      queueMicrotask(() => callback(null, output, ''))
      return new ChildProcess()
    })
    syncBuiltinESMExports()
    process.env.PATH = join(root, 'missing')
    try {
      const proof = await proveQuiescence({ worktree: root }, new AbortController().signal)
      assert.equal(proof.proven, true, proof.detail)
      assert.deepEqual(commands, ['/usr/sbin/lsof', '/bin/ps'])
    } finally {
      if (previousPath === undefined) delete process.env.PATH
      else process.env.PATH = previousPath
      inspection.mock.restore()
      syncBuiltinESMExports()
    }
  })
})
