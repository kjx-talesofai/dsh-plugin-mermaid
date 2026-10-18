/**
 * The harness server: mimics the two URLs the browser half expects, so the
 * harness exercises the real code paths rather than a test-only variant.
 *
 *   /                     → tests/harness.html
 *   /client.js            → the shipped browser half
 *   /api/mermaid.asset.js → the Mermaid build the Host half serves
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const HARNESS = fileURLToPath(new URL('./harness.html', import.meta.url))
const CLIENT = fileURLToPath(new URL('../client.js', import.meta.url))
const RUNTIME = fileURLToPath(new URL('../node_modules/mermaid/dist/mermaid.min.js', import.meta.url))

/** @returns {Promise<{url: string, close: () => Promise<void>}>} */
export function startServer() {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const route =
      path === '/' || path === '/harness.html'
        ? { file: HARNESS, type: 'text/html; charset=utf-8' }
        : path === '/client.js'
          ? { file: CLIENT, type: 'text/javascript; charset=utf-8' }
          : path === '/api/mermaid.asset.js'
            ? { file: RUNTIME, type: 'text/javascript; charset=utf-8' }
            : null

    if (route === null) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    try {
      const body = await readFile(route.file)
      res.writeHead(200, { 'content-type': route.type, 'content-length': String(body.length) })
      res.end(body)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(String(error?.message ?? error))
    }
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({
        url: `http://127.0.0.1:${port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}
