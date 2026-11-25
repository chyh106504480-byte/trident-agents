import type { EffortOption, ModelOption } from '@trident/protocol'

/** The six looks of the avatar, lowest to highest: 普通 认真 博学 灵感 睿智 至高. */
export const stageNames = ['普通', '认真', '博学', '灵感', '睿智', '至高'] as const

/** Highest stage index. */
export const topStage = stageNames.length - 1

/** Track colour per stage (the end of the fill gradient and the name colour). */
export const stageTints = ['#7fa6e6', '#7fa6e6', '#6fa8d8', '#8f8be0', '#7b6fe0', '#e0b13a'] as const

/** Employees drawn as a six-pose anime sheet for the slider; everyone else keeps the plain avatar. */
export const sheetAgents = ['claude', 'codex', 'agy'] as const

/** An employee with a drawn effort sheet. */
export type SheetAgent = (typeof sheetAgents)[number]

/** Whether this employee has a drawn effort sheet. */
export const hasEffortSheet = (agent: string): agent is SheetAgent => (sheetAgents as readonly string[]).includes(agent)

// Taken from each drawing's own palette (hair, horns, ears), so the track never clashes with the character.
const sheetTones: Record<SheetAgent, readonly string[]> = {
  claude: ['#c48865', '#c48561', '#c67751', '#b76d52', '#aa7657', '#ca983e'],
  codex: ['#a79bc7', '#a599ca', '#9d90c3', '#937bb9', '#8972b0', '#9f76bb'],
  agy: ['#93b5d7', '#85b2d9', '#779ed0', '#748fc8', '#8187c4', '#a68cbe'],
}

/** Accent colour of a stage for this employee: her own tones when drawn, the shared ramp otherwise. */
export const stageTone = (agent: string, stage: number): string => {
  const tones = hasEffortSheet(agent) ? sheetTones[agent] : stageTints
  return tones[Math.min(Math.max(Math.round(stage), 0), topStage)]
}

/** Next look on the way from `pose` to `target`: the character passes through every look in between. */
export const stepPose = (pose: number, target: number): number => (pose === target ? pose : pose + Math.sign(target - pose))

const effortTexts: Record<string, [string, string]> = {
  default: ['默认', '由员工自己决定'],
  low: ['低', '响应更快、更省'],
  medium: ['中', '速度与深度均衡'],
  high: ['高', '适合需要深入推理的任务'],
  xhigh: ['极高', '更深的推理，耗时更长'],
  max: ['最大', '最深的推理'],
  ultra: ['超强', '最深推理，并自动拆分委派任务'],
}

/**
 * Chinese name and description for an effort level, looked up by value: the adapters report
 * English names, and the whole interface speaks Chinese. Values the table does not know fall
 * back to whatever the agent sent.
 */
export const effortText = (option: Pick<EffortOption, 'value' | 'name' | 'description'>): { name: string; description: string } => {
  const known = effortTexts[option.value]
  return known
    ? { name: known[0], description: known[1] }
    : { name: option.name, description: option.description ?? '' }
}

/** The 「default」 option means "let the agent decide"; it never counts as a level. */
const isDefault = (option: Pick<EffortOption, 'value'>): boolean => option.value === 'default'

/**
 * Which look a level gets. The levels an agent really offers (not 「default」) are spread over the
 * six stages: the lowest is always 普通 and the highest always 至高. A lone level stays 普通, since
 * it is both the lowest and the highest and claiming 至高 would be a boast.
 */
export const stageOf = (values: readonly string[], value: string | null): number => {
  if (value === null || value === 'default') return 0
  const real = values.filter((v) => v !== 'default')
  const k = real.indexOf(value)
  if (k < 0 || real.length < 2) return 0
  return Math.round((k * topStage) / (real.length - 1))
}

/**
 * Efforts offered for the model in use: the agent's list minus any level tied to other models.
 * Nothing reported (null/empty) means no section at all; a level tied to models is dropped when
 * the current model is unknown, because offering it could send the hub an invalid pair.
 */
export const effortChoices = (efforts: readonly EffortOption[] | null | undefined, model: string | null | undefined): EffortOption[] =>
  (efforts ?? []).filter((e) => e.models === undefined || (model != null && e.models.includes(model)))

/** One stop on the slider. `value` is null for the inert 「默认」 start. */
export type EffortSlot = {
  value: string | null
  name: string
  description: string
  stage: number
  /** The leading 「默认」 stop for agents with no `default` level: shown, never selectable. */
  virtual: boolean
}

/**
 * Stops of the slider. An agent without a `default` level still starts at a dim 「默认」 stop,
 * because a session begins with no effort set and the hub cannot go back to that once a level
 * is chosen (`setEffort` only takes strings): the stop is shown so the thumb has somewhere
 * honest to rest, and stays unselectable.
 */
export const effortSlots = (options: readonly EffortOption[]): EffortSlot[] => {
  if (options.length === 0) return []
  const values = options.map((o) => o.value)
  const slots: EffortSlot[] = options.map((o) => ({
    value: o.value,
    ...effortText(o),
    stage: stageOf(values, o.value),
    virtual: false,
  }))
  if (!options.some(isDefault)) {
    slots.unshift({ value: null, name: '默认', description: '由员工自己决定', stage: 0, virtual: true })
  }
  return slots
}

/** Slot index holding the session's effort; null selects 「default」 when offered, else the virtual start. */
export const slotIndexOf = (slots: readonly EffortSlot[], effort: string | null | undefined): number => {
  if (slots.length === 0) return -1
  const hit = effort ? slots.findIndex((s) => s.value === effort) : -1
  if (hit >= 0) return hit
  const fallback = slots.findIndex((s) => s.virtual || s.value === 'default')
  return fallback >= 0 ? fallback : 0
}

/** Nearest selectable slot for a position along the track (0..1); the virtual start is skipped. */
export const snapSlot = (slots: readonly EffortSlot[], t: number): number => {
  if (slots.length === 0) return -1
  const raw = Math.round(Math.min(1, Math.max(0, t)) * (slots.length - 1))
  const first = slots[0].virtual ? 1 : 0
  return Math.min(slots.length - 1, Math.max(first, raw))
}

/** Where a slot sits along the track, in percent. */
export const slotPercent = (index: number, count: number): number => (count <= 1 ? 0 : (index / (count - 1)) * 100)

/** Step the thumb by keyboard, staying on selectable slots. */
export const stepSlot = (slots: readonly EffortSlot[], from: number, delta: number | 'start' | 'end'): number => {
  const first = slots[0]?.virtual ? 1 : 0
  const last = slots.length - 1
  if (delta === 'start') return first
  if (delta === 'end') return last
  return Math.min(last, Math.max(first, from + delta))
}

/** Pill text: 「模型名」 alone, or 「模型名 · 强度名」 once an effort is set. */
export const pillLabel = (modelName: string, effortName: string | null): string =>
  effortName ? `${modelName} · ${effortName}` : modelName

/** Name of the session's effort among the agent's levels, or null when none is set / it is unknown. */
export const effortNameOf = (efforts: readonly EffortOption[] | null | undefined, effort: string | null | undefined): string | null =>
  {
  const hit = effort ? (efforts ?? []).find((e) => e.value === effort) : undefined
  return hit ? effortText(hit).name : null
}

/** A run of models under one heading (null heading = ungrouped, shown flat). */
export type ModelSection = { group: string | null; items: ModelOption[] }

/**
 * Split models into sections by `group`, in order of first appearance, each keeping its own order.
 * Headings only make sense when there is something to tell apart: with fewer than two distinct
 * groups (DeepSeek tags all three models `deepseek-official`) the list stays flat and untitled.
 */
export const groupModels = (choices: readonly ModelOption[]): ModelSection[] => {
  if (choices.length === 0) return []
  const distinct = new Set(choices.map((o) => o.group?.trim()).filter((g): g is string => !!g))
  if (distinct.size < 2) return [{ group: null, items: [...choices] }]
  const sections: ModelSection[] = []
  for (const option of choices) {
    const group = option.group?.trim() || null
    let section = sections.find((s) => s.group === group)
    if (!section) {
      section = { group, items: [] }
      sections.push(section)
    }
    section.items.push(option)
  }
  return sections
}
