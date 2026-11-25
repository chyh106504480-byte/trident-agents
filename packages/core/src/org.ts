import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { ORG_FILE, TridentError } from '@trident/protocol'
import type {
  AgentId,
  Caller,
  OrgRole,
  OrgSchedule,
  OrgSpec,
  TaskActor,
  Weekday,
} from '@trident/protocol'

type JsonObject = Record<string, unknown>

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
const WEEK_MS = 7 * DAY_MS
const SEARCH_MS = 8 * DAY_MS
const WEEKDAYS: readonly Weekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const WEEKDAY_INDEX = new Map<Weekday, number>(WEEKDAYS.map((day, index) => [day, index]))

type TimeInterval = { start: number; end: number }

const isObject = (value: unknown): value is JsonObject => (
  typeof value === 'object' && value !== null && !Array.isArray(value)
)

const valueText = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

const reportUnknownKeys = (
  value: JsonObject,
  allowed: readonly string[],
  path: string,
  problems: string[],
): void => {
  const accepted = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!accepted.has(key)) problems.push(`${path ? `${path}.` : ''}${key}：未知字段`)
  }
}

const isNonEmptyString = (value: unknown): value is string => (
  typeof value === 'string' && value.trim().length > 0
)

const reportStringArray = (value: unknown, path: string, problems: string[]): void => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    problems.push(`${path}：必须是字符串数组`)
  }
}

const reportPositiveInteger = (value: unknown, path: string, problems: string[]): void => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    problems.push(`${path}：必须是正整数`)
  }
}

const scheduleMinute = (value: unknown, allowEndOfDay: boolean): number | null => {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/u.test(value)) return null
  const [hourText, minuteText] = value.split(':')
  const hour = Number(hourText)
  const minute = Number(minuteText)
  if (allowEndOfDay && hour === 24 && minute === 0) return 24 * 60
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return hour * 60 + minute
}

const mondayUtc = (timestamp: number): number => {
  const date = new Date(timestamp)
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
  return midnight - ((date.getUTCDay() + 6) % 7) * DAY_MS
}

const mergeIntervals = (intervals: TimeInterval[]): TimeInterval[] => {
  intervals.sort((left, right) => left.start - right.start || left.end - right.end)
  const merged: TimeInterval[] = []
  for (const interval of intervals) {
    const previous = merged.at(-1)
    if (previous === undefined || interval.start > previous.end) {
      merged.push({ ...interval })
    } else if (interval.end > previous.end) {
      previous.end = interval.end
    }
  }
  return merged
}

const expandedAvoidIntervals = (schedule: OrgSchedule, now: number): TimeInterval[] => {
  const weekStart = mondayUtc(now)
  const intervals: TimeInterval[] = []
  for (let weekOffset = -1; weekOffset <= 2; weekOffset += 1) {
    const expandedWeek = weekStart + weekOffset * WEEK_MS
    for (const window of schedule.avoid) {
      const from = scheduleMinute(window.from, false)
      const to = scheduleMinute(window.to, true)
      if (from === null || to === null) continue
      for (const day of window.days) {
        const dayIndex = WEEKDAY_INDEX.get(day)
        if (dayIndex === undefined) continue
        const dayStart = expandedWeek + dayIndex * DAY_MS
        intervals.push({
          start: dayStart + from * MINUTE_MS,
          end: dayStart + to * MINUTE_MS,
        })
      }
    }
  }
  return mergeIntervals(intervals)
}

const findNextStart = (schedule: OrgSchedule | undefined, now: number): number | null => {
  if (schedule === undefined || schedule.avoid.length === 0) return now
  const runway = (schedule.minRunwayMinutes ?? 60) * MINUTE_MS
  const deadline = now + SEARCH_MS
  const intervals = expandedAvoidIntervals(schedule, now)
  let candidate = now
  for (const interval of intervals) {
    if (interval.end <= candidate) continue
    if (interval.start <= candidate || interval.start < candidate + runway) {
      candidate = interval.end
      if (candidate > deadline) return null
      continue
    }
    return candidate
  }
  return candidate <= deadline ? candidate : null
}

const reportSchedule = (value: unknown, path: string, problems: string[]): void => {
  if (!isObject(value)) {
    problems.push(`${path}：必须是对象`)
    return
  }
  let evaluable = true
  reportUnknownKeys(value, ['avoid', 'minRunwayMinutes'], path, problems)
  if (value.minRunwayMinutes !== undefined) {
    if (typeof value.minRunwayMinutes !== 'number'
      || !Number.isInteger(value.minRunwayMinutes)
      || value.minRunwayMinutes <= 0
      || value.minRunwayMinutes > 1440) {
      problems.push(`${path}.minRunwayMinutes：必须是 1 到 1440 的正整数`)
      evaluable = false
    }
  }
  if (!Array.isArray(value.avoid)) {
    problems.push(`${path}.avoid：必须是数组`)
    return
  }
  for (const [index, candidate] of value.avoid.entries()) {
    const windowPath = `${path}.avoid[${index}]`
    if (!isObject(candidate)) {
      problems.push(`${windowPath}：必须是对象`)
      evaluable = false
      continue
    }
    reportUnknownKeys(candidate, ['days', 'from', 'to'], windowPath, problems)
    if (!Array.isArray(candidate.days) || candidate.days.length === 0) {
      problems.push(`${windowPath}.days：必须是非空数组`)
      evaluable = false
    } else {
      const seenDays = new Set<string>()
      for (const [dayIndex, day] of candidate.days.entries()) {
        if (typeof day !== 'string' || !WEEKDAYS.includes(day as Weekday)) {
          problems.push(`${windowPath}.days[${dayIndex}]：必须是 mon、tue、wed、thu、fri、sat 或 sun`)
          evaluable = false
        } else if (seenDays.has(day)) {
          problems.push(`${windowPath}.days[${dayIndex}]：不能重复：${valueText(day)}`)
        }
        if (typeof day === 'string') seenDays.add(day)
      }
    }
    const from = scheduleMinute(candidate.from, false)
    const to = scheduleMinute(candidate.to, true)
    if (from === null) {
      problems.push(`${windowPath}.from：必须是 HH:MM，且不能是 24:00`)
      evaluable = false
    }
    if (to === null) {
      problems.push(`${windowPath}.to：必须是 HH:MM，24:00 只可用作结束时间`)
      evaluable = false
    }
    if (from !== null && to !== null && from >= to) {
      problems.push(`${windowPath}.from：必须早于 ${windowPath}.to`)
      evaluable = false
    }
  }
  if (evaluable && findNextStart(value as unknown as OrgSchedule, Date.UTC(2024, 0, 1)) === null) {
    problems.push(`${path}：一周里没有能开始的时间`)
  }
}

const reportPattern = (value: unknown, path: string, problems: string[]): void => {
  if (typeof value !== 'string') {
    problems.push(`${path}：必须是字符串`)
    return
  }
  try {
    new RegExp(value)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    problems.push(`${path}：不是有效的正则表达式（${message}）`)
  }
}

const targetProblem = (value: string, members: JsonObject[]): string | null => {
  const member = members.find((candidate) => candidate.agentId === value)
  if (!member) return '成员不存在'
  if (member.active !== true) return '未启用'
  if (member.reach !== 'hub') return `reach 为 ${valueText(member.reach)}，不是 "hub"`
  return null
}

/**
 * Fills in the optional fields a chart may omit. Validation already rejected any
 * malformed value here, so a present number is kept and only a missing one is
 * defaulted — the caller's parsed object is never mutated.
 */
const normalizeOrg = (parsed: JsonObject): OrgSpec => {
  const members = (parsed.members as JsonObject[]).map((member) => ({
    ...member,
    concurrency: typeof member.concurrency === 'number' ? member.concurrency : 1,
  }))
  const project = parsed.project as JsonObject
  const limits = project.limits as JsonObject
  return {
    ...parsed,
    members,
    project: {
      ...project,
      limits: {
        ...limits,
        maxSubtasks: typeof limits.maxSubtasks === 'number' ? limits.maxSubtasks : 8,
        maxTreeTurns: typeof limits.maxTreeTurns === 'number' ? limits.maxTreeTurns : 64,
        maxTaskTurns: typeof limits.maxTaskTurns === 'number' ? limits.maxTaskTurns : 6,
        maxQuotaWaitMs: typeof limits.maxQuotaWaitMs === 'number' ? limits.maxQuotaWaitMs : 21600000,
      },
    },
  } as OrgSpec
}

/** Parses and validates the text of a `trident.org.json`; reports every problem, throws none. */
export function parseOrg(
  text: string,
  knownAgents: readonly AgentId[],
): { org: OrgSpec | null; problems: string[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { org: null, problems: [`JSON：无法解析：${message}`] }
  }

  const problems: string[] = []
  if (!isObject(parsed)) {
    return { org: null, problems: ['根对象：必须是 JSON 对象'] }
  }

  reportUnknownKeys(parsed, ['version', 'members', 'project'], '', problems)
  if (parsed.version !== 1) problems.push('version：必须是 1')

  const members: JsonObject[] = []
  const seenAgents = new Set<string>()
  if (!Array.isArray(parsed.members) || parsed.members.length === 0) {
    problems.push('members：必须是非空数组')
  } else {
    for (const [index, value] of parsed.members.entries()) {
      const path = `members[${index}]`
      if (!isObject(value)) {
        problems.push(`${path}：必须是对象`)
        continue
      }
      members.push(value)
      reportUnknownKeys(
        value,
        ['agentId', 'role', 'title', 'reach', 'active', 'reviewedBy', 'reviewFallback', 'finalReviewedBy', 'models', 'efforts', 'budget', 'schedule', 'concurrency'],
        path,
        problems,
      )

      if (!isNonEmptyString(value.agentId)) {
        problems.push(`${path}.agentId：必须是已知 agent 的非空字符串`)
      } else {
        if (value.agentId === 'owner' || value.agentId === 'unregistered') {
          problems.push(`${path}.agentId：不能是保留名称 ${valueText(value.agentId)}`)
        }
        if (!knownAgents.includes(value.agentId)) {
          problems.push(`${path}.agentId：不是 hub 已知的 agent：${valueText(value.agentId)}`)
        }
        if (seenAgents.has(value.agentId)) {
          problems.push(`${path}.agentId：不能重复：${valueText(value.agentId)}`)
        }
        seenAgents.add(value.agentId)
      }

      if (value.role !== 'ceo' && value.role !== 'director' && value.role !== 'engineer') {
        problems.push(`${path}.role：必须是 ceo、director 或 engineer`)
      }
      if (!isNonEmptyString(value.title)) problems.push(`${path}.title：必须是非空字符串`)
      if (value.reach !== 'external' && value.reach !== 'hub') {
        problems.push(`${path}.reach：必须是 external 或 hub`)
      }
      if (typeof value.active !== 'boolean') problems.push(`${path}.active：必须是布尔值`)
      if (value.reviewedBy !== undefined && !isNonEmptyString(value.reviewedBy)) {
        problems.push(`${path}.reviewedBy：必须是非空字符串`)
      }

      if (value.reviewFallback !== undefined) {
        if (!isNonEmptyString(value.reviewFallback)) problems.push(`${path}.reviewFallback：必须是非空字符串`)
        else if (!knownAgents.includes(value.reviewFallback)) {
          problems.push(`${path}.reviewFallback：不是 hub 已知的 agent：${valueText(value.reviewFallback)}`)
        }
        if (!isNonEmptyString(value.reviewedBy)) problems.push(`${path}.reviewFallback：必须同时指定 reviewedBy`)
        if (value.reviewFallback === value.reviewedBy) problems.push(`${path}.reviewFallback：不能与 reviewedBy 相同`)
      }

      if (value.finalReviewedBy !== undefined) {
        if (!isNonEmptyString(value.finalReviewedBy)) problems.push(`${path}.finalReviewedBy：必须是非空字符串`)
        if (!isNonEmptyString(value.reviewedBy)) problems.push(`${path}.finalReviewedBy：必须同时指定 reviewedBy`)
      }

      if (value.models !== undefined) {
        if (!isObject(value.models)) {
          problems.push(`${path}.models：必须是对象`)
        } else {
          reportUnknownKeys(value.models, ['simple', 'core'], `${path}.models`, problems)
          for (const key of ['simple', 'core'] as const) {
            if (key in value.models && !isNonEmptyString(value.models[key])) {
              problems.push(`${path}.models.${key}：必须是非空字符串`)
            }
          }
        }
      }

      if (value.efforts !== undefined) {
        if (!isObject(value.efforts)) {
          problems.push(`${path}.efforts：必须是对象`)
        } else {
          reportUnknownKeys(value.efforts, ['simple', 'core', 'review'], `${path}.efforts`, problems)
          for (const key of ['simple', 'core', 'review'] as const) {
            if (key in value.efforts && !isNonEmptyString(value.efforts[key])) {
              problems.push(`${path}.efforts.${key}：必须是非空字符串`)
            }
          }
        }
      }

      if (value.budget !== undefined) {
        if (!isObject(value.budget)) {
          problems.push(`${path}.budget：必须是对象`)
        } else {
          reportUnknownKeys(value.budget, ['tasksPerDay', 'tokensPerDay'], `${path}.budget`, problems)
          for (const key of ['tasksPerDay', 'tokensPerDay'] as const) {
            if (key in value.budget) reportPositiveInteger(value.budget[key], `${path}.budget.${key}`, problems)
          }
        }
      }

      if (value.schedule !== undefined) reportSchedule(value.schedule, `${path}.schedule`, problems)
      if (value.concurrency !== undefined) reportPositiveInteger(value.concurrency, `${path}.concurrency`, problems)
    }
  }

  const ceos = members.filter((member) => member.role === 'ceo')
  if (ceos.length !== 1) {
    problems.push('members：必须恰好有一个 role 为 ceo 的成员')
  } else if (ceos[0]?.reach !== 'external') {
    const index = Array.isArray(parsed.members) ? parsed.members.indexOf(ceos[0]) : -1
    problems.push(`members[${index}].reach：ceo 的 reach 必须是 external`)
  }

  for (const [index, member] of (Array.isArray(parsed.members) ? parsed.members : []).entries()) {
    if (!isObject(member)) continue
    for (const key of ['reviewedBy', 'reviewFallback', 'finalReviewedBy'] as const) {
      if (!isNonEmptyString(member[key])) continue
      const reason = targetProblem(member[key], members)
      if (reason) {
        problems.push(
          `members[${index}].${key}：必须是一个启用中、reach 为 hub 的成员，现在是 ${valueText(member[key])}（${reason}）`,
        )
      }
    }
  }

  if (!isObject(parsed.project)) {
    problems.push('project：必须是对象')
  } else {
    const project = parsed.project
    reportUnknownKeys(
      project,
      ['defaultAssignee', 'review', 'limits', 'setup', 'preamble', 'checklist', 'gate'],
      'project',
      problems,
    )

    if (!isNonEmptyString(project.defaultAssignee)) {
      problems.push('project.defaultAssignee：必须是非空字符串')
    } else {
      const reason = targetProblem(project.defaultAssignee, members)
      if (reason) {
        problems.push(
          `project.defaultAssignee：必须是一个启用中、reach 为 hub 的成员，现在是 ${valueText(project.defaultAssignee)}（${reason}）`,
        )
      }
    }
    if (typeof project.review !== 'boolean') problems.push('project.review：必须是布尔值')

    if (!isObject(project.limits)) {
      problems.push('project.limits：必须是对象')
    } else {
      reportUnknownKeys(
        project.limits,
        ['maxRepairs', 'maxReviewRounds', 'turnTimeoutMs', 'stallMs', 'maxSubtasks', 'maxTreeTurns', 'maxTaskTurns', 'maxQuotaWaitMs'],
        'project.limits',
        problems,
      )
      for (const key of ['maxRepairs', 'maxReviewRounds', 'turnTimeoutMs', 'stallMs'] as const) {
        reportPositiveInteger(project.limits[key], `project.limits.${key}`, problems)
      }
      for (const key of ['maxSubtasks', 'maxTreeTurns', 'maxTaskTurns', 'maxQuotaWaitMs'] as const) {
        if (project.limits[key] !== undefined) reportPositiveInteger(project.limits[key], `project.limits.${key}`, problems)
      }
    }

    if (!Array.isArray(project.setup)) {
      problems.push('project.setup：必须是数组')
    } else {
      for (const [index, command] of project.setup.entries()) {
        if (!Array.isArray(command) || command.length === 0 || !command.every((item) => typeof item === 'string')) {
          problems.push(`project.setup[${index}]：必须是非空的字符串数组`)
        }
      }
    }
    reportStringArray(project.preamble, 'project.preamble', problems)

    if (!Array.isArray(project.checklist)) {
      problems.push('project.checklist：必须是数组')
    } else {
      const seenChecklist = new Set<string>()
      for (const [index, value] of project.checklist.entries()) {
        const path = `project.checklist[${index}]`
        if (!isObject(value)) {
          problems.push(`${path}：必须是对象`)
          continue
        }
        reportUnknownKeys(value, ['id', 'text'], path, problems)
        if (!isNonEmptyString(value.id)) {
          problems.push(`${path}.id：必须是非空字符串`)
        } else {
          if (seenChecklist.has(value.id)) problems.push(`${path}.id：不能重复：${valueText(value.id)}`)
          seenChecklist.add(value.id)
        }
        if (!isNonEmptyString(value.text)) problems.push(`${path}.text：必须是非空字符串`)
      }
    }

    if (!isObject(project.gate)) {
      problems.push('project.gate：必须是对象')
    } else {
      const gate = project.gate
      reportUnknownKeys(gate, ['protectedFiles', 'include', 'rules', 'commands'], 'project.gate', problems)
      reportStringArray(gate.protectedFiles, 'project.gate.protectedFiles', problems)
      reportStringArray(gate.include, 'project.gate.include', problems)

      if (!Array.isArray(gate.rules)) {
        problems.push('project.gate.rules：必须是数组')
      } else {
        const seenRules = new Set<string>()
        for (const [index, value] of gate.rules.entries()) {
          const path = `project.gate.rules[${index}]`
          if (!isObject(value)) {
            problems.push(`${path}：必须是对象`)
            continue
          }
          reportUnknownKeys(value, ['id', 'severity', 'pattern', 'message', 'exclude'], path, problems)
          if (!isNonEmptyString(value.id)) {
            problems.push(`${path}.id：必须是非空字符串`)
          } else {
            if (seenRules.has(value.id)) problems.push(`${path}.id：不能重复：${valueText(value.id)}`)
            seenRules.add(value.id)
          }
          if (value.severity !== 'error' && value.severity !== 'warn') {
            problems.push(`${path}.severity：必须是 error 或 warn`)
          }
          reportPattern(value.pattern, `${path}.pattern`, problems)
          if (!isNonEmptyString(value.message)) problems.push(`${path}.message：必须是非空字符串`)
          if (value.exclude !== undefined) reportStringArray(value.exclude, `${path}.exclude`, problems)
        }
      }

      if (!Array.isArray(gate.commands)) {
        problems.push('project.gate.commands：必须是数组')
      } else {
        const seenCommands = new Set<string>()
        for (const [index, value] of gate.commands.entries()) {
          const path = `project.gate.commands[${index}]`
          if (!isObject(value)) {
            problems.push(`${path}：必须是对象`)
            continue
          }
          reportUnknownKeys(value, ['id', 'argv', 'timeoutMs', 'errorPattern', 'sandbox'], path, problems)
          if (!isNonEmptyString(value.id)) {
            problems.push(`${path}.id：必须是非空字符串`)
          } else {
            if (seenCommands.has(value.id)) problems.push(`${path}.id：不能重复：${valueText(value.id)}`)
            seenCommands.add(value.id)
          }
          if (!Array.isArray(value.argv) || value.argv.length === 0 || !value.argv.every((item) => typeof item === 'string')) {
            problems.push(`${path}.argv：必须是非空的字符串数组`)
          }
          reportPositiveInteger(value.timeoutMs, `${path}.timeoutMs`, problems)
          if (value.errorPattern !== undefined) reportPattern(value.errorPattern, `${path}.errorPattern`, problems)
          if (value.sandbox !== undefined && typeof value.sandbox !== 'boolean') {
            problems.push(`${path}.sandbox：必须是布尔值`)
          }
        }
      }
    }
  }

  return problems.length === 0
    ? { org: normalizeOrg(parsed), problems }
    : { org: null, problems }
}

/** Reads `<project>/trident.org.json`. A missing or unreadable file is a problem, not a throw. */
export async function loadOrg(
  project: string,
  knownAgents: readonly AgentId[],
): Promise<{ file: string; org: OrgSpec | null; problems: string[] }> {
  const file = resolve(project, ORG_FILE)
  try {
    const result = parseOrg(await readFile(file, 'utf8'), knownAgents)
    return { file, ...result }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { file, org: null, problems: [`${ORG_FILE}：无法读取：${message}`] }
  }
}

/** Resolves a raw caller header against an optional organisation chart. */
export function resolveCaller(header: string | null | undefined, org: OrgSpec | null): Caller {
  if (header === undefined || header === null || header === '') return { kind: 'owner' }
  if (header === 'owner' || header === 'unregistered') return { kind: 'guest', claimed: header }
  if (!org) return { kind: 'agent', agentId: header }
  return org.members.some((member) => member.agentId === header)
    ? { kind: 'agent', agentId: header }
    : { kind: 'guest', claimed: header }
}

/** Returns the numeric authority rank for an organisation role. */
export function rankOf(role: OrgRole): number {
  if (role === 'ceo') return 3
  if (role === 'director') return 2
  return 1
}

/** Reports whether `caller` may make `target` do work. */
export function canDirect(org: OrgSpec | null, caller: Caller, target: AgentId): boolean {
  if (caller.kind === 'guest') return false
  if (caller.kind === 'owner') return true
  if (!org) return true

  const targetMember = org.members.find((member) => member.agentId === target)
  const callerMember = org.members.find((member) => member.agentId === caller.agentId)
  if (!targetMember) return callerMember?.role === 'ceo'
  if (!targetMember.active) return false
  if (caller.agentId === target) return true
  return callerMember !== undefined && rankOf(callerMember.role) > rankOf(targetMember.role)
}

/** Reports whether `caller` may decide a task created by `createdBy`. */
export function canDecide(org: OrgSpec, caller: Caller, createdBy: TaskActor): boolean {
  if (caller.kind === 'guest') return false
  if (caller.kind === 'owner') return true
  if (createdBy === 'owner') return false
  if (caller.agentId === createdBy) return true

  const callerMember = org.members.find((member) => member.agentId === caller.agentId)
  const creatorMember = org.members.find((member) => member.agentId === createdBy)
  return callerMember !== undefined
    && creatorMember !== undefined
    && rankOf(callerMember.role) > rankOf(creatorMember.role)
}

/** Returns the actor stored for a caller and rejects read-only guests. */
export function actorOf(caller: Caller): TaskActor {
  if (caller.kind === 'guest') {
    throw new TridentError('forbidden', '访客只能读，不能做这件事')
  }
  return caller.kind === 'owner' ? 'owner' : caller.agentId
}

/** Returns the earliest schedule-compliant start at or after `now`. */
export function nextStart(schedule: OrgSchedule | undefined, now: number): number {
  const result = findNextStart(schedule, now)
  if (result === null) {
    throw new TridentError('bad_request', 'schedule 在未来 8 天里没有能开始的时间')
  }
  return result
}
