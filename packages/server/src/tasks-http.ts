import { isAbsolute } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { TaskSupervisor } from '@trident/core'
import type { TaskAction, TaskCreateRequest, TaskDecisionRequest, TaskLimits, TaskMode, TaskStatus } from '@trident/protocol'
import { headerValue } from './authority.js'
import {
  badRequest,
  bodyObject,
  decodePathPart,
  optionalBoolean,
  optionalString,
  requiredString,
  sendJson,
} from './http.js'

const TASK_STATUSES = new Set<TaskStatus>([
  'queued', 'preparing', 'implementing', 'gating', 'reviewing', 'waiting', 'quota_wait', 'awaiting_acceptance',
  'needs_attention', 'accepted', 'rejected', 'cancelled',
])

const TASK_ACTIONS = new Set<TaskAction>(['accept', 'revise', 'reject', 'cancel'])

const TASK_MODES = new Set<TaskMode>(['solo', 'lead'])

const requiredAbsolutePath = (value: string | null | undefined, name: string): string => {
  if (value === null || value === undefined || !isAbsolute(value)) {
    throw badRequest(`${name} must be an absolute path`)
  }
  return value
}

const optionalLimits = (body: Record<string, unknown>): Partial<TaskLimits> | undefined => {
  const value = body.limits
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badRequest('limits must be an object')
  }
  const limits = value as Record<string, unknown>
  const allowed = [
    'maxRepairs', 'maxReviewRounds', 'turnTimeoutMs', 'stallMs', 'maxSubtasks', 'maxTreeTurns',
  ] as const
  for (const name of allowed) {
    if (limits[name] !== undefined && (typeof limits[name] !== 'number' || !Number.isFinite(limits[name]))) {
      throw badRequest(`limits.${name} must be a finite number`)
    }
  }
  return limits as Partial<TaskLimits>
}

const createRequest = (body: Record<string, unknown>): TaskCreateRequest => {
  const files = body.files
  if (!Array.isArray(files) || !files.every((item) => typeof item === 'string')) {
    throw badRequest('files must be an array of strings')
  }
  const tier = body.tier
  if (tier !== undefined && tier !== 'simple' && tier !== 'core') {
    throw badRequest('tier must be simple or core')
  }
  const project = requiredAbsolutePath(requiredString(body, 'project'), 'project')
  const assignee = optionalString(body, 'assignee')
  const model = optionalString(body, 'model')
  const effort = optionalString(body, 'effort')
  if (effort !== undefined && effort.trim().length === 0) {
    throw badRequest('effort 必须是非空字符串')
  }
  const review = optionalBoolean(body, 'review')
  const limits = optionalLimits(body)
  const mode = body.mode
  if (mode !== undefined && (typeof mode !== 'string' || !TASK_MODES.has(mode as TaskMode))) {
    throw badRequest('mode must be solo or lead')
  }
  const parentTaskId = optionalString(body, 'parentTaskId')
  if (parentTaskId !== undefined && parentTaskId.trim().length === 0) {
    throw badRequest('parentTaskId 必须是非空字符串')
  }
  return {
    project,
    title: requiredString(body, 'title'),
    brief: requiredString(body, 'brief'),
    files,
    ...(assignee === undefined ? {} : { assignee }),
    ...(tier === undefined ? {} : { tier }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(review === undefined ? {} : { review }),
    ...(limits === undefined ? {} : { limits }),
    ...(mode === undefined ? {} : { mode: mode as TaskMode }),
    ...(parentTaskId === undefined ? {} : { parentTaskId }),
  }
}

const decisionRequest = (body: Record<string, unknown>): TaskDecisionRequest => {
  const action = body.action
  if (typeof action !== 'string' || !TASK_ACTIONS.has(action as TaskAction)) {
    throw badRequest('action must be accept, revise, reject, or cancel')
  }
  const note = optionalString(body, 'note')
  const apply = optionalBoolean(body, 'apply')
  const rebase = optionalBoolean(body, 'rebase')
  return {
    action: action as TaskAction,
    ...(note === undefined ? {} : { note }),
    ...(apply === undefined ? {} : { apply }),
    ...(rebase === undefined ? {} : { rebase }),
  }
}

const queryInteger = (raw: string | null, name: string, minimum: number, maximum: number, fallback?: number): number | undefined => {
  if (raw === null) return fallback
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw badRequest(`${name} must be an integer from ${minimum} to ${maximum}`)
  }
  return value
}

const sendText = (res: ServerResponse, contentType: string, body: string): void => {
  res.statusCode = 200
  res.setHeader('Content-Type', contentType)
  res.setHeader('Content-Length', Buffer.byteLength(body))
  res.end(body)
}

/** Handles organisation, quota hold and task routes; returns false for other paths. */
export async function handleTaskRoute(ctx: {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  method: string
  tasks: TaskSupervisor
  signal: AbortSignal
}): Promise<boolean> {
  const { req, res, url, method, tasks, signal } = ctx
  if (url.pathname !== '/api/org' && url.pathname !== '/api/tasks' && !url.pathname.startsWith('/api/tasks/')
    && url.pathname !== '/api/quota-usage' && url.pathname !== '/api/quota-holds' && !url.pathname.startsWith('/api/quota-holds/')) {
    return false
  }

  if (method === 'GET' && url.pathname === '/api/quota-usage') {
    sendJson(res, 200, await tasks.quotaUsage(url.searchParams.get('agentId') ?? undefined,
      url.searchParams.get('refresh') === '1', signal))
    return true
  }

  if (method === 'GET' && url.pathname === '/api/quota-holds') {
    sendJson(res, 200, tasks.quotaHolds(url.searchParams.get('agentId') ?? undefined))
    return true
  }

  const heldAgent = url.pathname.match(/^\/api\/quota-holds\/([^/]+)$/)
  if (method === 'DELETE' && heldAgent !== null) {
    await tasks.clearQuotaHold(decodePathPart(heldAgent[1]), headerValue(req) ?? null, signal,
      url.searchParams.has('model') ? url.searchParams.get('model') || null : undefined)
    res.statusCode = 204
    res.end()
    return true
  }

  if (method === 'GET' && url.pathname === '/api/org') {
    const project = requiredAbsolutePath(url.searchParams.get('project'), 'project')
    sendJson(res, 200, await tasks.org(project, headerValue(req) ?? null))
    return true
  }

  if (method === 'GET' && url.pathname === '/api/tasks') {
    const statuses = url.searchParams.getAll('status')
    if (!statuses.every((status): status is TaskStatus => TASK_STATUSES.has(status as TaskStatus))) {
      throw badRequest('status is invalid')
    }
    const status = statuses.length === 0 ? undefined : statuses as TaskStatus[]
    const project = url.searchParams.get('project')
    if (project !== null && !isAbsolute(project)) throw badRequest('project must be an absolute path')
    const limit = queryInteger(url.searchParams.get('limit'), 'limit', 1, 500)
    const rawParent = url.searchParams.get('parent')
    let parent: string | null | undefined
    if (rawParent === null) parent = undefined
    else if (rawParent === 'none') parent = null
    else if (rawParent.trim().length === 0) throw badRequest('parent must be a task id or none')
    else parent = rawParent
    sendJson(res, 200, tasks.list({
      ...(project === null ? {} : { project }),
      ...(status === undefined ? {} : { status }),
      ...(url.searchParams.get('assignee') === null ? {} : { assignee: url.searchParams.get('assignee')! }),
      ...(parent === undefined ? {} : { parent }),
      ...(limit === undefined ? {} : { limit }),
    }))
    return true
  }

  if (method === 'POST' && url.pathname === '/api/tasks') {
    const body = await bodyObject(req, res, signal)
    if (body === null) return true
    sendJson(res, 201, await tasks.assign(createRequest(body), headerValue(req) ?? null, signal))
    return true
  }

  const selected = url.pathname.match(/^\/api\/tasks\/([^/]+)(?:\/(wait|diff|report|decision))?$/)
  if (selected === null) {
    sendJson(res, 404, { error: { code: 'bad_request', message: 'no such route' } })
    return true
  }
  const taskId = decodePathPart(selected[1])
  const operation = selected[2]
  if (method === 'GET' && operation === undefined) {
    sendJson(res, 200, tasks.get(taskId))
    return true
  }
  if (method === 'GET' && operation === 'wait') {
    const timeoutMs = queryInteger(url.searchParams.get('timeoutMs'), 'timeoutMs', 1, 3_600_000, 600_000)!
    sendJson(res, 200, await tasks.wait(taskId, { timeoutMs, signal }))
    return true
  }
  if (method === 'GET' && operation === 'diff') {
    sendText(res, 'text/x-diff; charset=utf-8', await tasks.diff(taskId, signal))
    return true
  }
  if (method === 'GET' && operation === 'report') {
    sendText(res, 'text/markdown; charset=utf-8', await tasks.report(taskId, signal))
    return true
  }
  if (method === 'POST' && operation === 'decision') {
    const body = await bodyObject(req, res, signal)
    if (body === null) return true
    sendJson(res, 200, await tasks.decide(taskId, decisionRequest(body), headerValue(req) ?? null, signal))
    return true
  }
  sendJson(res, 404, { error: { code: 'bad_request', message: 'no such route' } })
  return true
}
