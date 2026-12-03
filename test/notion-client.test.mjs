/**
 * notion-client 单元测试：全部用注入的 fakeFetch，不打真实网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createNotionClient } from '../lib/notion-client.mjs'

const TOKEN = 'secret_test_token_123'

function makeResponse(status, body, headers = {}) {
  const map = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get(name) {
        const key = String(name).toLowerCase()
        return map.has(key) ? map.get(key) : null
      },
    },
    async text() {
      return text
    },
  }
}

function abortableNeverResolves(init) {
  return new Promise((resolve, reject) => {
    const signal = init.signal
    const fail = () => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      reject(error)
    }
    if (signal && signal.aborted) {
      fail()
      return
    }
    if (signal) signal.addEventListener('abort', fail, { once: true })
  })
}

test('请求头带 Authorization / Notion-Version / Content-Type', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return makeResponse(200, { object: 'user', id: 'bot-1', name: 'Bridge Bot' })
  }
  const client = createNotionClient({ token: TOKEN, fetchImpl: fakeFetch })
  const me = await client.retrieveBotUser()

  assert.equal(me.id, 'bot-1')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.notion.com/v1/users/me')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].init.headers['Notion-Version'], '2022-06-28')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json')
})

test('自定义 baseUrl / notionVersion，写请求携带 JSON body', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return makeResponse(200, { object: 'comment', id: 'c1' })
  }
  const client = createNotionClient({
    token: TOKEN,
    baseUrl: 'https://notion.example.test/v9/',
    notionVersion: '2026-03-11',
    fetchImpl: fakeFetch,
  })
  await client.createComment({ parent: { page_id: 'p1' }, rich_text: [{ type: 'text', text: { content: 'hi' } }] })

  assert.equal(calls[0].url, 'https://notion.example.test/v9/comments')
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.headers['Notion-Version'], '2026-03-11')
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    parent: { page_id: 'p1' },
    rich_text: [{ type: 'text', text: { content: 'hi' } }],
  })
})

test('401 → AUTH_FAILED，消息与 detail 不包含 token', async () => {
  const logs = []
  const client = createNotionClient({
    token: TOKEN,
    logger: (line) => logs.push(String(line)),
    fetchImpl: async () =>
      makeResponse(401, { object: 'error', status: 401, code: 'unauthorized', message: 'API token is invalid.' }),
  })
  await assert.rejects(
    () => client.retrieveBotUser(),
    (error) => {
      assert.equal(error.code, 'AUTH_FAILED')
      assert.equal(error.retryable, false)
      assert.match(error.message, /token 无效/)
      assert.match(error.message, /integration/)
      assert.equal(error.message.includes(TOKEN), false)
      assert.equal(JSON.stringify(error.detail || {}).includes(TOKEN), false)
      return true
    },
  )
  assert.equal(logs.join('\n').includes(TOKEN), false)
})

test('404 → NOT_FOUND；400 → INVALID_ARGUMENT 带 Notion 的 code/message', async () => {
  const notFound = createNotionClient({
    token: TOKEN,
    fetchImpl: async () => makeResponse(404, { object: 'error', code: 'object_not_found', message: 'Not found' }),
  })
  await assert.rejects(
    () => notFound.retrievePage('page-1'),
    (error) => {
      assert.equal(error.code, 'NOT_FOUND')
      assert.equal(error.detail.status, 404)
      assert.match(error.message, /不存在/)
      return true
    },
  )

  const invalid = createNotionClient({
    token: TOKEN,
    fetchImpl: async () =>
      makeResponse(400, { object: 'error', code: 'validation_error', message: 'Title is not valid' }),
  })
  await assert.rejects(
    () => invalid.createPage({}),
    (error) => {
      assert.equal(error.code, 'INVALID_ARGUMENT')
      assert.equal(error.detail.code, 'validation_error')
      assert.match(error.message, /validation_error/)
      assert.match(error.message, /Title is not valid/)
      return true
    },
  )
})

test('429 带 Retry-After：遵守响应头等待后重试成功', async () => {
  let calls = 0
  const slept = []
  const fakeFetch = async () => {
    calls += 1
    if (calls === 1) return makeResponse(429, { object: 'error', code: 'rate_limited' }, { 'retry-after': '1' })
    return makeResponse(200, { results: [], has_more: false, next_cursor: null })
  }
  const client = createNotionClient({
    token: TOKEN,
    fetchImpl: fakeFetch,
    maxRetries: 2,
    retryDelayMs: 9999, // 应被 Retry-After 覆盖
    sleepImpl: async (ms) => {
      slept.push(ms)
    },
  })
  const result = await client.queryDatabase('db-1', {})
  assert.deepEqual(result.results, [])
  assert.equal(calls, 2)
  assert.equal(slept.length, 1)
  // 1s ±20% 抖动
  assert.ok(slept[0] >= 800 && slept[0] <= 1200, `等待时间应在 800~1200ms，实际 ${slept[0]}`)
})

test('429 没有 Retry-After 时用 retryDelayMs + 抖动', async () => {
  let calls = 0
  const slept = []
  const client = createNotionClient({
    token: TOKEN,
    maxRetries: 1,
    retryDelayMs: 100,
    sleepImpl: async (ms) => slept.push(ms),
    fetchImpl: async () => {
      calls += 1
      if (calls === 1) return makeResponse(429, { object: 'error', code: 'rate_limited' })
      return makeResponse(200, { ok: true })
    },
  })
  await client.retrieveBotUser()
  assert.equal(calls, 2)
  assert.equal(slept.length, 1)
  assert.ok(slept[0] >= 80 && slept[0] <= 120, `等待时间应在 80~120ms，实际 ${slept[0]}`)
})

test('超时 → NETWORK（retryable），不重试时只发一次请求', async () => {
  let calls = 0
  const client = createNotionClient({
    token: TOKEN,
    timeoutMs: 20,
    maxRetries: 0,
    sleepImpl: async () => {},
    fetchImpl: (url, init) => {
      calls += 1
      return abortableNeverResolves(init)
    },
  })
  await assert.rejects(
    () => client.retrieveBotUser(),
    (error) => {
      assert.equal(error.code, 'NETWORK')
      assert.equal(error.retryable, true)
      assert.match(error.message, /超时/)
      return true
    },
  )
  assert.equal(calls, 1)
})

test('调用方 signal 生效：取消 → NETWORK（不可重试）', async () => {
  const controller = new AbortController()
  const client = createNotionClient({
    token: TOKEN,
    timeoutMs: 5000,
    maxRetries: 0,
    fetchImpl: (url, init) => {
      setTimeout(() => controller.abort(), 5)
      return abortableNeverResolves(init)
    },
  })
  await assert.rejects(
    () => client.request('GET', '/users/me', { signal: controller.signal }),
    (error) => {
      assert.equal(error.code, 'NETWORK')
      assert.equal(error.retryable, false)
      assert.match(error.message, /取消/)
      return true
    },
  )
})

test('5xx → SERVER，重试次数用尽后抛出', async () => {
  let calls = 0
  const slept = []
  const client = createNotionClient({
    token: TOKEN,
    maxRetries: 2,
    retryDelayMs: 5,
    sleepImpl: async (ms) => slept.push(ms),
    fetchImpl: async () => {
      calls += 1
      return makeResponse(500, { object: 'error', code: 'internal_server_error', message: 'boom' })
    },
  })
  await assert.rejects(
    () => client.retrieveDatabase('db-1'),
    (error) => {
      assert.equal(error.code, 'SERVER')
      assert.equal(error.retryable, true)
      assert.equal(error.detail.status, 500)
      return true
    },
  )
  assert.equal(calls, 3) // 首次 + 2 次重试
  assert.equal(slept.length, 2)
})

test('request 的 retries 选项可覆盖默认重试次数', async () => {
  let calls = 0
  const client = createNotionClient({
    token: TOKEN,
    maxRetries: 5,
    retryDelayMs: 1,
    sleepImpl: async () => {},
    fetchImpl: async () => {
      calls += 1
      return makeResponse(503, { object: 'error', code: 'service_unavailable' })
    },
  })
  await assert.rejects(() => client.request('GET', '/users/me', { retries: 0 }), (error) => {
    assert.equal(error.code, 'SERVER')
    return true
  })
  assert.equal(calls, 1)
})

test('分页：两页 has_more/next_cursor 合并正确', async () => {
  const bodies = []
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body)
    bodies.push(body)
    if (!body.start_cursor) {
      return makeResponse(200, { object: 'list', results: [{ id: 'p1' }, { id: 'p2' }], has_more: true, next_cursor: 'cursor-2' })
    }
    return makeResponse(200, { object: 'list', results: [{ id: 'p3' }], has_more: false, next_cursor: null })
  }
  const client = createNotionClient({ token: TOKEN, fetchImpl: fakeFetch })
  const pages = await client.queryAllDatabasePages('db-1', { page_size: 2 })
  assert.deepEqual(
    pages.map((page) => page.id),
    ['p1', 'p2', 'p3'],
  )
  assert.equal(bodies.length, 2)
  assert.equal(bodies[1].start_cursor, 'cursor-2')
})

test('分页有页数上限，死循环会停下', async () => {
  let calls = 0
  const logs = []
  const client = createNotionClient({
    token: TOKEN,
    logger: (line) => logs.push(String(line)),
    fetchImpl: async () => {
      calls += 1
      return makeResponse(200, { object: 'list', results: [{ id: `p${calls}` }], has_more: true, next_cursor: `c${calls}` })
    },
  })
  const pages = await client.queryAllDatabasePages('db-1', {}, { maxPages: 3 })
  assert.equal(pages.length, 3)
  assert.equal(calls, 3)
  assert.match(logs.join('\n'), /页数上限/)
})

test('日志与错误消息脱敏：token 不会出现在任何输出里', async () => {
  const logs = []
  const client = createNotionClient({
    token: TOKEN,
    maxRetries: 1,
    retryDelayMs: 1,
    sleepImpl: async () => {},
    logger: (line) => logs.push(String(line)),
    fetchImpl: async () => {
      throw new Error(`connect ECONNREFUSED (token=${TOKEN})`)
    },
  })
  await assert.rejects(
    () => client.retrieveBotUser(),
    (error) => {
      assert.equal(error.code, 'NETWORK')
      assert.equal(error.message.includes(TOKEN), false)
      assert.equal(JSON.stringify(error.detail || {}).includes(TOKEN), false)
      return true
    },
  )
  const allLogs = logs.join('\n')
  assert.equal(allLogs.includes(TOKEN), false)
  assert.match(allLogs, /Bearer \*\*\*/)
})

test('响应体不是 JSON → CONTRACT_INVALID', async () => {
  const client = createNotionClient({
    token: TOKEN,
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: { get: () => null },
      async text() {
        return '<html>oops</html>'
      },
    }),
  })
  await assert.rejects(() => client.retrievePage('p1'), (error) => {
    assert.equal(error.code, 'CONTRACT_INVALID')
    return true
  })
})

test('列表方法参数有基本校验', async () => {
  const client = createNotionClient({ token: TOKEN, fetchImpl: async () => makeResponse(200, {}) })
  // 参数校验是同步抛出的，用 assert.throws
  assert.throws(
    () => client.retrievePage(''),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
  assert.throws(
    () => client.queryDatabase('', {}),
    (error) => error.code === 'INVALID_ARGUMENT',
  )
})
