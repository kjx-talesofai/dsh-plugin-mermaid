/**
 * The manifest, the patch, and the two hard-coded names that must agree.
 *
 * A DSH bundle fails in ways no compiler catches: a bare patch row silently
 * mounts nothing, a missing `files` entry ships a package that cannot load, and
 * a route path that drifts from the client's URL turns into a 404 in a console
 * nobody reads. These are cheap to assert.
 */
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import test from 'node:test'

const root = (path) => new URL(`../${path}`, import.meta.url)
const read = (path) => readFileSync(root(path), 'utf8')
const pkg = JSON.parse(read('package.json'))
const patch = read('cordis.patch.yml')
const host = read('index.js')
const client = read('client.js')

test('the patch inserts the row instead of patching a missing one', () => {
  assert.match(patch, /^- insert:/m, 'a bare top-level row would be an override of a row that does not exist')
  assert.match(patch, /^\s+- id: mermaid$/m)
  assert.match(patch, new RegExp(`^\\s+name: '${pkg.name.replace('.', '\\.')}'$`, 'm'))
})

test('the manifest is a dual-face bundle with an icon and locales', () => {
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'index.js')
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-locale'), 'the client half reads ctx.locale')

  for (const key of ['.', './client', './locale/*.json', './icon']) {
    assert.ok(pkg.exports[key] !== undefined, `missing export ${key}`)
  }

  const required = ['index.js', 'client.js', 'cordis.patch.yml', 'assets/icon.svg', 'locale/*.json', 'README.md', 'LICENSE']
  for (const entry of required) assert.ok(pkg.files.includes(entry), `missing from files: ${entry}`)

  const icon = statSync(root('assets/icon.svg'))
  assert.ok(icon.size > 0 && icon.size <= 256 * 1024, 'icon must be a real image under 256 KiB')
  assert.match(read('assets/icon.svg'), /^<svg[\s\S]*<\/svg>\s*$/)
})

test('locale resources carry the display metadata the manager reads', () => {
  for (const locale of ['en', 'zh']) {
    const dict = JSON.parse(read(`locale/${locale}.json`))
    assert.ok(typeof dict.meta?.title === 'string' && dict.meta.title.length > 0, `${locale}: meta.title`)
    assert.ok(typeof dict.meta?.description === 'string' && dict.meta.description.length > 20, `${locale}: meta.description`)
  }
})

test('the asset route is the same path on both halves', () => {
  const declared = /const ASSET_PATH = '([^']+)'/.exec(host)
  const used = /const ASSET_URL = '([^']+)'/.exec(client)
  assert.ok(declared !== null && used !== null, 'both halves must declare the route')
  assert.equal(declared[1], used[1])
})

test('the runtime the route serves is a real dependency file', () => {
  assert.ok(typeof pkg.dependencies?.mermaid === 'string', 'mermaid must be a runtime dependency')
  const dist = statSync(root('node_modules/mermaid/dist/mermaid.min.js'))
  assert.ok(dist.size > 0, 'installs would 503 without the build')
  const bundle = read('node_modules/mermaid/dist/mermaid.min.js')
  assert.ok(bundle.includes('globalThis["mermaid"]'), 'the UMD build must expose window.mermaid')
  assert.ok(bundle.includes('suppressErrorRendering'), 'the config option the renderer relies on')
})

test('the Host half depends on nothing but node builtins', () => {
  for (const match of host.matchAll(/^import .* from '([^']+)'/gm)) {
    assert.ok(match[1].startsWith('node:'), `unexpected import ${match[1]}`)
  }
  assert.ok(
    host.includes("export const inject = ['webServer', 'connection', 'connection.authentication']"),
    'the route needs its fence and the authentication service DSH 0.3 makes admit() read',
  )
})

test('the browser half never appends to document.body', () => {
  assert.equal(document_body_writes(), 0, 'Mermaid inserts its own measurement node; the plugin must not add more')
})

/** @returns {number} how many times the client appends to the page body. */
function document_body_writes() {
  return [...client.matchAll(/document\.body\.appendChild/g)].length
}
