/**
 * 假 Notion 的本地 HTTP 服务器。
 *
 * 用来真跑 `bin/notion-setup.mjs` / `bin/bridge-cli.mjs doctor` 这类「只能走 HTTP」的脚本，
 * 不用把 token 发到外网，也不用改脚本内部实现。
 */

import http from 'node:http'

/**
 * @param {ReturnType<import('./fake-notion.mjs').createFakeNotion>} fake
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void>, requests: object[] }>}
 */
export async function startFakeNotionServer(fake) {
  const server = http.createServer(async (request, response) => {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : undefined
      const result = await fake.fetch(`http://127.0.0.1${request.url}`, {
        method: request.method,
        body,
        headers: request.headers,
      })
      const text = await result.text()
      const headers = {}
      result.headers.forEach((value, key) => {
        headers[key] = value
      })
      response.writeHead(result.status, headers)
      response.end(text)
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ object: 'error', status: 500, code: 'simulator_error', message: String(error && error.message) }))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/v1`,
    port,
    requests: fake.requests,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
      }),
  }
}

export default startFakeNotionServer
