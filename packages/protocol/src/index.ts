/**
 * Public surface of `@trident/protocol` — types only, plus two tiny runtime
 * helpers. This package must stay dependency-free: everything else imports it.
 *
 * @module @trident/protocol
 */
export * from './types.js'
export * from './errors.js'
export * from './ids.js'

/** Default loopback port for the Trident hub. */
export const DEFAULT_PORT = 4317
/**
 * Protocol revision carried in `GET /api/health`. 2 added the organisation and
 * task routes, so a client that needs them can tell an older hub from a broken one.
 */
export const PROTOCOL_VERSION = 2
/** Request header naming the calling agent. Its absence means the owner. */
export const CALLER_HEADER = 'x-trident-caller'
/** The org chart and task settings, at the root of each project. */
export const ORG_FILE = 'trident.org.json'
