/**
 * Identifier minting. Prefixed ids keep logs and URLs self-describing.
 *
 * @module @trident/protocol/ids
 */
import { randomBytes } from 'node:crypto'

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')

/** `ses_<12 hex>` — a Trident session, independent of any agent-side id. */
export const newSessionId = (): string => `ses_${hex(6)}`
/** `prm_<12 hex>` — one prompt turn inside a session. */
export const newPromptId = (): string => `prm_${hex(6)}`
/** `run_<12 hex>` — one pipeline run. */
export const newRunId = (): string => `run_${hex(6)}`
/** `tsk_<12 hex>` — one delegated task. */
export const newTaskId = (): string => `tsk_${hex(6)}`
/** `req_<12 hex>` — one outstanding permission request. */
export const newRequestId = (): string => `req_${hex(6)}`
/** `tok_<64 hex>` — the loopback bearer token minted at server boot. */
export const newAuthToken = (): string => `tok_${hex(32)}`
