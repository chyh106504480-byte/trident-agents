/** Process-local fixtures and cleanup hooks shared by the core test shards. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { ChildProcess, execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { proveQuiescence } from './quiescence.js'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, afterEach, mock } from 'node:test'
import { TridentError } from '@trident/protocol'
import type {
  AdapterEventPayload,
  AgentDescriptor,
  CreateSessionOptions,
  GateResult,
  GateSpec,
  OrgSchedule,
  OrgSpec,
  ProjectTaskSettings,
  QuotaHold,
  SessionRecord,
  StoredEvent,
  TaskRecord,
  TaskStatus,
  TaskStep,
  TridentEvent,
  SessionAccess,
} from '@trident/protocol'
import { defaultDescriptors } from './agents.js'
import { createEventBus } from './event-bus.js'
import type { GateRunOptions } from './gate.js'
import { createLogger } from './logger.js'
import { parseOrg } from './org.js'
import { createHub } from './registry.js'
import type { Hub } from './registry.js'
import { createSessionStore } from './session-store.js'
import type { SessionStore } from './session-store.js'
import { createTaskStore } from './task-store.js'
import type { TaskStore } from './task-store.js'
import { createTaskSupervisor } from './task-supervisor.js'
import type { TaskSupervisor, TaskSupervisorOptions } from './task-supervisor.js'
import { createWorktreeManager } from './worktree.js'
import type { WorktreeInfo, WorktreeManager, WorktreeSnapshot } from './worktree.js'
import { createAntigravityAdapter } from './antigravity-adapter.js'

/** Shared across test shards to preserve the original fixture behaviour. */
export const tempDirs: string[] = []

// Track real allocations, including process-scoped sandbox directories created by core.
// This delegates unchanged to Node and never sweeps another test process's directories.
const originalMkdtempSync = fs.mkdtempSync

const directoryTracker = mock.method(fs, 'mkdtempSync', (...args: Parameters<typeof mkdtempSync>) => {
  const dir = Reflect.apply(originalMkdtempSync, fs, args) as ReturnType<typeof mkdtempSync>
  tempDirs.push(String(dir))
  return dir
})

syncBuiltinESMExports()

const testCleanups = new Set<() => Promise<void>>()

/** Shared across test shards to preserve the original fixture behaviour. */
export const trackCleanup = (cleanup: () => Promise<void>): (() => Promise<void>) => {
  const run = async (): Promise<void> => {
    if (!testCleanups.delete(run)) return
    await cleanup()
  }
  testCleanups.add(run)
  return run
}

afterEach(async () => {
  const failures: unknown[] = []
  for (const cleanup of [...testCleanups].reverse()) {
    try { await cleanup() } catch (error) { failures.push(error) }
  }
  if (failures.length) throw new TridentError('internal', 'Test resource cleanup failed', failures)
})

/** Hang bound for fake agents, whose start execs scripted wrappers that can each queue ~30 s in the OS exec check under two npm test runs. */
export const FAKE_AGENT_WAIT_MS = 120_000

/** Shared across test shards to preserve the original fixture behaviour. */
export const FAKE_HUB_WAIT_MS = 30_000

/** Shared across test shards to preserve the original fixture behaviour. */
export const FAKE_PROCESS_START_WAIT_MS = 60_000

/** Shared across test shards to preserve the original fixture behaviour. */
export const FAKE_PROCESS_CLEANUP_WAIT_MS = 60_000

/** Shared across test shards to preserve the original fixture behaviour. */
export const FAKE_SETUP_COMMAND_TIMEOUT_MS = 120_000

/** Shared across test shards to preserve the original fixture behaviour. */
export const FAKE_SETUP_TEST_TIMEOUT_MS = 120_000

/** Shared across test shards to preserve the original fixture behaviour. */
export const LONG_ACCEPTANCE_TEST_TIMEOUT_MS = 120_000

/** Shared across test shards to preserve the original fixture behaviour. */
export function freshStore(): SessionStore {
  const dir = mkdtempSync(join(tmpdir(), 'trident-test-'))
  return createSessionStore({ dataDir: dir })
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const createTestHub = (
  descriptors: AgentDescriptor[],
  options: { healthRefreshMs?: number; stallWarnMs?: number; codexHome?: string } = {},
) => {
  const store = freshStore()
  const bus = createEventBus()
  const logger = createLogger('test', () => {})
  const hub = createHub({ repoRoot: '/tmp', store, bus, logger, descriptors, ...options })
  return { bus, hub, logger, store }
}

after(() => {
  try {
    for (const dir of tempDirs.reverse()) rmSync(dir, { recursive: true, force: true })
  } finally {
    directoryTracker.mock.restore()
    syncBuiltinESMExports()
  }
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const seedSession = (store: SessionStore, id = 'ses_test000001') =>
  store.createSession({
    id,
    agentId: 'codex',
    externalId: 'codex_ext_1',
    cwd: '/tmp',
    title: 'test',
    status: 'idle',
    model: null,
    lastStopReason: null,
    error: null,
    tags: [],
  })

/** Shared across test shards to preserve the original fixture behaviour. */
export const makeTask = (patch: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'tsk_test000001',
  title: '测试任务',
  brief: '完成测试任务',
  project: '/project',
  files: ['packages/core/src/task-state.ts'],
  tier: 'core',
  model: null,
  assignee: 'codex',
  reviewer: 'claude',
  finalReviewer: null,
  reviewStage: null,
  createdBy: 'claude',
  status: 'queued',
  attention: null,
  limits: { maxRepairs: 2, maxReviewRounds: 2, turnTimeoutMs: 1000, stallMs: 100 },
  cycle: 1,
  attempt: 0,
  repairs: 0,
  reviewRound: 0,
  baseRef: null,
  branch: null,
  worktree: null,
  workerSessionId: null,
  usage: { tokens: 0, turns: 0 },
  createdAt: 10,
  updatedAt: 10,
  endedAt: null,
  ...patch,
})

/** Mirrors the read-time defaults the task store applies to legacy records. */
export const normalizedTask = (task: TaskRecord): TaskRecord => ({
  mode: 'solo',
  parentTaskId: null,
  snapshotRef: null,
  ending: null,
  acceptIntents: [],
  integrationConflicts: [],
  finalReviewer: null,
  reviewStage: null,
  ...task,
  limits: { maxSubtasks: 8, maxTreeTurns: 64, maxTaskTurns: 6, maxQuotaWaitMs: 21600000, ...task.limits },
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const taskPromptSettings = (): ProjectTaskSettings => (
  (JSON.parse(orgText) as { project: ProjectTaskSettings }).project
)

/** Shared across test shards to preserve the original fixture behaviour. */
export const taskGate = (patch: Partial<GateResult> = {}): GateResult => ({
  passed: false,
  changedFiles: ['packages/core/src/task-prompts.ts'],
  findings: [],
  commands: [],
  startedAt: 100,
  endedAt: 200,
  ...patch,
})

/** Shared across test shards to preserve the original fixture behaviour. */
export type MutableJson = { [key: string]: any }

/** Shared across test shards to preserve the original fixture behaviour. */
export const orgFile = join(dirname(fileURLToPath(import.meta.url)), '../../..', 'trident.org.json')

// Frozen snapshot: repository membership, models and limits must not alter test semantics.
const orgText = JSON.stringify({
  'version': 1,
  'members': [
    {
      'agentId': 'claude',
      'role': 'ceo',
      'title': 'CEO',
      'reach': 'external',
      'active': true
    },
    {
      'agentId': 'codex',
      'role': 'director',
      'title': '代码总监',
      'reach': 'hub',
      'active': true,
      'reviewedBy': 'codex',
      'models': {
        'simple': 'gpt-6.1-sol',
        'core': 'gpt-6.1-sol'
      },
      'efforts': {
        'simple': 'medium',
        'core': 'high',
        'review': 'high'
      },
      'budget': {
        'tasksPerDay': 30
      },
      'concurrency': 10
    },
    {
      'agentId': 'dsh',
      'role': 'engineer',
      'title': '代码工程师',
      'reach': 'hub',
      'active': true,
      'reviewedBy': 'glm',
      'finalReviewedBy': 'codex',
      'models': {
        'simple': '["deepseek-official","deepseek-v4-flash"]',
        'core': '["deepseek-official","deepseek-v4-flash"]'
      },
      'budget': {
        'tasksPerDay': 20
      },
      'schedule': {
        'avoid': [
          {
            'days': [
              'mon',
              'tue',
              'wed',
              'thu',
              'fri'
            ],
            'from': '01:00',
            'to': '04:00'
          },
          {
            'days': [
              'mon',
              'tue',
              'wed',
              'thu',
              'fri'
            ],
            'from': '06:00',
            'to': '10:00'
          }
        ]
      }
    },
    {
      'agentId': 'glm',
      'role': 'engineer',
      'title': '代码工程师',
      'reach': 'hub',
      'active': true,
      'reviewedBy': 'dsh',
      'finalReviewedBy': 'codex',
      'models': {
        'simple': 'haiku',
        'core': 'sonnet'
      },
      'budget': {
        'tasksPerDay': 20
      }
    },
    {
      'agentId': 'gemini',
      'role': 'engineer',
      'title': '代码工程师',
      'reach': 'hub',
      'active': true,
      'reviewedBy': 'dsh',
      'finalReviewedBy': 'codex',
      'budget': {
        'tasksPerDay': 20
      }
    }
  ],
  'project': {
    'defaultAssignee': 'codex',
    'review': true,
    'limits': {
      'maxRepairs': 2,
      'maxReviewRounds': 2,
      'turnTimeoutMs': 3000000,
      'stallMs': 420000
    },
    'setup': [
      [
        'node',
        'scripts/worktree-setup.mjs'
      ]
    ],
    'preamble': [
      '你在 **Trident** 项目里干活：一个本地的多 agent 控制平面，把 DeepSeek Harness (dsh)、Claude Code、Codex 接到同一个总线、同一个 Web UI 上，并按组织结构分工。',
      '',
      '开工前必读（它们是契约，不是参考）：',
      '  - `AGENTS.md` —— 硬性规矩',
      '  - `docs/architecture.md` —— 包划分、类型、事件词汇表、REST 路由，逐字为准',
      '  - `docs/core-api.md` —— `@trident/core` 每个模块的导出契约',
      '  - `packages/protocol/src/*.ts` —— 已经写好的类型，直接 import，不要重新定义',
      '',
      '铁律：',
      '1. 只改任务「可以改的文件」里列出的文件。列表以外的改动会被闸门直接打回。受保护文件（package.json、tsconfig、契约文档、protocol 包等）只有在这个列表里逐字写出路径时才能改。',
      '2. 不加任何第三方依赖。每个包的 package.json 里已经声明好了能用的依赖，其余一律用 Node 内置模块。',
      '3. 构建和测试由闸门在你之外执行，真实的错误会被喂回给你。在 hub 任务里**不要自己跑完整的 `npm run build` 和 `npm test`**：AGENTS.md 里「交回前先跑 build 和 test」这条，在任务里由闸门代劳，以本说明为准。几个任务同时跑全量构建和测试会把机器拖慢，让彼此的测试超时。确实需要自查时，只跑和你的改动相关的单个测试：core 先 `npm run build --workspace @trident/core`，再 `node --test --test-name-pattern "<测试名>" packages/core/dist/core.test.js`；web 用 AGENTS.md 里那条 web 单测命令。不要 npm install、不要起服务、不要跑 smoke。',
      '4. TypeScript + ESM + Node >= 22，`module: NodeNext`：相对 import 必须带 `.js` 后缀（写 `./foo.js`，即使源文件是 `foo.ts`）。',
      '5. 库代码里不要 `console.*`，用注入的 logger；只有 `src/bin.ts` 和 `scripts/` 下允许。',
      '6. 导出的符号都要有一行 TSDoc。注释写「为什么」，不写「做了什么」。',
      '7. 抛错一律用 `@trident/protocol` 的 `TridentError`，带稳定的 `code`。',
      '8. 任何可能挂住的异步操作都要接 `AbortSignal`。',
      '9. 风格随周围代码：2 空格缩进、单引号、不写分号。代码注释用英文，界面文字用中文。'
    ],
    'checklist': [
      {
        'id': 'A01',
        'text': '只创建/修改了任务「可以改的文件」里列出的文件'
      },
      {
        'id': 'A02',
        'text': '没有引入新的第三方依赖'
      },
      {
        'id': 'A03',
        'text': '受保护文件只改了任务逐字点名的那些，其余一个没动'
      },
      {
        'id': 'A04',
        'text': '所有相对 import 都带 .js 后缀（web 包除外）'
      },
      {
        'id': 'A05',
        'text': '类型直接从 @trident/protocol import，没有重复定义'
      },
      {
        'id': 'A06',
        'text': '错误路径有处理，抛的是 TridentError 且 code 正确'
      },
      {
        'id': 'A07',
        'text': '可能挂住的异步操作接了 AbortSignal 或有超时'
      },
      {
        'id': 'A08',
        'text': '没有留下 \u0054ODO / 未实现分支 / 调试输出'
      },
      {
        'id': 'A09',
        'text': '命名与风格和周围代码一致（2 空格、单引号、不写分号）'
      },
      {
        'id': 'A10',
        'text': '逐条满足任务验收标准'
      }
    ],
    'gate': {
      'protectedFiles': [
        'package.json',
        'package-lock.json',
        'packages/*/package.json',
        'tsconfig.base.json',
        'packages/*/tsconfig*.json',
        'AGENTS.md',
        'docs/architecture.md',
        'docs/core-api.md',
        'codexctl.py',
        'codex/**',
        'trident.org.json',
        'packages/protocol/src/**',
        'scripts/verify.mjs',
        'scripts/verify-web.mjs',
        'scripts/worktree-setup.mjs'
      ],
      'include': [
        'packages/**/*.ts',
        'packages/**/*.tsx'
      ],
      'rules': [
        {
          'id': 'G01',
          'severity': 'error',
          'pattern': '\\bconsole\\.(log|debug|info)\\s*\\(',
          'message': '库代码里不要留调试输出（bin.ts 和 web 包除外）',
          'exclude': [
            '**/bin.ts',
            'packages/web/**'
          ]
        },
        {
          'id': 'G02',
          'severity': 'error',
          'pattern': 'from\\s+\'\\.\\.?/[^\']*(?<!\\.js)(?<!\\.json)(?<!\\.css)\'',
          'message': 'NodeNext：相对 import 必须带 .js 后缀',
          'exclude': [
            'packages/web/**'
          ]
        },
        {
          'id': 'G03',
          'severity': 'error',
          'pattern': '@ts-(ignore|nocheck)',
          'message': '不要用 \u0040ts-ignore 掩盖类型错误'
        },
        {
          'id': 'G04',
          'severity': 'warn',
          'pattern': '\\b\u0054ODO\\b|\\b\u0046IXME\\b',
          'message': '别留 \u0054ODO，任务里没要求的就别开头'
        }
      ],
      'commands': [
        {
          'id': 'build',
          'argv': [
            'env',
            'TRIDENT_SKIP_CORE_TESTS=1',
            'npm',
            'run',
            'build'
          ],
          'timeoutMs': 900000,
          'errorPattern': '^(?<file>[^\\s(][^(]*)\\((?<line>\\d+),\\d+\\):\\s+error\\s+(?<code>TS\\d+):\\s+(?<msg>.*)$'
        },
        {
          'id': 'test',
          'argv': [
            'npm',
            'test'
          ],
          'timeoutMs': 600000
        }
      ]
    }
  }
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const knownAgents = defaultDescriptors('/tmp', { TRIDENT_GLM: '1', TRIDENT_GEMINI_API: '1' }).map(({ id }) => id)

/** Shared across test shards to preserve the original fixture behaviour. */
export const mutableOrg = (): MutableJson => JSON.parse(orgText) as MutableJson

// Default tests deliberately omit the optional values from the frozen chart.
/** Shared across test shards to preserve the original fixture behaviour. */
export const orgWithoutOptionalLimits = (): MutableJson => {
  const org = mutableOrg()
  for (const member of org.members) delete member.concurrency
  delete org.project.limits.maxSubtasks
  delete org.project.limits.maxTreeTurns
  delete org.project.limits.maxTaskTurns
  delete org.project.limits.maxQuotaWaitMs
  return org
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const deepSeekSchedule: OrgSchedule = {
  avoid: [
    { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '01:00', to: '04:00' },
    { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '06:00', to: '10:00' },
  ],
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const validOrg = (): OrgSpec => {
  const result = parseOrg(orgText, knownAgents)
  assert.deepEqual(result.problems, [])
  assert.ok(result.org)
  return result.org
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const makeStep = (patch: Partial<Omit<TaskStep, 'seq'>> = {}): Omit<TaskStep, 'seq'> => ({
  kind: 'implement',
  cycle: 1,
  attempt: 1,
  purpose: 'first',
  agentId: 'codex',
  model: null,
  sessionId: null,
  status: 'running',
  summary: '开始实现',
  startedAt: 10,
  endedAt: null,
  ...patch,
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const freshTaskStore = (): { dir: string; store: TaskStore } => {
  const dir = mkdtempSync(join(tmpdir(), 'trident-task-test-'))
  return { dir, store: createTaskStore({ dataDir: dir }) }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const workerReportReply = (summary = '实现完成'): string => [
  '```json',
  JSON.stringify({ summary, filesChanged: ['src/task.ts'], checklist: [], openIssues: [] }),
  '```',
].join('\n')

/** Shared across test shards to preserve the original fixture behaviour. */
export const reviewReply = (verdict: 'approve' | 'request_changes', summary: string): string => [
  '```json',
  JSON.stringify({ verdict, summary, issues: verdict === 'approve' ? [] : [{ severity: 'major', file: 'src/task.ts', line: 1, message: '请修改' }] }),
  '```',
].join('\n')

/** Shared across test shards to preserve the original fixture behaviour. */
export const supervisorOrg = (patch: Partial<ProjectTaskSettings> = {}): OrgSpec => ({
  version: 1,
  members: [
    { agentId: 'claude', role: 'ceo', title: 'CEO', reach: 'external', active: true },
    {
      agentId: 'codex',
      role: 'director',
      title: '代码总监',
      reach: 'hub',
      active: true,
      reviewedBy: 'codex',
      models: { simple: 'codex-simple', core: 'codex-core' },
    },
    {
      agentId: 'dsh',
      role: 'engineer',
      title: '代码工程师',
      reach: 'hub',
      active: true,
      reviewedBy: 'codex',
      models: { simple: 'dsh-simple', core: 'dsh-core' },
    },
  ],
  project: {
    defaultAssignee: 'codex',
    review: true,
    limits: { maxRepairs: 1, maxReviewRounds: 2, turnTimeoutMs: 30_000, stallMs: 1_000 },
    setup: [],
    preamble: ['只改任务点名的文件。'],
    checklist: [],
    gate: { protectedFiles: [], include: ['**/*.ts'], rules: [], commands: [] },
    ...patch,
  },
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const supervisorProject = (org = supervisorOrg()): string => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'trident-supervisor-project-')))
  writeFileSync(join(project, 'trident.org.json'), JSON.stringify(org))
  return project
}

/** Shared across test shards to preserve the original fixture behaviour. */
export type FakeTurn =
  | { kind: 'reply'; reply: string; stopReason?: string; error?: string }
  | { kind: 'prestart_error'; message: string }
  | { kind: 'timeout' }
  | { kind: 'stall' }
  | { kind: 'deferred'; holdCancel?: boolean }

type PendingFakeTurn = {
  sessionId: string
  promptId: string
  holdCancel: boolean
  resolve: (value: { promptId: string; reply: string; stopReason: string; error?: string }) => void
  reject: (error: unknown) => void
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const fakeTaskDescriptors: AgentDescriptor[] = [
  { id: 'claude', kind: 'claude', label: 'Claude', blurb: '', transport: 'acp', command: 'claude', args: [], enabled: true },
  { id: 'codex', kind: 'codex', label: 'Codex', blurb: '', transport: 'codex-exec', command: 'codex', args: [], enabled: true },
  { id: 'dsh', kind: 'dsh', label: 'DeepSeek', blurb: '', transport: 'acp', command: 'dsh', args: [], enabled: true },
]

/** Shared across test shards to preserve the original fixture behaviour. */
export const fakeTaskHub = (bus: ReturnType<typeof createEventBus>, repoRoot = '/tmp') => {
  const sessions = new Map<string, SessionRecord>()
  const createCalls: Array<{ agentId: string; opts: CreateSessionOptions }> = []
  const prompts: Array<{ sessionId: string; text: string }> = []
  const closed: string[] = []
  const cancelledSessions: string[] = []
  const scripts: FakeTurn[] = []
  const pending: PendingFakeTurn[] = []
  const usageByAgent = new Map<string, number>()
  const usageCalls: Array<{ agentId: string | undefined; since: number }> = []
  let sessionSequence = 0
  let promptSequence = 0
  let eventSequence = 0
  const eventHistory: StoredEvent[] = []
  let createFailure: Error | null = null
  let promptHook: ((sessionId: string, text: string) => void) | null = null

  const emit = (event: TridentEvent): void => {
    const stored = { ...event, seq: ++eventSequence, ts: Date.now() } as StoredEvent
    eventHistory.push(stored)
    bus.publish(stored)
  }

  const finishPending = (reply = workerReportReply(), stopReason = 'end_turn', error?: string, quota?: Extract<TridentEvent, { kind: 'error' }>['quota']): void => {
    const turn = pending.shift()
    assert.ok(turn, 'expected a pending fake turn')
    const record = sessions.get(turn.sessionId)
    if (record) sessions.set(record.id, { ...record, status: 'idle', lastStopReason: stopReason })
    emit({ kind: 'usage', sessionId: turn.sessionId, used: 7, max: null })
    if (error) emit({ kind: 'error', sessionId: turn.sessionId, message: error, ...(quota ? { quota } : {}) })
    emit({ kind: 'turn.end', sessionId: turn.sessionId, promptId: turn.promptId, stopReason })
    turn.resolve({ promptId: turn.promptId, reply, stopReason, ...(error ? { error } : {}) })
  }

  const releaseCancelled = (): void => {
    const turn = pending.shift()
    assert.ok(turn, 'expected a pending fake turn')
    const record = sessions.get(turn.sessionId)
    if (record) sessions.set(record.id, { ...record, status: 'idle', lastStopReason: 'cancelled' })
    emit({ kind: 'turn.end', sessionId: turn.sessionId, promptId: turn.promptId, stopReason: 'cancelled' })
  }

  const hub = {
    repoRoot,
    descriptors: [...fakeTaskDescriptors],
    async createSession(agentId: string, options: CreateSessionOptions): Promise<SessionRecord> {
      if (createFailure !== null) {
        const failure = createFailure
        createFailure = null
        throw failure
      }
      createCalls.push({ agentId, opts: structuredClone(options) })
      sessionSequence += 1
      const timestamp = Date.now()
      const record: SessionRecord = {
        id: `ses_fake_${sessionSequence}`,
        agentId,
        externalId: `ext_fake_${sessionSequence}`,
        cwd: options.cwd,
        title: options.title ?? 'fake',
        status: 'idle',
        model: options.model ?? null,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastStopReason: null,
        error: null,
        tags: options.tags ?? [],
        access: options.access,
        hubTools: options.hubTools,
        leadTaskId: options.leadTaskId,
      }
      sessions.set(record.id, record)
      return record
    },
    async promptAndWait(sessionId: string, text: string, options?: { timeoutMs?: number; signal?: AbortSignal }) {
      prompts.push({ sessionId, text })
      const script = scripts.shift() ?? { kind: 'reply', reply: workerReportReply() }
      if (script.kind === 'prestart_error') throw new TridentError('adapter_failed', script.message)
      const record = sessions.get(sessionId)
      if (!record) throw new TridentError('session_not_found', `missing ${sessionId}`)
      promptSequence += 1
      const promptId = `prm_fake_${promptSequence}`
      sessions.set(sessionId, { ...record, status: 'running' })
      emit({ kind: 'turn.start', sessionId, promptId })
      promptHook?.(sessionId, text)
      if (script.kind === 'timeout') {
        return Promise.reject(new TridentError('timeout', 'fake timeout'))
      }
      if (script.kind === 'stall') {
        emit({ kind: 'turn.stall', sessionId, promptId, idleMs: 5_000, hint: null })
        return new Promise<{ promptId: string; reply: string; stopReason: string; error?: string }>((resolve, reject) => {
          const fail = (): void => reject(new TridentError('cancelled', 'fake stall cancelled'))
          if (options?.signal?.aborted) fail()
          else options?.signal?.addEventListener('abort', fail, { once: true })
        })
      }
      if (script.kind === 'deferred') {
        return new Promise<{ promptId: string; reply: string; stopReason: string; error?: string }>((resolve, reject) => {
          pending.push({ sessionId, promptId, holdCancel: script.holdCancel === true, resolve, reject })
          const fail = (): void => reject(new TridentError('cancelled', 'fake turn cancelled'))
          if (options?.signal?.aborted) fail()
          else options?.signal?.addEventListener('abort', fail, { once: true })
        })
      }
      emit({ kind: 'usage', sessionId, used: 7, max: null })
      emit({ kind: 'turn.end', sessionId, promptId, stopReason: script.stopReason ?? 'end_turn' })
      sessions.set(sessionId, {
        ...record,
        status: script.stopReason === 'error' ? 'error' : 'idle',
        error: script.error ?? null,
        lastStopReason: script.stopReason ?? 'end_turn',
      })
      return {
        promptId,
        reply: script.reply,
        stopReason: script.stopReason ?? 'end_turn',
        ...(script.error === undefined ? {} : { error: script.error }),
      }
    },
    async cancel(sessionId: string): Promise<void> {
      cancelledSessions.push(sessionId)
      const turn = pending.find((candidate) => candidate.sessionId === sessionId)
      if (turn && !turn.holdCancel) {
        const index = pending.indexOf(turn)
        pending.splice(index, 1)
        const record = sessions.get(sessionId)
        if (record) sessions.set(sessionId, { ...record, status: 'idle', lastStopReason: 'cancelled' })
        emit({ kind: 'turn.end', sessionId, promptId: turn.promptId, stopReason: 'cancelled' })
        turn.reject(new TridentError('cancelled', 'fake cancel'))
      } else if (!turn) {
        const promptId = `prm_fake_${promptSequence}`
        emit({ kind: 'turn.end', sessionId, promptId, stopReason: 'cancelled' })
      }
    },
    async closeSession(sessionId: string): Promise<void> {
      closed.push(sessionId)
      const record = sessions.get(sessionId)
      if (record) sessions.set(sessionId, { ...record, status: 'closed' })
    },
    session(sessionId: string): SessionRecord {
      const record = sessions.get(sessionId)
      if (!record) throw new TridentError('session_not_found', `missing ${sessionId}`)
      return record
    },
    usage(options: { agentId?: string; since: number }) {
      usageCalls.push({ agentId: options.agentId, since: options.since })
      const agentId = options.agentId
      const used = agentId === undefined ? 0 : usageByAgent.get(agentId) ?? 0
      return {
        since: options.since,
        total: { used, turns: 0 },
        byAgent: agentId === undefined || used === 0
          ? []
          : [{ agentId, used, turns: 0, sessions: 0 }],
      }
    },
    events(sessionId: string, since = 0): StoredEvent[] { return eventHistory.filter((event) => 'sessionId' in event && event.sessionId === sessionId && event.seq > since) },
  } as unknown as Hub

  return {
    hub,
    sessions,
    createCalls,
    prompts,
    closed,
    cancelledSessions,
    scripts,
    pending,
    usageCalls,
    finishPending,
    releaseCancelled,
    onPrompt(hook: (sessionId: string, text: string) => void) { promptHook = hook },
    failNextCreate(error: Error) { createFailure = error },
    setUsage(agentId: string, used: number) { usageByAgent.set(agentId, used) },
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const fakeWorktrees = (project: string) => {
  const managerProject = project
  const baseRef = 'a'.repeat(40)
  const created: Array<{ opts: Parameters<WorktreeManager['create']>[0]; info: WorktreeInfo }> = []
  const removed: WorktreeInfo[] = []
  const reconciled: Array<{ project: string; keep: readonly string[]; refs: readonly string[] }> = []
  const applied: Array<{ dir: string; patch: string }> = []
  const appliedToProject: Array<{ project: string; patch: string }> = []
  let currentHead = baseRef
  let dirty: string[] = []
  let changed = ['src/task.ts']
  let patch = 'diff --git a/src/task.ts b/src/task.ts\n+implemented\n'
  let preflightFailure: Error | null = null
  let createFailure: Error | null = null
  let diffFailure: Error | null = null
  let removeFailure: Error | null = null
  let applyHook: ((dir: string) => void | Promise<void>) | null = null
  let removeHook: ((info: WorktreeInfo) => void | Promise<void>) | null = null
  let operationHook: ((operation: 'diff' | 'dirtyFiles' | 'head') => void | Promise<void>) | null = null
  let disposing = false

  const ensureOpen = (): void => {
    if (disposing) throw new TridentError('cancelled', 'worktree manager disposing')
  }

  const runOperationHook = async (operation: 'diff' | 'dirtyFiles' | 'head'): Promise<void> => {
    await operationHook?.(operation)
    ensureOpen()
  }

  let mainContent = 'baseline'
  const contents = new Map<string, string>()
  const snapshotContents = new Map<string, string>()
  const contentAt = (dir: string): string => contents.get(dir) ?? ''
  const setContentAt = (dir: string, value: string): void => { contents.set(dir, value) }
  const heads = new Map<string, string>()
  let snapshotSequence = 0
  const snapshots: WorktreeSnapshot[] = []
  const removedSnapshots: WorktreeSnapshot[] = []
  const locks = new Map<string, Promise<void>>()
  const fingerprint = async (target: string): Promise<string> => {
    ensureOpen()
    await runOperationHook('head')
    await runOperationHook('dirtyFiles')
    return JSON.stringify([target === project ? currentHead : heads.get(target) ?? 'b'.repeat(40), 'index', target === project ? mainContent : contents.get(target) ?? 'baseline'])
  }

  const manager = {
    async verifySnapshot() {},
    async withTargetLock<T>(target: string, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      const previous = locks.get(target) ?? Promise.resolve()
      let release!: () => void
      const hold = new Promise<void>((resolve) => { release = resolve })
      locks.set(target, previous.then(() => hold))
      await previous
      try {
        if (signal?.aborted) throw new TridentError('cancelled', 'fake lock aborted')
        return await operation()
      } finally { release() }
    },
    fingerprint,
    async snapshot(options: Parameters<WorktreeManager['snapshot']>[0]) {
      const before = await fingerprint(options.target)
      const commit = (++snapshotSequence === 1 ? 'b'.repeat(40) : snapshotSequence.toString(16).padStart(40, '0'))
      snapshotContents.set(commit, options.target === project ? mainContent : contents.get(options.target) ?? 'baseline')
      const snapshot = { project, ref: `refs/trident/snapshots/${options.name}-${snapshotSequence}`, commit, fingerprint: before }
      snapshots.push(snapshot)
      return snapshot
    },
    async createFromSnapshot(options: Parameters<WorktreeManager['createFromSnapshot']>[0]) {
      const info = await manager.create({ ...options, project, baseRef: options.snapshot.commit })
      contents.set(info.path, snapshotContents.get(options.snapshot.commit) ?? '')
      if (options.patch !== undefined) await manager.applyPatch(info.path, options.patch)
      return info
    },
    async removeSnapshot(snapshot: WorktreeSnapshot) { removedSnapshots.push(snapshot) },
    async preflight() {
      ensureOpen()
      if (preflightFailure !== null) throw preflightFailure
      return { baseRef }
    },
    async head() {
      ensureOpen()
      await runOperationHook('head')
      return currentHead
    },
    async dirtyFiles() {
      ensureOpen()
      await runOperationHook('dirtyFiles')
      return [...dirty]
    },
    async create(options: Parameters<WorktreeManager['create']>[0]) {
      ensureOpen()
      if (createFailure !== null) {
        const failure = createFailure
        createFailure = null
        throw failure
      }
      const path = join(options.project, '.trident', 'worktrees', options.name)
      mkdirSync(path, { recursive: true })
      const info = { project: options.project, name: options.name, path, branch: `trident/${options.name}`, baseRef: options.baseRef }
      heads.set(path, options.baseRef)
      contents.set(path, snapshotContents.get(options.baseRef) ?? 'baseline')
      created.push({ opts: options, info })
      return info
    },
    async changedFiles(info: WorktreeInfo) {
      ensureOpen()
      if (info.name.endsWith('-verify') && snapshotContents.has(info.baseRef)) {
        return contents.get(info.path) === snapshotContents.get(info.baseRef) ? [] : [...changed]
      }
      return [...changed]
    },
    async diff() {
      ensureOpen()
      await runOperationHook('diff')
      if (diffFailure !== null) {
        const failure = diffFailure
        diffFailure = null
        throw failure
      }
      return patch
    },
    async diffStat() {
      ensureOpen()
      return ' src/task.ts | 1 +'
    },
    async applyPatch(dir: string, contents: string) {
      ensureOpen()
      applied.push({ dir, patch: contents })
      if (contents.length > 0) {
        const previous = contentAt(dir)
        setContentAt(dir, previous + '|' + contents)
      }
      await applyHook?.(dir)
      ensureOpen()
    },
    async applyToProject(project: string, contents: string) {
      ensureOpen()
      appliedToProject.push({ project, patch: contents })
      if (project === managerProject) mainContent = mainContent + '|' + contents
      else setContentAt(project, contentAt(project) + '|' + contents)
      await applyHook?.(project)
    },
    async remove(info: WorktreeInfo) {
      ensureOpen()
      removed.push(info)
      await removeHook?.(info)
      ensureOpen()
      if (removeFailure !== null) {
        const failure = removeFailure
        removeFailure = null
        throw failure
      }
      rmSync(info.path, { recursive: true, force: true })
    },
    async reconcile(reconcileProject: string, keep: readonly string[], _signal?: AbortSignal, refs: readonly string[] = []) {
      ensureOpen()
      reconciled.push({ project: reconcileProject, keep: [...keep], refs: [...refs] })
    },
    async runDir(runProject: string, taskId: string) {
      ensureOpen()
      const dir = join(runProject, '.trident', 'runs', taskId)
      mkdirSync(dir, { recursive: true })
      return dir
    },
    beginDispose() { disposing = true },
    async dispose() {},
  } as unknown as WorktreeManager

  return {
    manager,
    baseRef,
    created,
    removed,
    reconciled,
    applied,
    appliedToProject,
    snapshots,
    removedSnapshots,
    setContentAt,
    contentAt,
    setHead(value: string) { currentHead = value },
    setDirty(value: string[]) { dirty = value; mainContent = JSON.stringify(value) },
    setChanged(value: string[]) { changed = value },
    setPatch(value: string) { patch = value },
    onOperation(hook: (operation: 'diff' | 'dirtyFiles' | 'head') => void | Promise<void>) { operationHook = hook },
    onApply(hook: (dir: string) => void | Promise<void>) { applyHook = hook },
    onRemove(hook: (info: WorktreeInfo) => void | Promise<void>) { removeHook = hook },
    failPreflight(error: Error) { preflightFailure = error },
    failCreate(error: Error) { createFailure = error },
    failDiff(error: Error) { diffFailure = error },
    failRemove(error: Error) { removeFailure = error },
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const createSupervisorFixture = (
  org = supervisorOrg(),
  gateResults: GateResult[] = [taskGate({ passed: true, changedFiles: ['src/task.ts'] })],
  gateOverride?: (options: GateRunOptions) => Promise<GateResult>,
  now?: () => number,
  projectOverride?: string,
  setTimer?: (fn: () => void, ms: number) => { cancel(): void },
  quiescence?: () => Promise<boolean>,
  codexHome?: string,
  decisionNotices?: TaskSupervisorOptions['decisionNotices'],
) => {
  const project = projectOverride ?? supervisorProject(org)
  const { dir, store } = freshTaskStore()
  const bus = createEventBus()
  const fakeHub = fakeTaskHub(bus, project)
  const worktrees = fakeWorktrees(project)
  const gateCalls: GateRunOptions[] = []
  const supervisor = createTaskSupervisor({
    hub: fakeHub.hub,
    quiescence: quiescence ?? (async () => fakeHub.pending.length === 0 || fakeHub.pending.every((turn) => !fakeHub.cancelledSessions.includes(turn.sessionId))),
    tasks: store,
    worktrees: worktrees.manager,
    bus,
    logger: createLogger('supervisor-test', () => {}),
    ...(now === undefined ? {} : { now }),
    ...(decisionNotices === undefined ? {} : { decisionNotices }),
    ...(codexHome === undefined ? {} : { codexHome }),
    ...(setTimer === undefined ? {} : { setTimer }),
    gate: gateOverride ?? (async (options) => {
      gateCalls.push(options)
      return gateResults.shift() ?? taskGate({ passed: true, changedFiles: [...options.changedFiles] })
    }),
  })
  return { project, dir, store, bus, fakeHub, worktrees, gateCalls, supervisor }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const assignSupervisorTask = (
  fixture: ReturnType<typeof createSupervisorFixture>,
  patch: Partial<Parameters<TaskSupervisor['assign']>[0]> = {},
  caller: string | null = 'claude',
): Promise<TaskRecord> => fixture.supervisor.assign({
  project: fixture.project,
  title: '实现调度器',
  brief: '完成任务并交回报告',
  files: ['src/task.ts'],
  ...patch,
}, caller)

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitForTaskStatus = async (
  fixture: ReturnType<typeof createSupervisorFixture>,
  taskId: string,
  statuses: readonly TaskStatus[],
): Promise<TaskRecord> => {
  const current = fixture.store.get(taskId)
  if (current && statuses.includes(current.status)) return current
  return new Promise<TaskRecord>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe()
      reject(new Error(`timed out waiting for ${taskId}: ${statuses.join(', ')}`))
    }, 30_000)
    const unsubscribe = fixture.bus.subscribe({ kinds: ['task.update'] }, (event) => {
      if (event.kind !== 'task.update' || event.taskId !== taskId || !statuses.includes(event.task.status)) return
      clearTimeout(timeout)
      unsubscribe()
      resolve(event.task)
    })
    const rechecked = fixture.store.get(taskId)
    if (rechecked && statuses.includes(rechecked.status)) {
      clearTimeout(timeout)
      unsubscribe()
      resolve(rechecked)
    }
  })
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitForTaskStep = async (
  fixture: ReturnType<typeof createSupervisorFixture>,
  taskId: string,
  predicate: (step: TaskStep) => boolean,
): Promise<TaskStep> => {
  const current = fixture.store.steps(taskId).find(predicate)
  if (current) return current
  return new Promise<TaskStep>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe()
      reject(new Error(`timed out waiting for a step on ${taskId}`))
    }, 30_000)
    const unsubscribe = fixture.bus.subscribe({ kinds: ['task.step'] }, (event) => {
      if (event.kind !== 'task.step' || event.taskId !== taskId || !predicate(event.step)) return
      clearTimeout(timeout)
      unsubscribe()
      resolve(event.step)
    })
    const rechecked = fixture.store.steps(taskId).find(predicate)
    if (rechecked) {
      clearTimeout(timeout)
      unsubscribe()
      resolve(rechecked)
    }
  })
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitForTestPromise = <T>(promise: Promise<T>, label: string): Promise<T> => (
  new Promise<T>((resolve, reject) => {
    let settled = false
    // What is awaited often runs git or fresh processes, whose execs can queue in the OS exec check under npm test.
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`timed out waiting for ${label}`))
    }, FAKE_PROCESS_START_WAIT_MS)
    void promise.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
)

/** Shared across test shards to preserve the original fixture behaviour. */
export const closeSupervisorFixture = async (fixture: ReturnType<typeof createSupervisorFixture>): Promise<void> => {
  await waitForTestPromise(fixture.supervisor.dispose(), 'supervisor fixture disposal')
  fixture.store.close()
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const shortenNextTimeout = (expectedMs: number, replacementMs: number) => {
  const original = globalThis.setTimeout
  let armed = false
  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const shorten = armed && delay === expectedMs
    if (shorten) armed = false
    return original(callback, shorten ? replacementMs : delay, ...args)
  }) as typeof setTimeout
  return {
    arm() { armed = true },
    restore() { globalThis.setTimeout = original },
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const controlledScheduleTimers = () => {
  const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = []
  let resolveFirst!: () => void
  const firstScheduled = new Promise<void>((resolve) => { resolveFirst = resolve })
  const liveWaiters = new Set<(timer: (typeof timers)[number]) => void>()
  return {
    timers,
    firstScheduled,
    waitForLiveTimer() {
      const current = timers.findLast((candidate) => !candidate.cancelled)
      if (current !== undefined) return Promise.resolve(current)
      return new Promise<(typeof timers)[number]>((resolve) => { liveWaiters.add(resolve) })
    },
    setTimer(fn: () => void, ms: number) {
      const timer = { fn, ms, cancelled: false }
      timers.push(timer)
      resolveFirst()
      for (const resolve of liveWaiters) resolve(timer)
      liveWaiters.clear()
      return { cancel: () => { timer.cancelled = true } }
    },
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const git = (dir: string, args: string[]): string => execFileSync('/usr/bin/git', ['-C', dir, ...args], {
  encoding: 'utf8',
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const gitFixture = (opts: { ignored?: boolean } = {}): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-worktree-test-')))
  git(dir, ['init', '-q'])
  if (opts.ignored !== false) writeFileSync(join(dir, '.gitignore'), '.trident/\n')
  writeFileSync(join(dir, 'contract.txt'), 'contract\n')
  writeFileSync(join(dir, 'modify.txt'), 'before\n')
  writeFileSync(join(dir, 'delete.txt'), 'delete me\n')
  writeFileSync(join(dir, 'rename-old.txt'), 'rename me\n')
  git(dir, ['add', '-A'])
  git(dir, ['-c', 'user.name=Trident Test', '-c', 'user.email=trident@example.invalid', 'commit', '-qm', 'base'])
  return dir
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const testLogger = () => createLogger('worktree-test', () => {})

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitForTestEvent = async (pending: Promise<void>): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new TridentError('timeout', '测试进程未到达同步屏障。')), FAKE_PROCESS_START_WAIT_MS)
    })])
  } finally {
    clearTimeout(timer)
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitForPath = async (target: string): Promise<void> => {
  const deadline = Date.now() + FAKE_PROCESS_START_WAIT_MS
  while (!existsSync(target)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${target}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const processExists = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as { code?: unknown }).code !== 'ESRCH'
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const stopTestChild = async (child: ChildProcess): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(FAKE_PROCESS_CLEANUP_WAIT_MS) })
  child.kill('SIGKILL')
  await exited
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitForProcessesGone = async (pids: number[]): Promise<void> => {
  const deadline = Date.now() + FAKE_PROCESS_CLEANUP_WAIT_MS
  while (pids.some(processExists)) {
    if (Date.now() > deadline) throw new Error(`processes survived: ${pids.filter(processExists).join(', ')}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// PIDs come exclusively from this test's private fixture reports and markers.
/** Shared across test shards to preserve the original fixture behaviour. */
export const killTestProcesses = async (pids: number[]): Promise<void> => {
  const owned = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0 && processExists(pid))
  for (const pid of owned.reverse()) {
    try { process.kill(pid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  await waitForProcessesGone(owned)
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitForPidMarker = async (target: string): Promise<number[]> => {
  const deadline = Date.now() + FAKE_PROCESS_START_WAIT_MS
  while (Date.now() <= deadline) {
    if (existsSync(target)) {
      const pids = readFileSync(target, 'utf8')
        .trim()
        .split('\n')
        .map(Number)
        .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
      if (pids.length === 2) return pids
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`timed out waiting for two pids in ${target}`)
}

// Shell built-ins avoid booting two JS runtimes just to hold a process group open.
/** Shared across test shards to preserve the original fixture behaviour. */
export const setupTreeCommand = (marker: string): string[] => {
  trackCleanup(async () => {
    if (!existsSync(marker)) return
    const text = readFileSync(marker, 'utf8').trim()
    const pids = text.startsWith('[') ? JSON.parse(text) as number[] : text.split('\n').map(Number)
    await killTestProcesses(pids)
  })
  return [
    '/bin/sh', '-c',
    'sleep 60 & child=$!; printf "[%s,%s]" "$$" "$child" > "$1.tmp"; mv "$1.tmp" "$1"; wait',
    'trident-setup-test', marker,
  ]
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const emptyGateSpec = (patch: Partial<GateSpec> = {}): GateSpec => ({
  protectedFiles: [],
  include: ['**/*.ts'],
  rules: [],
  commands: [],
  ...patch,
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const gateFixture = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'trident-gate-test-')))
  return dir
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const gateTreeCommand = (marker: string): string[] => {
  trackCleanup(async () => {
    if (!existsSync(marker)) return
    const text = readFileSync(marker, 'utf8').trim()
    const pids = text.startsWith('[') ? JSON.parse(text) as number[] : text.split('\n').map(Number)
    await killTestProcesses(pids)
  })
  return [
    '/bin/sh',
    '-c',
    'sleep 60 & child=$!; printf "%s\\n%s\\n" "$$" "$child" > "$1"; wait',
    'trident-gate-test',
    marker,
  ]
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const canStartPs = (): Promise<boolean> => new Promise((resolve) => {
  try {
    execFile('/bin/ps', ['-A', '-o', 'pid='], { timeout: 5_000 }, (error) => {
      resolve(error?.code !== 'EPERM' && error?.code !== 'ENOENT')
    })
  } catch {
    resolve(false)
  }
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const deferredTest = <T = void>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const acceptanceFixture = async (
  gateOverride?: (options: GateRunOptions) => Promise<GateResult>,
  setupTimeoutMs?: number,
) => {
  const project = gitFixture()
  writeFileSync(join(project, 'trident.org.json'), JSON.stringify(supervisorOrg({ review: false })))
  writeFileSync(join(project, 'a.txt'), '0\n')
  writeFileSync(join(project, 'b.txt'), '0\n')
  git(project, ['add', '-A'])
  git(project, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'fixture'])
  const { dir, store } = freshTaskStore()
  const bus = createEventBus()
  const fakeHub = fakeTaskHub(bus)
  const manager = createWorktreeManager({ logger: testLogger(), ...(setupTimeoutMs !== undefined && { setupTimeoutMs }) })
  const gateCalls: GateRunOptions[] = []
  const gate = gateOverride ?? (async (options) => {
    gateCalls.push(options)
    return taskGate({ passed: true, changedFiles: [...options.changedFiles] })
  })
  const supervisor = createTaskSupervisor({ hub: fakeHub.hub, tasks: store, worktrees: manager, bus, logger: testLogger(), gate,
    quiescence: async (scope) => !!scope.worktree && existsSync(scope.worktree) })
  const task = async (id: string, file: string, content: string) => {
    const info = await manager.create({ project, name: id, baseRef: await manager.head(project), setup: [] })
    writeFileSync(join(info.path, file), content)
    return store.create(makeTask({ id, project, status: 'awaiting_acceptance', reviewer: null,
      files: [file], createdBy: 'owner', worktree: info.path, branch: info.branch, baseRef: info.baseRef }))
  }
  return { project, dir, store, bus, fakeHub, manager, supervisor, task, gateCalls,
    close: async () => { await supervisor.dispose(); await manager.dispose(); store.close() } }
}

let listingUnavailable: string | null | undefined

const deniedListing = (command: string, args: string[]): Promise<string | null> => new Promise((resolve, reject) => {
  const denied = (code: string | undefined, stderr: string): boolean => code === 'EPERM' || code === 'EACCES' || /Operation not permitted/u.test(stderr)
  try {
    execFile(command, args, { timeout: 20_000, maxBuffer: 64 * 1024 * 1024 }, (error, _stdout, stderr) => {
      const code = (error as NodeJS.ErrnoException | null)?.code
      resolve(denied(code, String(stderr)) ? `${command}: ${code ?? String(stderr).trim()}` : null)
    })
  } catch (error) {
    // Inside the sandbox spawn itself throws EPERM synchronously instead of reporting it to the callback.
    const code = (error as NodeJS.ErrnoException).code
    if (denied(code, '')) resolve(`${command}: ${code}`)
    else reject(error)
  }
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const skipWithoutListing = async (t: { skip(message: string): void }): Promise<boolean> => {
  if (listingUnavailable === undefined) {
    listingUnavailable = await deniedListing('/usr/sbin/lsof', ['-n', '-P', '-F0pfn']) ?? await deniedListing('/bin/ps', ['-ww', '-Ao', 'pid,command'])
  }
  if (listingUnavailable === null) return false
  t.skip(`process listing unavailable here: ${listingUnavailable}`)
  return true
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const quotaRolloutLine = (at: number, windows: Record<string, unknown>): string => JSON.stringify({
  timestamp: new Date(at).toISOString(), type: 'event_msg',
  payload: { type: 'token_count', rate_limits: windows },
}) + '\n'

/** Shared across test shards to preserve the original fixture behaviour. */
export const testQuotaHold = (agentId: string, at: number, patch: Partial<QuotaHold> = {}): QuotaHold => ({
  agentId, model: null, kind: 'wait', until: at + 60 * 60_000, source: 'backoff', reason: '额度',
  taskId: 'tsk_quota_origin', setAt: at, strikes: 1, ...patch,
})

/** Shared across test shards to preserve the original fixture behaviour. */
export const leadUpdate = (
  fixture: { store: TaskStore; bus: ReturnType<typeof createEventBus> },
  taskId: string,
  predicate: (task: TaskRecord) => boolean,
): Promise<TaskRecord> => {
  const current = fixture.store.get(taskId)
  if (current && predicate(current)) return Promise.resolve(current)
  const controller = new AbortController()
  return waitForTestPromise(new Promise<TaskRecord>((resolve) => {
    const unsubscribe = fixture.bus.subscribe({ kinds: ['task.update'] }, (event) => {
      if (event.kind === 'task.update' && event.taskId === taskId && predicate(event.task)) {
        unsubscribe()
        resolve(event.task)
      }
    })
    controller.signal.addEventListener('abort', unsubscribe, { once: true })
  }), `lead update ${taskId}`).finally(() => controller.abort())
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const leadTurns = (hub: ReturnType<typeof fakeTaskHub>) => {
  const turns: Array<{ sessionId: string; text: string }> = []
  const waiters = new Map<number, ReturnType<typeof deferredTest<{ sessionId: string; text: string }>>>()
  hub.onPrompt((sessionId, text) => {
    const turn = { sessionId, text }
    turns.push(turn)
    waiters.get(turns.length)?.resolve(turn)
  })
  return (count: number) => {
    const existing = turns[count - 1]
    if (existing) return Promise.resolve(existing)
    const waiter = deferredTest<{ sessionId: string; text: string }>()
    waiters.set(count, waiter)
    return waitForTestPromise(waiter.promise, `lead turn ${count}`)
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const leadGitFixture = async (options: {
  gate?: (opts: GateRunOptions) => Promise<GateResult>
  quiescence?: TaskSupervisorOptions['quiescence']
} = {}) => {
  const project = gitFixture()
  const org = supervisorOrg({ review: false })
  writeFileSync(join(project, 'a.txt'), '0\n')
  writeFileSync(join(project, 'b.txt'), '0\n')
  writeFileSync(join(project, 'trident.org.json'), JSON.stringify(org))
  git(project, ['add', '-A'])
  git(project, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-qm', 'lead fixture'])
  const { dir, store } = freshTaskStore()
  const bus = createEventBus()
  const fakeHub = fakeTaskHub(bus)
  const manager = createWorktreeManager({ logger: testLogger() })
  const turn = leadTurns(fakeHub)
  const gates: GateRunOptions[] = []
  // The process listings model idle fake agents; parsing, realpath and failure handling remain production code.
  // They are supplied in process: executing fake listing scripts made every proof wait in the OS exec-check
  // queue, which under two concurrent npm test runs outlasted the supervisor's 30 s proof bound and stalled leads.
  const listings = new Map([
    ['quiet-files', `p${process.pid}\0fcwd\0n${process.cwd()}\0`],
    ['quiet-processes', `PID COMMAND\n${process.pid} fake-hub\n`],
  ])
  const listing = async (command: string): Promise<string> => {
    const output = listings.get(command)
    if (output === undefined) throw new Error(`unexpected listing command ${command}`)
    return output
  }
  const proof: NonNullable<TaskSupervisorOptions['quiescence']> = options.quiescence
    ?? ((scope, signal) => proveQuiescence(scope, signal, { command: 'quiet-files', psCommand: 'quiet-processes', run: listing }))
  const open = () => createTaskSupervisor({ hub: fakeHub.hub, tasks: store, worktrees: manager, bus, logger: testLogger(),
    quiescence: proof, gate: async (opts) => {
      gates.push(opts)
      return options.gate ? options.gate(opts) : taskGate({ passed: true, changedFiles: [...opts.changedFiles] })
    } })
  const supervisor = open()
  const assign = (patch: Partial<Parameters<TaskSupervisor['assign']>[0]> = {}, caller: string | null = 'claude') => supervisor.assign({
    project, title: '整合任务', brief: '父任务约束', files: ['a.txt', 'b.txt'], mode: 'lead', review: false, ...patch,
  }, caller)
  const close = trackCleanup(async () => { await supervisor.dispose(); await manager.dispose(); store.close() })
  return { project, dir, org, store, bus, fakeHub, manager, supervisor, assign, close, turn, gates, open, proof }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const seedLeadCleanup = async (f: Awaited<ReturnType<typeof leadGitFixture>>, task: TaskRecord,
  action: 'accept' | 'reject' | 'cancel', patch: string) => {
  const result = await f.proof({ taskId: task.id, sessionId: null, worktree: task.worktree }, new AbortController().signal)
  assert.equal(typeof result === 'boolean' ? result : result.proven, true)
  const existing = f.store.steps(task.id).findLast((entry) => entry.kind === 'decision' && entry.decision?.action === action && entry.status === 'running')
  const step = existing ?? f.store.appendStep(task.id, makeStep({ kind: 'decision', cycle: task.cycle, attempt: task.attempt,
    decision: { by: 'claude', action, note: '恢复结束' } }))
  f.store.putCleanup({ taskId: task.id, worktree: taskInfoForTest(task), decisionSeq: step.seq,
    action, patchHash: createHash('sha256').update(patch).digest('hex'), phase: 'removing' })
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const taskInfoForTest = (task: TaskRecord): WorktreeInfo => ({ project: task.project, name: task.id,
  path: task.worktree!, branch: task.branch!, baseRef: task.baseRef! })

/** Shared across test shards to preserve the original fixture behaviour. */
export const runningLeadChild = async (f: Awaited<ReturnType<typeof leadGitFixture>>) => {
  f.fakeHub.scripts.push({ kind: 'deferred' }, { kind: 'deferred' }, { kind: 'deferred' })
  const parent = await f.assign()
  f.supervisor.start()
  await f.turn(1)
  const parentPath = f.store.get(parent.id)!.worktree!
  writeFileSync(join(parentPath, 'b.txt'), 'parent inherited\n')
  const child = await f.assign({ mode: 'solo', parentTaskId: parent.id, assignee: 'dsh', files: ['a.txt'] }, 'codex')
  f.fakeHub.finishPending()
  await f.turn(2)
  const childPath = f.store.get(child.id)!.worktree!
  writeFileSync(join(childPath, 'a.txt'), 'child patch\n')
  f.fakeHub.finishPending(workerReportReply('独立子任务报告'))
  await f.turn(3)
  return { parent: f.store.get(parent.id)!, child: f.store.get(child.id)!, parentPath, childPath }
}

// Capture the real deletion checkpoint, rather than manufacture an ENOENT exemption in a fixture.
/** Shared across test shards to preserve the original fixture behaviour. */
export const removedVerificationCheckpoint = async (f: Awaited<ReturnType<typeof leadGitFixture>>) => {
  const tree = await runningLeadChild(f)
  f.org.project.setup = [[process.execPath, '-e', '']]
  writeFileSync(join(f.project, 'trident.org.json'), JSON.stringify(f.org))
  const remove = f.manager.remove.bind(f.manager)
  f.manager.remove = async (info) => {
    await remove(info)
    if (info.name === `${tree.child.id}-verify`) throw new TridentError('conflict', 'crash after safe verification removal')
  }
  await f.supervisor.decide(tree.child.id, { action: 'accept' }, 'codex')
  f.fakeHub.finishPending()
  await leadUpdate(f, tree.parent.id, (task) => task.status === 'needs_attention')
  await f.supervisor.dispose()
  f.manager.remove = remove
  const journal = f.store.journals().find((entry) => entry.taskId === tree.child.id)!
  assert.equal(journal.phase, 'verifying')
  assert.equal(journal.verification!.stage, 'setup')
  assert.equal(journal.verification!.removal!.phase, 'removing')
  assert.ok(journal.verification!.removal!.identity)
  assert.equal(existsSync(journal.verification!.worktree.path), false)
  const missing = await f.proof({ taskId: tree.child.id, sessionId: null, worktree: journal.verification!.worktree.path }, new AbortController().signal)
  assert.equal(typeof missing === 'boolean' ? missing : missing.proven, false)
  return { tree, journal }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const modelOutput = `gemini-4-argon-medium	Gemini 4 Argon (Medium)
gemini-4-argon-high	Gemini 4 Argon (High)
gemini-4-argon-low	Gemini 4 Argon (Low)
gemini-4-hydrogen-high	Gemini 4 Hydrogen (High)
gemini-4-hydrogen-xhigh	Gemini 4 Hydrogen (XHigh)
gemini-4-hydrogen-medium	Gemini 4 Hydrogen (Medium)
gemini-4-hydrogen-low	Gemini 4 Hydrogen (Low)
gemini-3.8-flash-high	Gemini 3.8 Flash (High)
gemini-3.8-flash-medium	Gemini 3.8 Flash (Medium)
gemini-3.8-flash-low	Gemini 3.8 Flash (Low)
claude-opus-5-5-low	Claude Opus 5.5 (Low)
claude-opus-5-5-medium	Claude Opus 5.5 (Medium)
claude-opus-5-5-high	Claude Opus 5.5 (High)
claude-sonnet-5-5-low	Claude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium	Claude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high	Claude Sonnet 5.5 (High)
gpt-oss-120b-medium	GPT-OSS 120B (Medium)
`

/** Shared across test shards to preserve the original fixture behaviour. */
export const usageOutput = `{"event":"command_result","command":{"name":"usage","data":{"description":"Within each group, models share a weekly limit and a 5-hour limit. …","groups":[{"name":"Gemini Models","description":"Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash","buckets":[{"id":"gemini-weekly","name":"Weekly Limit Remaining","description":"…","window":"weekly","remaining_fraction":0.8676994442939758,"reset_time":"2026-11-21T14:47:24Z"},{"id":"gemini-5h","name":"Five Hour Limit Remaining","description":"…","window":"5h","remaining_fraction":0.9107208251953125,"reset_time":"2026-11-17T10:41:56Z"}]},{"name":"Claude and GPT models","description":"Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B","buckets":[{"id":"3p-weekly","name":"Weekly Limit Remaining","description":"You have hit your weekly limit …","window":"weekly","remaining_fraction":0,"reset_time":"2026-11-20T19:56:01Z"},{"id":"3p-5h","name":"Five Hour Limit Remaining","description":"…","window":"5h","disabled":true,"remaining_fraction":1}]},{"name":"Gemini 4 Argon","description":"For paid Pro plans, Argon quota is separate. …","buckets":[{"id":"gemini-argon-wtu-weekly","name":"Gemini 4 Argon Weekly Limit","description":"…","window":"weekly","remaining_fraction":0.4519237279891968,"reset_time":"2026-11-21T14:44:50Z"}]}]}}}
{"event":"result","result":{"conversation_id":"","status":"SUCCESS","response":"unused","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0}}}
`

/** Shared across test shards to preserve the original fixture behaviour. */
export const baseModels = [
  { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
  { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
  { value: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
]

/** Shared across test shards to preserve the original fixture behaviour. */
export const baseEfforts = [
  { value: 'low', name: 'Low', models: baseModels.slice(0, 5).map((model) => model.value) },
  { value: 'medium', name: 'Medium', models: baseModels.map((model) => model.value) },
  { value: 'high', name: 'High', models: baseModels.slice(0, 5).map((model) => model.value) },
  { value: 'xhigh', name: 'XHigh', models: ['gemini-4-hydrogen'] },
]

/** Shared across test shards to preserve the original fixture behaviour. */
export const waitUntil = async (ready: () => boolean): Promise<void> => {
  // Readiness here often follows several fresh fake-agy execs in a row, and each can queue for many
  // seconds in the OS exec check while npm test runs.
  const deadline = Date.now() + 2 * FAKE_PROCESS_START_WAIT_MS
  while (!ready()) {
    assert.ok(Date.now() < deadline, 'fixture did not become ready')
    await new Promise((done) => setTimeout(done, 20))
  }
}

/** Shared across test shards to preserve the original fixture behaviour. */
export const fixture = (access: SessionAccess = 'workspace-write') => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'trident-agy-test-')))
  const project = join(root, 'project')
  mkdirSync(project)
  const token = join(root, 'fictional-token')
  writeFileSync(token, 'fictional-login', { mode: 0o600 })
  const agy = join(root, 'agy')
  const codex = join(root, 'codex')
  const report = join(root, 'launches.jsonl')
  const plan = join(root, 'plan.json')
  writeFileSync(plan, '{}')
  const header = `#!${process.execPath}\n`
  writeFileSync(codex, header + `
import { appendFileSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const argv = process.argv.slice(2)
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ type: 'sandbox', pid: process.pid, argv, env: process.env, config: readFileSync(process.env.CODEX_HOME + '/config.toml', 'utf8') }) + '\\n')
const plan = JSON.parse(readFileSync(${JSON.stringify(plan)}, 'utf8'))
if (plan.probeFail && argv.at(-1) === '/usr/bin/true') process.exit(7)
if (plan.probeHang && argv.at(-1) === '/usr/bin/true') { setInterval(() => {}, 1000); await new Promise(() => {}) }
const split = argv.indexOf('--')
const child = spawn(argv[split + 1], argv.slice(split + 2), { stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 1))
`, { mode: 0o755 })
  writeFileSync(agy, header + `
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
const argv = process.argv.slice(2)
const plan = JSON.parse(readFileSync(${JSON.stringify(plan)}, 'utf8'))
if (argv[0] === '--version' && plan.versionFail) process.exit(3)
if (argv[0] === '--version') { process.stdout.write('1.4.0\\n'); process.exit(0) }
if (argv[0] === 'models') {
  appendFileSync(${JSON.stringify(report)}, JSON.stringify({ type: 'models', argv, env: process.env, cwd: process.cwd() }) + '\\n')
  if (!process.env.HOME) { process.stderr.write('Please sign in\\n'); process.exit(1) }
  if (plan.modelsHang) { setInterval(() => {}, 1000); await new Promise(() => {}) }
  while (JSON.parse(readFileSync(${JSON.stringify(plan)}, 'utf8')).modelsWaitCwd === process.cwd()) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  if (plan.modelsFail) process.exit(2)
  process.stdout.write(plan.modelsOutput ?? ${JSON.stringify(modelOutput)})
  process.exit(0)
}
if (argv[0] === '-p' && argv[1] === '/usage') {
  appendFileSync(${JSON.stringify(report)}, JSON.stringify({ type: 'usage', pid: process.pid, argv, env: process.env }) + '\\n')
  if (plan.usageHang) { setInterval(() => {}, 1000); await new Promise(() => {}) }
  process.stdout.write(plan.usageOutput ?? ${JSON.stringify(usageOutput)})
  process.exit(plan.usageExit ?? 0)
}
const dir = process.env.HOME + '/.gemini'
appendFileSync(${JSON.stringify(report)}, JSON.stringify({ type: 'turn', argv, env: process.env, settings: readFileSync(dir + '/antigravity-cli/settings.json', 'utf8'), configExists: existsSync(dir + '/config') }) + '\\n')
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n')
out({ event: 'init', conversation_id: 'conversation-123', init: { model: 'gemini-3.8-flash-high' } })
if (plan.hang) {
  const descendant = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
  appendFileSync(${JSON.stringify(report)}, JSON.stringify({ type: 'pids', root: process.pid, descendant: descendant.pid }) + '\\n')
  if (plan.ignoreTerm) process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
} else {
  for (const value of plan.lines ?? [
    { event: 'step_update', step_update: { conversation_id: 'conversation-123', step_index: 1, step_type: 'agent_response', text_delta: 'PONG' } },
    { event: 'result', result: { status: 'SUCCESS', usage: { total_tokens: 7, cache_read_tokens: 2 }, denied_actions: [] } }
  ]) { if (typeof value === 'string') process.stdout.write(value + '\\n'); else out(value) }
  if (plan.stderr) process.stderr.write(plan.stderr)
  if (plan.linger) { spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'inherit' }).unref(); process.exit(0) }
  process.exitCode = plan.exitCode ?? 0
}
`, { mode: 0o755 })
  // The fixture is an owner who opted in (TRIDENT_ANTIGRAVITY=1); the default descriptor is off.
  const descriptor = { ...defaultDescriptors(root).find((entry) => entry.id === 'agy')!, enabled: true, command: agy,
    env: { GEMINI_API_KEY: 'must-not-leak', GOOGLE_APPLICATION_CREDENTIALS: '/secret', GOOGLE_API_KEY: 'must-not-leak', GOOGLE_CUSTOM: 'must-not-leak', HTTPS_PROXY: 'http://user:password@proxy:80', NO_PROXY: 'localhost' } }
  const events: AdapterEventPayload[] = []
  const logs: string[] = []
  const session = { id: 'ses_fixture', cwd: project, access, hubTools: false, tags: [] }
  const adapter = createAntigravityAdapter({ descriptor, logger: createLogger('agy-test', (line) => logs.push(line)), session, loginFile: token, codexCommand: codex,
    // A version probe execs the scripted codex and then the scripted agy, one after the other.
    probeTimeoutMs: 2 * FAKE_PROCESS_START_WAIT_MS,
    usageTimeoutMs: FAKE_PROCESS_START_WAIT_MS, catalogTimeoutMs: FAKE_PROCESS_START_WAIT_MS })
  adapter.on(({ event }) => events.push(event))
  const rows = (): Record<string, any>[] => existsSync(report) ? readFileSync(report, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line)) : []
  const home = join(project, '.trident', 'runs', 'sessions', 'agy', 'ses_fixture', 'home')
  return { root, project, token, agy, codex, report, plan, descriptor, adapter, events, logs, session, rows, home,
    setPlan: (value: unknown) => writeFileSync(plan, JSON.stringify(value)),
    open: (options: Pick<CreateSessionOptions, 'model' | 'effort'> = {}) => adapter.createSession({ cwd: project, access, hubTools: false, ...options }),
    turn: (id: string, signal?: AbortSignal) => adapter.prompt(id, [{ type: 'text', text: 'hello' }], signal),
    async dispose() { await adapter.stop(); rmSync(root, { recursive: true, force: true }) },
  }
}
