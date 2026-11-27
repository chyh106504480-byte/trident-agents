import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError, api } from './api.ts'

type FetchCall = { url: string; init: RequestInit }

const withFetch = async (
  response: () => Response,
  run: (calls: FetchCall[]) => Promise<void>,
): Promise<void> => {
  const previous = globalThis.fetch
  const calls: FetchCall[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} })
    return response()
  }) as typeof fetch
  try {
    await run(calls)
  } finally {
    globalThis.fetch = previous
  }
}

const method = (call: FetchCall): string => call.init.method ?? 'GET'

test('quotaHolds sends GET to the quota holds route', async () => {
  await withFetch(
    () => new Response(JSON.stringify([])),
    async (calls) => {
      assert.deepEqual(await api.quotaHolds(), [])
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, 'http://localhost:4312/api/quota-holds')
      assert.equal(method(calls[0]), 'GET')
      assert.equal(new Headers(calls[0].init.headers).has('x-trident-caller'), false)
    },
  )
})

test('clearQuotaHold DELETEs an encoded agent id and returns undefined for 204', async () => {
  await withFetch(
    () => new Response(null, { status: 204 }),
    async (calls) => {
      assert.equal(await api.clearQuotaHold('agent/a b?额度#'), undefined)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, `http://localhost:4312/api/quota-holds/${encodeURIComponent('agent/a b?额度#')}`)
      assert.equal(method(calls[0]), 'DELETE')
      assert.equal(new Headers(calls[0].init.headers).has('x-trident-caller'), false)
    },
  )
})

test('getOrg sends its project as a GET query parameter', async () => {
  await withFetch(
    () => new Response(JSON.stringify({ project: '/work/a & b' })),
    async (calls) => {
      await api.getOrg('/work/a & b')
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, 'http://localhost:4312/api/org?project=%2Fwork%2Fa+%26+b')
      assert.equal(method(calls[0]), 'GET')
    },
  )
})

test('setEffort POSTs the selected effort to the session route', async () => {
  await withFetch(
    () => new Response(null, { status: 204 }),
    async (calls) => {
      await api.setEffort('ses/a b', 'high')
      assert.equal(calls[0].url, 'http://localhost:4312/api/sessions/ses%2Fa%20b/effort')
      assert.equal(method(calls[0]), 'POST')
      assert.equal(calls[0].init.body, JSON.stringify({ effort: 'high' }))
    },
  )
})

test('listTasks repeats each status and includes every supplied filter', async () => {
  await withFetch(
    () => new Response(JSON.stringify([])),
    async (calls) => {
      await api.listTasks({
        project: '/work/a & b',
        status: ['queued', 'needs_attention'],
        assignee: 'codex',
        limit: 25,
      })
      assert.equal(calls[0].url, 'http://localhost:4312/api/tasks?project=%2Fwork%2Fa+%26+b&status=queued&status=needs_attention&assignee=codex&limit=25')
      assert.equal(method(calls[0]), 'GET')
    },
  )
})

test('getTask encodes its id and turns API failures into ApiError', async () => {
  await withFetch(
    () => new Response(JSON.stringify({ error: { code: 'task_not_found', message: '任务不存在' } }), { status: 404 }),
    async (calls) => {
      await assert.rejects(api.getTask('tsk/a b'), (error: unknown) =>
        error instanceof ApiError && error.code === 'task_not_found' && error.message === '任务不存在')
      assert.equal(calls[0].url, 'http://localhost:4312/api/tasks/tsk%2Fa%20b')
      assert.equal(method(calls[0]), 'GET')
    },
  )
})

test('getTaskDiff returns plain text from its GET route', async () => {
  await withFetch(
    () => new Response('diff --git a/a b/a\n+line\n', { headers: { 'Content-Type': 'text/x-diff' } }),
    async (calls) => {
      assert.equal(await api.getTaskDiff('tsk_diff'), 'diff --git a/a b/a\n+line\n')
      assert.equal(calls[0].url, 'http://localhost:4312/api/tasks/tsk_diff/diff')
      assert.equal(method(calls[0]), 'GET')
    },
  )
})

test('decideTask POSTs its decision body without a timeout signal', async () => {
  const decision = { action: 'accept' as const, apply: false }
  await withFetch(
    () => new Response(JSON.stringify({ id: 'tsk_decide' })),
    async (calls) => {
      await api.decideTask('tsk_decide', decision)
      assert.equal(calls[0].url, 'http://localhost:4312/api/tasks/tsk_decide/decision')
      assert.equal(method(calls[0]), 'POST')
      assert.equal(calls[0].init.body, JSON.stringify(decision))
      assert.equal(calls[0].init.headers instanceof Headers, true)
      assert.equal((calls[0].init.headers as Headers).get('Content-Type'), 'application/json')
      assert.equal(calls[0].init.signal, undefined)
    },
  )
})


test('listTasks serializes parent id, null and omission without changing other filters', async () => {
  await withFetch(() => new Response('[]'), async (calls) => {
    await api.listTasks({ parent: 'lead/a & b', status: ['waiting'], limit: 0 })
    await api.listTasks({ parent: null })
    await api.listTasks({ parent: undefined })
    await api.listTasks()
    assert.equal(calls[0].url, 'http://localhost:4312/api/tasks?status=waiting&parent=lead%2Fa+%26+b&limit=0')
    assert.equal(calls[1].url, 'http://localhost:4312/api/tasks?parent=none')
    assert.equal(calls[2].url, 'http://localhost:4312/api/tasks')
    assert.equal(calls[3].url, calls[2].url)
  })
})


test('getTask combines caller cancellation with the existing request timeout', async () => {
  const controller = new AbortController()
  await withFetch(() => new Response(JSON.stringify({ id: 'lead', steps: [], subtasks: [] })), async (calls) => {
    const detail = await api.getTask('lead', controller.signal)
    assert.deepEqual(detail.subtasks, [])
    assert.equal(calls[0].init.signal?.aborted, false)
    controller.abort()
    assert.equal(calls[0].init.signal?.aborted, true)
  })
})

test('clearQuotaHold distinguishes one model, the account and every member hold', async () => {
  await withFetch(() => new Response(null, { status: 204 }), async (calls) => {
    await api.clearQuotaHold('agy', 'model/a + b')
    await api.clearQuotaHold('agy', null)
    await api.clearQuotaHold('agy')
    assert.deepEqual(calls.map((call) => new URL(call.url).search), ['?model=model%2Fa+%2B+b', '?model=', ''])
    assert.ok(calls.every((call) => method(call) === 'DELETE'))
  })
})

test('prompt omits images for text-only sends and includes raw base64 images when supplied', async () => {
  await withFetch(
    () => new Response(JSON.stringify({ promptId: 'prm_1' }), { status: 202 }),
    async (calls) => {
      await api.prompt('ses_1', '只发文字')
      await api.prompt('ses_1', '空数组也只发文字', [])
      await api.prompt('ses_1', '', [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }])
      await api.prompt('ses_1', '带图提问', [
        { mimeType: 'image/jpeg', data: '/9j/4AAQ' },
        { mimeType: 'image/webp', data: 'UklGRg==' },
      ])

      assert.equal(calls.length, 4)
      assert.equal(calls[0].url, 'http://localhost:4312/api/sessions/ses_1/prompt')
      assert.equal(method(calls[0]), 'POST')
      assert.equal(calls[0].init.body, JSON.stringify({ text: '只发文字' }))
      assert.equal(calls[1].init.body, JSON.stringify({ text: '空数组也只发文字' }))
      assert.equal(
        calls[2].init.body,
        JSON.stringify({ text: '', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }] }),
      )
      assert.equal(
        calls[3].init.body,
        JSON.stringify({
          text: '带图提问',
          images: [
            { mimeType: 'image/jpeg', data: '/9j/4AAQ' },
            { mimeType: 'image/webp', data: 'UklGRg==' },
          ],
        }),
      )
    },
  )
})
