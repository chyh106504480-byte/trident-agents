import type { AgentRow } from './api.js'

/**
 * Whether a session's agent looks able to take a prompt right now.
 *
 * Health is refreshed in the background (T40), so the composer can warn before a
 * send that is bound to fail — a missing CLI or expired credentials — instead of
 * letting the user find out from a failed turn. Unknown is not a failure: no
 * health reading yet, or a runtime that cannot say whether it is logged in, both
 * count as ready, because the reading may simply be stale.
 */
export type AgentReadiness = { ok: true } | { ok: false; reason: string }

const detailLimit = 120

const truncate = (text: string, limit: number): string => {
  // Count code points so an emoji or an astral CJK character is never split.
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit).join('') : text
}

export function agentReadiness(row: AgentRow | null): AgentReadiness {
  const health = row?.health
  if (!row || !health) return { ok: true }
  const label = row.descriptor.label
  if (!health.installed) return { ok: false, reason: `${label}没有安装` }
  if (health.authenticated === false) {
    const detail = health.detail.trim()
    return {
      ok: false,
      reason: detail ? `${label}还没登录：${truncate(detail, detailLimit)}` : `${label}还没登录`,
    }
  }
  return { ok: true }
}
