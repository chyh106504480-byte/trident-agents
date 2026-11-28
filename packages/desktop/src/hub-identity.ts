import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

type Adoption = { kind: 'hub'; url: string } | { kind: 'foreign' } | { kind: 'unconfirmed' }

/** Requires proof of token possession before sending an authenticated ping. */
export async function probeHubIdentity(port: number, token: string, signal: AbortSignal): Promise<Adoption> {
  const origin = `http://127.0.0.1:${port}`
  const nonce = randomBytes(32).toString('hex')
  try {
    const identity = await fetch(`${origin}/api/identity?nonce=${nonce}`, { redirect: 'error', signal })
    if (identity.status !== 200) return { kind: 'foreign' }
    const body: unknown = await identity.json()
    if (typeof body !== 'object' || body === null || !('proof' in body)) return { kind: 'foreign' }
    if (typeof body.proof !== 'string' || !/^[0-9a-f]{64}$/u.test(body.proof)) return { kind: 'foreign' }
    const expected = createHmac('sha256', token).update(`trident-identity-v1:${nonce}`).digest()
    if (!timingSafeEqual(expected, Buffer.from(body.proof, 'hex'))) return { kind: 'foreign' }

    signal.throwIfAborted()
    const ping = await fetch(`${origin}/api/ping`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal,
    })
    if (!ping.ok) return { kind: 'foreign' }
    const reply: unknown = await ping.json()
    if (typeof reply !== 'object' || reply === null) return { kind: 'foreign' }
    const looksLikeTrident = 'ok' in reply && reply.ok === true &&
      'version' in reply && typeof reply.version === 'string' &&
      'protocolVersion' in reply && typeof reply.protocolVersion === 'number'
    if (!looksLikeTrident) return { kind: 'foreign' }
    return { kind: 'hub', url: `${origin}/?token=${encodeURIComponent(token)}` }
  } catch (error) {
    const name = typeof error === 'object' && error !== null && 'name' in error ? error.name : undefined
    if (signal.aborted || name === 'TimeoutError' || name === 'AbortError') return { kind: 'unconfirmed' }
    return { kind: 'foreign' }
  }
}
