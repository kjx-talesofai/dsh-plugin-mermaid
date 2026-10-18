/**
 * The Host half, tested by driving it rather than by grepping its source.
 *
 * Two things live here that no other test can reach: the asset route's whole
 * behaviour (status codes, the admit fence, ETag revalidation) and the module
 * resolution that finds the Mermaid build. The resolution test is a regression
 * test for a real defect: `./node_modules/mermaid/…` is a path, not a
 * resolution, and pnpm — the Plugin Manager's installer — keeps dependencies
 * beside the package, so the route answered 503 for every Git install while the
 * linked checkout's tests stayed green.
 */
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { apply, resolveAssetFile } from '../index.js'

const ASSET_PATH = '/api/mermaid.asset.js'

/** A response object just real enough for the handler. */
function makeResponse() {
  const state = { status: 0, headers: {}, body: undefined, ended: false }
  return {
    state,
    setHeader(name, value) {
      state.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers) {
      state.status = status
      for (const [name, value] of Object.entries(headers ?? {})) state.headers[name.toLowerCase()] = value
      return this
    },
    end(body) {
      state.ended = true
      if (body !== undefined) state.body = body
    },
  }
}

/**
 * @param admit the `connection.admit` behaviour under test.
 * @returns the captured routes and the fake context.
 */
function makeContext(admit = () => ({ ok: true })) {
  const routes = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    connection: { admit },
    get(name) {
      return name === 'connection' ? ctx.connection : undefined
    },
    effect(fn) {
      fn()
      return () => {}
    },
    logger: { warn() {} },
  }
  return { ctx, routes }
}

/** @returns the handler of the one registered route. */
function handler(admit) {
  const { ctx, routes } = makeContext(admit)
  apply(ctx)
  assert.equal(routes.length, 1, 'one route')
  assert.equal(routes[0].kind, 'exact')
  assert.equal(routes[0].path, ASSET_PATH)
  return routes[0].handler
}

const request = (method = 'GET', headers = {}) => ({ method, headers, url: ASSET_PATH })

test('GET serves the Mermaid build with a validator', async () => {
  const res = makeResponse()
  await handler()(request(), res)
  assert.equal(res.state.status, 200)
  assert.match(res.state.headers['content-type'], /text\/javascript/)
  assert.equal(res.state.headers['cache-control'], 'no-cache')
  assert.ok(typeof res.state.headers.etag === 'string' && res.state.headers.etag.length > 0)
  assert.ok(Buffer.isBuffer(res.state.body), 'a buffer, not a string')
  assert.ok(res.state.body.length > 1_000_000, `unexpectedly small asset: ${res.state.body.length}`)
  assert.ok(res.state.body.includes('globalThis["mermaid"]'), 'the UMD build exposes window.mermaid')
})

test('a matching If-None-Match revalidates to 304', async () => {
  const first = makeResponse()
  await handler()(request(), first)
  const etag = first.state.headers.etag

  for (const header of [etag, `W/${etag}`, `"something-else", ${etag}`, '*']) {
    const res = makeResponse()
    await handler()(request('GET', { 'if-none-match': header }), res)
    assert.equal(res.state.status, 304, `expected 304 for ${header}`)
    assert.equal(res.state.body, undefined, 'a 304 carries no body')
  }

  const res = makeResponse()
  await handler()(request('GET', { 'if-none-match': '"nope"' }), res)
  assert.equal(res.state.status, 200, 'a stale validator still gets the asset')
})

test('HEAD answers with headers and no body', async () => {
  const res = makeResponse()
  await handler()(request('HEAD'), res)
  assert.equal(res.state.status, 200)
  assert.equal(res.state.body, undefined)
  assert.ok(Number(res.state.headers['content-length']) > 1_000_000)
})

test('anything but GET or HEAD is refused', async () => {
  const res = makeResponse()
  await handler()(request('POST'), res)
  assert.equal(res.state.status, 405)
  assert.equal(res.state.headers.allow, 'GET, HEAD')
})

test('the admit fence decides who may read it', async () => {
  for (const [admission, expected, body] of [
    [{ rejection: 401 }, 401, 'unauthorized'],
    [{ rejection: 403 }, 403, 'forbidden'],
    [{ rejection: 499 }, 499, 'forbidden'],
  ]) {
    const res = makeResponse()
    await handler(() => admission)(request(), res)
    assert.equal(res.state.status, expected)
    assert.equal(res.state.body, body, 'the rejection names itself, and is never the asset')
  }

  // Shapes the fence must refuse rather than guess at: a promise (this handler is
  // synchronous), `undefined`, `null`, and a bare value.
  for (const admission of [() => undefined, () => null, () => 'yes', () => Promise.resolve({})]) {
    const res = makeResponse()
    await handler(admission)(request(), res)
    assert.equal(res.state.status, 503, 'an unusable admission fails closed')
  }
})

test('a missing Mermaid build answers 503 instead of an empty 404', async () => {
  // Install a copy of the Host half where the dependency cannot be found, so the
  // failure path is the real one rather than a mock.
  const root = mkdtempSync(join(tmpdir(), 'dsh-mermaid-missing-'))
  try {
    const plugin = join(root, 'node_modules', 'plugin')
    mkdirSync(plugin, { recursive: true })
    copyFileSync(fileURLToPath(new URL('../index.js', import.meta.url)), join(plugin, 'index.js'))

    const isolated = await import(pathToFileURL(join(plugin, 'index.js')).href)
    const { ctx, routes } = makeContext(() => ({ ok: true }))
    isolated.apply(ctx)

    const res = makeResponse()
    await routes[0].handler(request(), res)
    assert.equal(res.state.status, 503)
    assert.match(String(res.state.body), /mermaid asset unavailable/)
    assert.match(String(res.state.body), /mermaid build not found/, 'the message names the cause')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the runtime is found through Node resolution, not a nested path', () => {
  const real = resolveAssetFile()
  assert.match(real, /mermaid[\\/]dist[\\/]mermaid\.min\.js$/)

  // A pnpm virtual store: the dependency is a sibling of the package, exactly the
  // layout that made `./node_modules/mermaid/…` wrong.
  const root = mkdtempSync(join(tmpdir(), 'dsh-mermaid-layout-'))
  try {
    const store = join(root, 'node_modules', '.pnpm')
    const mermaid = join(store, 'mermaid@0.0.1', 'node_modules', 'mermaid')
    const plugin = join(store, 'plugin@0.0.1', 'node_modules', 'plugin')

    mkdirSync(join(mermaid, 'dist'), { recursive: true })
    writeFileSync(join(mermaid, 'package.json'), JSON.stringify({ name: 'mermaid', version: '0.0.1', main: 'dist/mermaid.min.js' }))
    writeFileSync(join(mermaid, 'dist', 'mermaid.min.js'), '"use strict";globalThis.mermaid={};')

    mkdirSync(plugin, { recursive: true })
    writeFileSync(join(plugin, 'index.js'), '// the installed Host half\n')
    symlinkSync(mermaid, join(store, 'plugin@0.0.1', 'node_modules', 'mermaid'), 'dir')

    const resolved = resolveAssetFile(pathToFileURL(join(plugin, 'index.js')))
    // macOS resolves the temp directory through /private; compare real paths.
    assert.equal(realpathSync(resolved), realpathSync(join(mermaid, 'dist', 'mermaid.min.js')))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
