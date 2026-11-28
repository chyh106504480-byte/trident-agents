import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { ServerResponse, type IncomingMessage } from 'node:http'
import { test } from 'node:test'
import type { TridentCore } from '@trident/core'
import { createHttpHandler } from './http.js'

const token = 'tok_identity_http_test'
const nonce = 'ab'.repeat(32)
const origin = 'http://localhost:5173'
const handler = createHttpHandler({
  core: { hub: { descriptors: [] } } as unknown as TridentCore,
  token, webDist: null, version: 'test', cwdDefault: '.',
})

async function get(path: string, host = '127.0.0.1:4317', requestOrigin = origin) {
  const req = Object.assign(new EventEmitter(), {
    method: 'GET', url: path, headers: { host, origin: requestOrigin }, socket: { localPort: 4317 },
  }) as unknown as IncomingMessage
  const res = new ServerResponse(req)
  let body = ''
  Object.assign(res, { end(value: string) { body = value } })
  await handler(req, res)
  return { status: res.statusCode, cors: res.getHeader('Access-Control-Allow-Origin'), body }
}

test('hub identity returns only the nonce proof without authentication', { timeout: 3000 }, async () => {
  const reply = await get(`/api/identity?nonce=${nonce}`)
  assert.equal(reply.status, 200)
  const proof = createHmac('sha256', token).update(`trident-identity-v1:${nonce}`).digest('hex')
  assert.deepEqual(JSON.parse(reply.body), { proof })
  assert.equal(reply.body.includes(token), false)
})

test('hub identity rejects missing, malformed and ambiguous nonces', { timeout: 3000 }, async () => {
  for (const query of ['', '?nonce=', '?nonce=ab', `?nonce=${nonce}0`, `?nonce=${nonce.toUpperCase()}`,
    `?nonce=${'g'.repeat(64)}`, `?nonce=${nonce}&nonce=${nonce}`]) {
    const reply = await get(`/api/identity${query}`)
    assert.equal(reply.status, 400, query)
    assert.equal(JSON.parse(reply.body).error.code, 'bad_request')
  }
})

test('hub identity respects the API Host and CORS rules and leaves health protected', { timeout: 3000 }, async () => {
  const path = `/api/identity?nonce=${nonce}`
  const refused = await get(path, 'example.org:4317')
  assert.equal(refused.status, 421)
  assert.equal(refused.cors, undefined)
  assert.deepEqual(JSON.parse(refused.body), { error: { code: 'bad_request', message: 'host not allowed' } })
  assert.equal((await get(path)).cors, origin)
  assert.equal((await get(path, 'localhost:4317', 'https://example.org')).cors, undefined)
  assert.equal((await get('/api/health')).status, 401)
})
