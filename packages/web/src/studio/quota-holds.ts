import type { QuotaHold } from '@trident/protocol'
import { agentProfiles, formatNewYorkTime, isStudioAgent, studioAgents } from './studio-data.js'

/** Recovery date and time in New York, including daylight saving changes. */
export { formatNewYorkTime } from './studio-data.js'

/** Collision-free identity for each member and model, with null denoting its account. */
export const quotaHoldKey = (agentId: string, model: string | null): string => JSON.stringify([agentId, model])

/** Active holds in roster order, followed by unknown agents alphabetically. */
export const activeQuotaHolds = (
  holds: Readonly<Record<string, QuotaHold>> | readonly QuotaHold[],
  now: number,
): QuotaHold[] => Object.values(holds).filter((hold) => now < hold.until).sort((a, b) => {
  const rank = (id: string): number => isStudioAgent(id) ? studioAgents.indexOf(id) : studioAgents.length
  return rank(a.agentId) - rank(b.agentId) || a.agentId.localeCompare(b.agentId) || (a.model ?? '').localeCompare(b.model ?? '')
})

/** Earliest active expiry for the component's next refresh, or null when none remain. */
export const nextQuotaExpiry = (holds: readonly QuotaHold[], now: number): number | null =>
  holds.reduce<number | null>((earliest, hold) =>
    now < hold.until && (earliest === null || hold.until < earliest) ? hold.until : earliest, null)

const agentName = (id: string): string => isStudioAgent(id) ? agentProfiles[id].name : id

const holdName = (hold: QuotaHold): string => hold.model == null
  ? agentName(hold.agentId) : `${agentName(hold.agentId)}（${hold.model}）`

/** Chinese display text for one account or model hold. */
export const quotaHoldView = (hold: QuotaHold): { agent: string; title: string; when: string; reason: string } => ({
  agent: holdName(hold),
  title: hold.kind === 'wait' ? '额度用完' : '余额不足',
  when: hold.kind === 'wait'
    ? `预计 ${formatNewYorkTime(hold.until)} 恢复（纽约时间）`
    : `充值后解除；最早 ${formatNewYorkTime(hold.until)} 可重试（纽约时间）`,
  reason: hold.reason.trim(),
})

/** Confirmation that explains when manually clearing a hold is appropriate. */
export const quotaHoldConfirm = (hold: QuotaHold): string =>
  `${hold.kind === 'wait' ? '只有换了账号、额度确实恢复时才需要解除。' : '只有充值之后才需要解除。'}确定解除 ${holdName(hold)} 的挂起？`
