import type { ModelOption } from '@trident/protocol'

/**
 * Per-agent defaults for the new-session form.
 *
 * Someone who always opens a given agent in the same project, or always picks
 * the same model for it, should not have to re-enter either every time. The last
 * successful create is remembered per agent in localStorage; everything here is
 * pure apart from the storage access, which never throws — a blocked or corrupt
 * store simply reads as "nothing remembered".
 */

export type NewSessionDefaults = { cwd: string; model: string }

const storageKey = 'trident-new-session-defaults'

const isDefaults = (value: unknown): value is NewSessionDefaults =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { cwd?: unknown }).cwd === 'string' &&
  typeof (value as { model?: unknown }).model === 'string'

/** Every agent's remembered defaults; entries whose fields do not line up are dropped. */
export function readNewSessionDefaults(): Record<string, NewSessionDefaults> {
  try {
    const stored = window.localStorage.getItem(storageKey)
    if (!stored) return {}
    const parsed: unknown = JSON.parse(stored)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const valid: Record<string, NewSessionDefaults> = {}
    for (const [agentId, value] of Object.entries(parsed)) {
      if (isDefaults(value)) valid[agentId] = { cwd: value.cwd, model: value.model }
    }
    return valid
  } catch {
    return {}
  }
}

/** Remember what a successful create used for this agent. */
export function rememberNewSessionDefaults(agentId: string, defaults: NewSessionDefaults): void {
  const next = readNewSessionDefaults()
  next[agentId] = { cwd: defaults.cwd, model: defaults.model }
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(next))
  } catch {
    // Storage is blocked: the form just falls back to its usual defaults next time.
  }
}

/**
 * Choose what the form opens with. The remembered directory wins over the
 * most common one and the hub's default; a remembered model is only used while
 * the agent still offers it, otherwise the agent's default model applies.
 */
export function pickNewSessionDefaults(input: {
  remembered: NewSessionDefaults | null
  commonCwd: string
  cwdDefault: string
  modelOptions: ModelOption[]
  defaultModel: string | null
}): NewSessionDefaults {
  const { remembered, commonCwd, cwdDefault, modelOptions, defaultModel } = input
  const cwd = remembered?.cwd || commonCwd || cwdDefault
  const rememberedModelOffered =
    remembered !== null && modelOptions.some((option) => option.value === remembered.model)
  const model = rememberedModelOffered
    ? remembered.model
    : (defaultModel ?? modelOptions[0]?.value ?? '')
  return { cwd, model }
}

/** The models a remembered choice is checked against: what the agent advertises, when it says. */
export function offeredModels(
  advertised: ModelOption[] | null | undefined,
  known: ModelOption[],
): ModelOption[] {
  return advertised && advertised.length > 0 ? advertised : known
}
