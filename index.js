/**
 * Mermaid — Host half.
 *
 * The whole feature lives in the browser: Mermaid needs a real DOM to measure
 * text, so it cannot run here. What the Host owns is the runtime's delivery —
 * one authenticated route that hands the browser the `mermaid.min.js` build that
 * this package already depends on.
 *
 *   GET /api/mermaid.asset.js
 *
 * Why a route and not a CDN: the page loads a 2.9 MB script, and the only
 * acceptable answer to "where does it come from" is "the copy the profile
 * installed". A CDN would also mean the diagram renderer changes without the
 * plugin changing, which is the same failure as an unpinned dependency with a
 * nicer error message.
 *
 * Why not inline it in `client.js`: that bundle is fetched on *every* page load,
 * before any diagram exists. Here the browser asks for it the first time it sees
 * a ```mermaid block.
 *
 * The route is fenced with `connection.admit`, exactly like the rest of the
 * Web UI's API surface: same-origin, authenticated, nothing new exposed.
 *
 * @module dsh-plugin-mermaid
 */

import { readFile, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

/** Hard dependencies: the route and its admit fence. */
export const inject = ['webServer', 'connection']

/** Asset route. Mirrors `ASSET_URL` in client.js. */
const ASSET_PATH = '/api/mermaid.asset.js'

/**
 * The Mermaid UMD build from this package's own dependency tree. `files` in
 * package.json ships no `node_modules`; an installation resolves the dependency
 * from `dependencies`, and a linked checkout keeps it beside the manifest.
 */
const ASSET_FILE = fileURLToPath(new URL('./node_modules/mermaid/dist/mermaid.min.js', import.meta.url))

/**
 * @param ctx - host context carrying `webServer` and `connection`.
 */
export function apply(ctx) {
  /**
   * Read the asset once and reuse it until the file changes on disk. A profile
   * upgrade swaps the file under a running process, and the `stat` key catches
   * that without a restart.
   */
  let cached = null

  async function load() {
    const info = await stat(ASSET_FILE)
    const key = `${info.mtimeMs}:${info.size}`
    if (cached !== null && cached.key === key) return cached
    const body = await readFile(ASSET_FILE)
    cached = { key, body, etag: `"mermaid-${info.size}-${Math.round(info.mtimeMs)}"` }
    return cached
  }

  function admitted(req) {
    const connection = ctx.get('connection') ?? ctx.connection
    if (typeof connection?.admit === 'function') {
      let admission
      try {
        admission = connection.admit(req)
      } catch {
        return 503
      }
      if (admission !== null && typeof admission === 'object' && typeof admission.then === 'function') return 503
      if (admission === undefined || admission === null || typeof admission !== 'object') return 503
      if (!('rejection' in admission)) return null
      return typeof admission.rejection === 'number' ? admission.rejection : 403
    }
    return 503
  }

  function plain(res, status, text) {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(text)),
    })
    res.end(text)
  }

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'exact',
        path: ASSET_PATH,
        handler: async (req, res) => {
          const rejection = admitted(req)
          if (rejection !== null) return plain(res, rejection, rejection === 401 ? 'unauthorized' : 'forbidden')
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            res.setHeader('allow', 'GET, HEAD')
            return plain(res, 405, 'method not allowed')
          }

          let asset
          try {
            asset = await load()
          } catch (error) {
            // The dependency is missing or unreadable: say so instead of letting
            // the page fail with an opaque 404 and a silently empty code block.
            const message = `mermaid asset unavailable: ${error?.message ?? error}`
            ctx.logger?.warn?.(`${message} (${ASSET_FILE})`)
            return plain(res, 503, message)
          }

          // Revalidate, never trust the cache blindly: the URL is stable across
          // package versions, so `immutable` would pin an old renderer for a
          // year. A 304 on every load is a few bytes.
          const headers = { 'cache-control': 'no-cache', etag: asset.etag }
          if (req.headers['if-none-match'] === asset.etag) {
            res.writeHead(304, headers)
            return res.end()
          }

          res.writeHead(200, {
            ...headers,
            'content-type': 'text/javascript; charset=utf-8',
            'content-length': String(asset.body.length),
          })
          if (req.method === 'HEAD') return res.end()
          res.end(asset.body)
        },
      }),
    'mermaid: runtime asset route',
  )

  ctx.effect(
    () => () => {
      cached = null
    },
    'mermaid: release the cached asset',
  )
}
