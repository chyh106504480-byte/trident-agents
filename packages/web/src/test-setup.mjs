import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { registerHooks } from 'node:module'

class MemoryStorage {
  #values = new Map()

  getItem(key) {
    return this.#values.get(key) ?? null
  }

  setItem(key, value) {
    this.#values.set(key, String(value))
  }

  removeItem(key) {
    this.#values.delete(key)
  }

  clear() {
    this.#values.clear()
  }
}

const localStorage = new MemoryStorage()
globalThis.window = {
  __TRIDENT__: { token: 'test-token', port: 4312 },
  localStorage,
  location: {
    protocol: 'http:',
    hostname: 'localhost',
    origin: 'http://localhost:4312',
    href: 'http://localhost:4312/',
  },
  focus() {},
}
globalThis.document = {
  hidden: false,
  hasFocus: () => true,
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith('.') || !context.parentURL?.startsWith('file:')) {
      return nextResolve(specifier, context)
    }

    const sourceSpecifier = specifier.endsWith('.js')
      ? `${specifier.slice(0, -3)}.ts`
      : specifier.endsWith('.ts') || specifier.endsWith('.tsx')
        ? specifier
        : `${specifier}.ts`
    const candidate = new URL(sourceSpecifier, context.parentURL)
    if (existsSync(fileURLToPath(candidate))) {
      return { url: candidate.href, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
