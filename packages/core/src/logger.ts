/** Log severity used to filter diagnostic output. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

/** Scoped diagnostic writer that keeps protocol stdout clean. */
export interface Logger {
  debug(msg: string, meta?: unknown): void
  info(msg: string, meta?: unknown): void
  warn(msg: string, meta?: unknown): void
  error(msg: string, meta?: unknown): void
  child(scope: string): Logger
}

const LEVELS: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
}

const defaultSink = (line: string): void => {
  process.stderr.write(`${line}\n`)
}

const logLevel = (): LogLevel => {
  const value = process.env.TRIDENT_LOG
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error'
    ? value
    : 'info'
}

const safeStringify = (value: unknown): string => {
  try {
    const seen = new WeakSet<object>()
    const json = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'bigint') return item.toString()
      if (typeof item === 'object' && item !== null) {
        if (seen.has(item)) return '[Circular]'
        seen.add(item)
      }
      return item
    })
    return json ?? '[unserializable]'
  } catch {
    return '[unserializable]'
  }
}

const createScopedLogger = (
  scope: string,
  sink: (line: string) => void,
  threshold: LogLevel,
): Logger => {
  const write = (level: LogLevel, msg: string, meta?: unknown): void => {
    if (LEVELS[level] < LEVELS[threshold]) return

    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`
    sink(meta === undefined ? line : `${line} ${safeStringify(meta)}`)
  }

  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta),
    child: (childScope) => createScopedLogger(`${scope}:${childScope}`, sink, threshold),
  }
}

/** Writes to stderr only — stdout belongs to whatever protocol the process speaks. */
export function createLogger(scope: string, sink: (line: string) => void = defaultSink): Logger {
  return createScopedLogger(scope, sink, logLevel())
}
