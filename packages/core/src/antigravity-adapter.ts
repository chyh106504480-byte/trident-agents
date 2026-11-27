import { randomBytes } from 'node:crypto'
import { TridentError } from '@trident/protocol'
import type { AdapterEventPayload, AgentDescriptor, AgentId, EffortOption, ModelOption, QuotaUsage } from '@trident/protocol'
import { assertSessionScope, createEmitter } from './adapter.js'
import type { AgentAdapter } from './adapter.js'
import { probeAgent, quotaUsageModels } from './agents.js'
import { ANTIGRAVITY_DISABLED_REMEDY, antigravityEnv, createAntigravitySandbox, runAntigravityProcess } from './antigravity-sandbox.js'
import type { AntigravitySandboxOptions, AntigravitySandboxSession } from './antigravity-sandbox.js'
import type { Logger } from './logger.js'

/** A dedicated session factory supplies the persisted sandbox identity on create and resume. */
export type AntigravityAdapterOptions = AntigravitySandboxOptions & {
  descriptor: AgentDescriptor
  logger: Logger
  session?: AntigravitySandboxSession
  /** How long a loaded model catalog is reused before `agy models` runs again. Default 3_600_000. */
  catalogTtlMs?: number
  /** Timeout in milliseconds for reading quota usage via `/usage`. Default 30_000. */
  usageTimeoutMs?: number
  /** Timeout in milliseconds for reading the catalog via `agy models`. Default 30_000. */
  catalogTimeoutMs?: number
  /** Grace period for agy to resume its event stream or exit after an error. */
  errorSilenceMs?: number
}

// Only real thinking effort labels split an id; variant names like "(Neon)" stay part of the base model.
const EFFORT_ORDER: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
const DEFAULT_CATALOG_TTL_MS = 3_600_000
const DEFAULT_USAGE_TIMEOUT_MS = 30_000
const DEFAULT_ERROR_SILENCE_MS = 60_000

type Session = {
  cwd: string
  model: string | null
  effort: string | null
  resumeId: string | null
  sandbox: ReturnType<typeof createAntigravitySandbox>
  turn: { controller: AbortController; done: Promise<{ stopReason: string }> } | null
}
const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null
const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value) ?? 'Antigravity 未说明错误。').slice(0, 500)

/** Fixed Chinese advice appended on Google region blocks; contains no quota or reset-time tokens. */
export const ANTIGRAVITY_LOCATION_REMEDY =
  'Google 判定当前网络出口所在地区不支持这个 API，多半是代理节点的问题：请给 Antigravity 换一个受支持地区的节点后重试。'

const FIXED_STDERR_LOCATION_ERROR = 'User location is not supported for the API use.'
const LOCATION_ERROR_PATTERN = /User location is not supported/iu
// Match only agy's verified failure prefixes, never arbitrary Print mode logs or tool output citations.
const STDERR_FAILURE_PREFIX = /^(?:(?:Error:\s+)?Eligibility check failed:|Error:\s+FAILED_PRECONDITION\b|Print mode:\s+(?:SendUserMessage failed|eligibility check failed|conversation update stream failed|run ended with error and no response|stream failed before the cascade started|turn ended with error after partial response):)\s*\S/u

const resultLocationDiagnostic = (error: unknown): string | undefined => {
  const fields = record(error)
    ? [error.message, error.short_error, error.detail, record(error.error) ? error.error.message : error.error]
    : [error]
  return fields.find((value): value is string => typeof value === 'string' && LOCATION_ERROR_PATTERN.test(value))
}

const hasStderrLocationFailure = (line: string): boolean => {
  const trimmed = line.trim()
  if (trimmed.startsWith('AGY_ERROR:')) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice('AGY_ERROR:'.length))
      return record(parsed) && typeof parsed.short_error === 'string' && LOCATION_ERROR_PATTERN.test(parsed.short_error)
    } catch {
      return false
    }
  }
  return STDERR_FAILURE_PREFIX.test(trimmed) && LOCATION_ERROR_PATTERN.test(trimmed)
}

/** Parses only the usage command result, rejecting incomplete evidence of recovery. */
export function parseAntigravityQuotaUsage(stdout: string, agentId: AgentId, checkedAt: number, models: ModelOption[] | null): QuotaUsage | null {
  for (const line of stdout.split(/\r?\n/u)) {
    let value: unknown
    try { value = JSON.parse(line) } catch { continue }
    if (!record(value) || value.event !== 'command_result' || !record(value.command) || value.command.name !== 'usage') continue
    const data = value.command.data
    if (!record(data) || !Array.isArray(data.groups)) return null
    const groups: QuotaUsage['groups'] = []
    for (const group of data.groups) {
      if (!record(group) || typeof group.name !== 'string' || !Array.isArray(group.buckets)
        || (group.description !== undefined && typeof group.description !== 'string')) return null
      const buckets: QuotaUsage['groups'][number]['buckets'] = []
      for (const bucket of group.buckets) {
        if (!record(bucket) || typeof bucket.id !== 'string' || typeof bucket.window !== 'string'
          || number(bucket.remaining_fraction) === null
          || (bucket.disabled !== undefined && typeof bucket.disabled !== 'boolean')) return null
        const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
        buckets.push({ id: bucket.id, window: bucket.window, remainingFraction: bucket.remaining_fraction as number,
          resetsAt: Number.isFinite(reset) ? reset : null, disabled: bucket.disabled === true })
      }
      groups.push({ name: group.name,
        models: quotaUsageModels({ name: group.name, description: typeof group.description === 'string' ? group.description : '' }, models), buckets })
    }
    return { agentId, checkedAt, groups }
  }
  return null
}

/** Drives the subscription CLI one sandboxed process per turn, with no API-key fallback. */
export function createAntigravityAdapter(opts: AntigravityAdapterOptions): AgentAdapter {
  const { descriptor, logger } = opts
  const catalogTtlMs = opts.catalogTtlMs ?? DEFAULT_CATALOG_TTL_MS
  const usageTimeoutMs = opts.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS
  const emitter = createEmitter()
  const sessions = new Map<string, Session>()
  const lifetime = new AbortController()
  let catalogInFlight: Promise<ModelOption[]> | null = null
  let catalogLoaded = false
  let catalogLoadedAt = 0
  let models: ModelOption[] = []
  let efforts: EffortOption[] = []
  let fullIds = new Map<string, Pick<Session, 'model' | 'effort'>>()
  const usageReads = new Set<Promise<QuotaUsage | null>>()
  let versionLogged = false
  const emit = (externalId: string | null, event: AdapterEventPayload): void => emitter.emit({ externalId, event })
  const log = (externalId: string | null, level: 'debug' | 'info' | 'warn', message: string): void => {
    logger[level](message)
    emit(externalId, { kind: 'log', agentId: descriptor.id, level, text: message })
  }
  const get = (id: string): Session => {
    const found = sessions.get(id)
    if (!found) throw new TridentError('session_not_found', `Antigravity 会话不存在：${id}`)
    return found
  }
  // Every path that would run agy goes through one of these, so an owner who has not opted in
  // (descriptor.enabled false, see antigravityEnabled) never gets an agy process from this adapter.
  const enabledOrThrow = (): void => {
    if (!descriptor.enabled) throw new TridentError('agent_unavailable', ANTIGRAVITY_DISABLED_REMEDY)
  }
  const available = (): void => {
    if (lifetime.signal.aborted) throw new TridentError('cancelled', 'Antigravity 适配器已停止。')
  }
  const loadModels = (signal?: AbortSignal): Promise<ModelOption[]> => {
    if (!descriptor.enabled) return Promise.reject(new TridentError('agent_unavailable', ANTIGRAVITY_DISABLED_REMEDY))
    if (catalogInFlight) return catalogInFlight
    if (catalogLoaded && Date.now() - catalogLoadedAt < catalogTtlMs) return Promise.resolve(models)
    let settled = false
    const loading = (async () => {
      try {
        const result = await runAntigravityProcess({ command: descriptor.command, args: ['models'],
          cwd: opts.session?.cwd ?? process.cwd(), env: antigravityEnv(),
          signal: AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]), timeoutMs: opts.catalogTimeoutMs ?? 30_000 })
        if (result.code !== 0 || !result.clean) throw new TridentError('adapter_failed', '模型列表读取失败。')
        const bases = new Map<string, ModelOption>()
        const levels = new Map<string, EffortOption>()
        const nextFullIds = new Map<string, Pick<Session, 'model' | 'effort'>>()
        for (const line of result.stdout.split(/\r?\n/u)) {
          const tab = line.indexOf('\t')
          const value = line.slice(0, tab).trim()
          const name = line.slice(tab + 1).trim()
          if (tab <= 0 || !value || !name) continue
          const label = / \((\w+)\)$/u.exec(name)
          const level = label?.[1]?.toLowerCase()
          const effort = level && EFFORT_ORDER.includes(level) && value.endsWith(`-${level}`) && value.length > level.length + 1
            ? level
            : null
          const base = effort ? value.slice(0, -effort.length - 1) : value
          if (!bases.has(base)) bases.set(base, { value: base, name: effort ? name.slice(0, -label![0].length) : name })
          nextFullIds.set(value, { model: base, effort })
          if (effort) {
            let option = levels.get(effort)
            if (!option) { option = { value: effort, name: label![1]!, models: [] }; levels.set(effort, option) }
            if (!option.models!.includes(base)) option.models!.push(base)
          }
        }
        // A clean exit with nothing parseable must not wipe a good catalog for a whole TTL.
        if (bases.size === 0) throw new TridentError('adapter_failed', '模型列表为空。')
        const nextModels = [...bases.values()]
        const nextEfforts = [...levels.values()].sort((left, right) => EFFORT_ORDER.indexOf(left.value) - EFFORT_ORDER.indexOf(right.value))
        models = nextModels
        efforts = nextEfforts
        fullIds = nextFullIds
        catalogLoaded = true
        catalogLoadedAt = Date.now()
        log(null, 'debug', 'Antigravity 模型目录已更新。')
      } catch {
        // Keep any previously loaded catalog (or stay "unknown" if never loaded) so the next call retries.
        log(null, 'warn', catalogLoaded ? 'Antigravity 模型列表刷新失败，继续使用旧目录。' : 'Antigravity 模型列表读取失败，返回空列表。')
      } finally {
        settled = true
        catalogInFlight = null
      }
      return models
    })()
    if (!settled) catalogInFlight = loading
    return loading
  }
  // A stale catalog would hide a newly released model from a choice being made now; a catalog
  // that never loaded is left to createSession, so model switches do not each wait on a failing read.
  const refreshStaleCatalog = async (): Promise<void> => {
    if (catalogLoaded && (catalogInFlight || Date.now() - catalogLoadedAt >= catalogTtlMs)) await loadModels()
  }
  const effectiveEffort = (model: string | null, effort: string | null): string | null => {
    const offered = efforts.filter((option) => model !== null && option.models!.includes(model))
    return offered.find((option) => option.value === effort)?.value
      ?? offered.find((option) => option.value === 'high')?.value
      ?? offered.at(-1)?.value ?? null
  }
  const selection = (model: string | null, effort: string | null): Pick<Session, 'model' | 'effort'> => {
    const full = model === null ? undefined : fullIds.get(model)
    const base = full?.model ?? model
    const chosen = full?.effort ?? effort
    return { model: base, effort: base === null ? chosen : effectiveEffort(base, chosen) }
  }
  const cancel = async (id: string): Promise<void> => {
    const active = get(id).turn
    if (!active) return
    active.controller.abort()
    await active.done
  }
  const makeSession = (id: string, cwd: string, scope: AntigravitySandboxSession, model: string | null, effort: string | null, resumeId: string | null): Session => {
    const session: Session = { cwd, ...selection(model, effort), resumeId, sandbox: createAntigravitySandbox({ ...scope, cwd }, opts), turn: null }
    sessions.set(id, session)
    return session
  }
  return {
    id: descriptor.id, descriptor,
    on: emitter.on,
    advertisedModels: () => catalogLoaded ? models : null,
    advertisedEfforts: () => catalogLoaded ? efforts : null,
    readQuotaUsage(signal) {
      if (!descriptor.enabled) return Promise.resolve(null)
      const checkedAt = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), usageTimeoutMs)
      const combined = AbortSignal.any([lifetime.signal, controller.signal, ...(signal ? [signal] : [])])
      const reading = (async (): Promise<QuotaUsage | null> => {
        try {
          const [result, list] = await Promise.all([
            runAntigravityProcess({ command: descriptor.command,
              args: ['-p', '/usage', '--output-format', 'stream-json', '--print-timeout', '60s'],
              cwd: opts.session?.cwd ?? process.cwd(), env: antigravityEnv(),
              signal: combined, timeoutMs: usageTimeoutMs }),
            loadModels(combined),
          ])
          if (combined.aborted || result.code !== 0 || !result.clean) throw new TridentError('adapter_failed', '额度余量读取失败。')
          const snapshot = parseAntigravityQuotaUsage(result.stdout, descriptor.id, checkedAt, catalogLoaded ? list : null)
          if (snapshot === null) throw new TridentError('adapter_failed', '额度余量格式无效。')
          return snapshot
        } catch {
          log(null, 'warn', 'Antigravity /usage 读取失败，保留上次额度快照。')
          return null
        } finally { clearTimeout(timer) }
      })()
      usageReads.add(reading)
      void reading.then(() => usageReads.delete(reading))
      return reading
    },
    async start(signal) {
      enabledOrThrow()
      available()
      if (signal?.aborted) throw new TridentError('cancelled', 'Antigravity 已取消。')
      void loadModels()
    },
    async stop() {
      lifetime.abort()
      await Promise.all([...sessions.keys()].map(cancel))
      if (catalogInFlight) await catalogInFlight
      await Promise.allSettled([...usageReads])
      sessions.clear()
    },
    health: (signal) => probeAgent(descriptor, signal),
    async createSession(create, signal) {
      enabledOrThrow()
      available()
      assertSessionScope(create)
      if (create.leadTaskId) throw new TridentError('not_supported', 'Antigravity 暂不支持 leadTaskId。')
      const externalId = `agy_${randomBytes(6).toString('hex')}`
      const model = create.model ?? descriptor.defaultModel ?? null
      const list = await loadModels(signal)
      available()
      if (signal?.aborted) throw new TridentError('cancelled', 'Antigravity 已取消。')
      const session = makeSession(externalId, create.cwd, { ...opts.session, ...create, id: opts.session?.id ?? externalId }, model, create.effort ?? null, null)
      return { externalId, model: session.model, models: list, efforts, effort: effectiveEffort(session.model, session.effort) }
    },
    async resumeSession(externalId, cwd, resume) {
      enabledOrThrow()
      available()
      assertSessionScope(resume ?? {})
      if (resume?.leadTaskId) throw new TridentError('not_supported', 'Antigravity 暂不支持 leadTaskId。')
      if (sessions.has(externalId)) throw new TridentError('session_busy', 'Antigravity 会话已经打开。')
      await loadModels()
      available()
      makeSession(externalId, cwd, { ...opts.session, id: opts.session?.id ?? externalId, cwd,
        access: resume?.access ?? opts.session?.access, hubTools: resume?.hubTools ?? opts.session?.hubTools },
      descriptor.defaultModel ?? null, resume?.effort ?? null, resume?.resumeId ?? null)
    },
    async prompt(externalId, content, signal) {
      enabledOrThrow()
      available()
      const session = get(externalId)
      if (session.turn) throw new TridentError('session_busy', 'Antigravity 会话正在执行。')
      if (content.some((block) => block.type === 'image')) {
        throw new TridentError('not_supported', `${descriptor.label} 暂不收图，请发送文字。`)
      }
      const controller = new AbortController()
      const effort = effectiveEffort(session.model, session.effort)
      const model = session.model && effort ? `${session.model}-${effort}` : session.model
      const resumeId = session.resumeId
      const combined = AbortSignal.any([lifetime.signal, controller.signal, ...(signal ? [signal] : [])])
      // Defer preparation so cancel can observe ownership before the first await.
      const done = Promise.resolve().then(async (): Promise<{ stopReason: string }> => {
        let candidate = false
        let failure: string | null = null
        let resultLocation: string | undefined
        let stderrLocation: string | undefined
        let streamLocation: string | undefined
        let hasExplicitResultError = false
        let errorTimer: ReturnType<typeof setTimeout> | undefined
        let silenceFailure: TridentError | undefined
        const locationFailure = (silentMessage?: string): TridentError | undefined => {
          if (!resultLocation && !stderrLocation && !streamLocation) return undefined
          if (resultLocation) log(externalId, 'warn', resultLocation)
          if (stderrLocation) log(externalId, 'warn', stderrLocation)
          if (streamLocation && streamLocation !== resultLocation) log(externalId, 'warn', streamLocation)
          let message = FIXED_STDERR_LOCATION_ERROR
          // The watchdog already exposes the uncut provider error, including any reset time.
          if (hasExplicitResultError) message = silentMessage ?? failure ?? message
          else if (!stderrLocation && silentMessage !== undefined) message = silentMessage
          return new TridentError('adapter_failed', `${message}\n${ANTIGRAVITY_LOCATION_REMEDY}`)
        }
        const watchError = (detail: unknown, line: string): void => {
          const message = record(detail) ? detail.message : detail
          errorTimer = setTimeout(() => {
            if (combined.aborted) return
            // Some error_message steps carry no text; keep the original event as the only evidence.
            silenceFailure = new TridentError('adapter_failed', typeof message === 'string' ? message : line)
            controller.abort()
          }, opts.errorSilenceMs ?? DEFAULT_ERROR_SILENCE_MS)
        }
        const args = ['-p', content.map((block) => block.type === 'text' ? block.text : JSON.stringify(block)).join('\n'),
          '--output-format', 'stream-json', '--dangerously-skip-permissions', '--disable-slash-commands']
        if (model) args.push('--model', model)
        if (resumeId) args.push('--conversation', resumeId)
        const onLine = (line: string): void => {
          clearTimeout(errorTimer)
          try {
            const obj: unknown = JSON.parse(line)
            if (!record(obj)) { log(externalId, 'debug', line); return }
            if (obj.event === 'error') {
              const detail = obj.error ?? obj.message
              streamLocation ??= resultLocationDiagnostic(detail)
              watchError(detail, line)
            }
            if (obj.event === 'init' && typeof obj.conversation_id === 'string' && obj.conversation_id) {
              session.resumeId = obj.conversation_id
              emit(externalId, { kind: 'session.updated', patch: { resumeId: obj.conversation_id } })
              if (record(obj.init) && typeof obj.init.model === 'string') log(externalId, 'info', `Antigravity model: ${obj.init.model}`)
              return
            }
            if (obj.event === 'step_update' && record(obj.step_update)) {
              const step = obj.step_update
              if (step.step_type === 'error_message') {
                const detail = step.error_message ?? step.error ?? step.message ?? step.text_delta ?? step.text
                streamLocation ??= resultLocationDiagnostic(detail)
                watchError(detail, line)
              }
              if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
                emit(externalId, { kind: 'message.delta', role: 'assistant', text: step.text_delta })
                return
              }
              const conversation = typeof step.conversation_id === 'string' ? step.conversation_id : session.resumeId
              if (step.step_type === 'tool' && conversation && Number.isInteger(step.step_index)) {
                const toolCallId = `${conversation}:${step.step_index}`
                const info = record(step.tool_info) ? step.tool_info : {}
                const params = record(info.parameters) ? info.parameters : {}
                const first = Object.entries(params).find(([key, value]) => /path|command/i.test(key) && typeof value === 'string')?.[1]
                const name = typeof step.tool_name === 'string' ? step.tool_name : typeof info.name === 'string' ? info.name : 'tool'
                if (step.state === 'ACTIVE') {
                  emit(externalId, { kind: 'tool.call', toolCallId, title: first ? `${name} ${first}` : name, toolKind: name, status: 'in_progress', input: params })
                  return
                }
                if (step.state === 'DONE' || step.state === 'ERROR') {
                  emit(externalId, { kind: 'tool.update', toolCallId, status: step.state === 'DONE' ? 'completed' : 'failed', output: info })
                  return
                }
              }
            }
            if (obj.event === 'result' && record(obj.result)) {
              const result = obj.result
              if (Array.isArray(result.denied_actions) && result.denied_actions.length) log(externalId, 'warn', `Antigravity denied_actions: ${JSON.stringify(result.denied_actions)}`)
              if (result.status === 'SUCCESS') {
                candidate = true
                const usage = record(result.usage) ? result.usage : {}
                emit(externalId, { kind: 'usage', used: number(usage.total_tokens), max: null,
                  ...(number(usage.cache_read_tokens) !== null ? { cached: number(usage.cache_read_tokens)! } : {}) })
              } else {
                watchError(result.error, line)
                if (failure === null) {
                  failure = text(result.error)
                  hasExplicitResultError = result.error !== undefined && result.error !== null && result.error !== ''
                  resultLocation = resultLocationDiagnostic(result.error)
                }
              }
              return
            }
            log(externalId, 'debug', line)
          } catch { log(externalId, 'debug', line) }
        }
        try {
          const prepared = await session.sandbox.prepare({ ...process.env, ...descriptor.env }, descriptor.command, args, combined)
          if (!versionLogged) { log(externalId, 'info', `Antigravity version: ${prepared.version}`); versionLogged = true }
          const result = await runAntigravityProcess({ ...prepared, signal: combined, onLine,
            onStderrLine: (line) => {
              if (stderrLocation === undefined && hasStderrLocationFailure(line)) stderrLocation = line
            },
          })
          if (silenceFailure) throw silenceFailure
          const processFailed = result.code !== 0 || !result.clean || !candidate
          if (!processFailed && failure === null) return { stopReason: 'end_turn' }
          const localized = locationFailure()
          if (processFailed) {
            // Quota recognition sees the failure message, so stderr remains in the warn log.
            const diagnostic = `Antigravity 进程未成功完成（exit ${result.code}）。${result.stderr ? `\n${result.stderr}` : ''}`
            if (failure === null && localized === undefined) {
              throw new TridentError('adapter_failed', diagnostic, { antigravityDiagnosticOnly: true })
            }
            log(externalId, 'warn', diagnostic)
          }
          if (localized) throw localized
          if (failure !== null) throw new TridentError('adapter_failed', failure)
          return { stopReason: 'end_turn' }
        } catch (cause) {
          const error = silenceFailure ? locationFailure(silenceFailure.message) ?? silenceFailure : cause
          if (error instanceof TridentError && error.code === 'cancelled') return { stopReason: 'cancelled' }
          const failed = TridentError.from(error, 'adapter_failed')
          emit(externalId, { kind: 'error', code: failed.code, message: failed.message })
          throw failed
        } finally {
          clearTimeout(errorTimer)
        }
      })
      session.turn = { controller, done }
      try { return await done } finally { session.turn = null }
    },
    cancel,
    async closeSession(externalId) { await cancel(externalId); sessions.delete(externalId) },
    async setModel(externalId, model) {
      await refreshStaleCatalog()
      const session = get(externalId)
      Object.assign(session, selection(model, session.effort))
      // The registry needs the normalized pair to persist legacy full ids correctly.
      emit(externalId, { kind: 'session.updated', patch: { model: session.model, effort: session.effort } })
    },
    async setEffort(externalId, effort) {
      await refreshStaleCatalog()
      const session = get(externalId)
      if (session.model !== null && !efforts.some((option) => option.value === effort && option.models!.includes(session.model!))) {
        throw new TridentError('bad_request', `Antigravity 当前模型不支持思考强度「${effort}」。`)
      }
      session.effort = effort
    },
  }
}
