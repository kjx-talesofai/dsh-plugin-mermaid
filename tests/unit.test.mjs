/**
 * What can be proven without a browser: the source classifier, the loader
 * contract, and that `apply`/dispose leaves nothing behind.
 *
 * The rendered behaviour — `:has()`, real Mermaid output, the streaming
 * sequence — is tests/dom.test.mjs.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** A DOM small enough to be honest about what the plugin touches. */
function makeDom() {
  const observers = []
  const element = (tag) => {
    const node = {
      tagName: String(tag).toUpperCase(),
      children: [],
      parentNode: null,
      style: {},
      dataset: {},
      className: '',
      textContent: '',
      innerHTML: '',
      attributes: new Map(),
      listeners: 0,
      appendChild(child) {
        child.parentNode = node
        node.children.push(child)
        return child
      },
      append(...items) {
        for (const item of items) node.appendChild(item)
      },
      after(reference) {
        const parent = node.parentNode
        if (parent === null) return
        parent.children.splice(parent.children.indexOf(node) + 1, 0, reference)
        reference.parentNode = parent
      },
      remove() {
        const parent = node.parentNode
        if (parent !== null) parent.children = parent.children.filter((child) => child !== node)
        node.parentNode = null
      },
      setAttribute(key, value) {
        node.attributes.set(key, String(value))
      },
      getAttribute(key) {
        return node.attributes.has(key) ? node.attributes.get(key) : null
      },
      hasAttribute(key) {
        return node.attributes.has(key)
      },
      removeAttribute(key) {
        node.attributes.delete(key)
      },
      addEventListener() {
        node.listeners += 1
      },
      removeEventListener() {
        node.listeners -= 1
      },
      querySelector() {
        return null
      },
      querySelectorAll() {
        return []
      },
      get nextElementSibling() {
        const parent = node.parentNode
        if (parent === null) return null
        return parent.children[parent.children.indexOf(node) + 1] ?? null
      },
      classList: { add() {}, remove() {}, contains: () => false },
    }
    return node
  }

  const document = {
    head: element('head'),
    body: element('body'),
    documentElement: element('html'),
    createElement: element,
    querySelectorAll: () => [],
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  }

  class MutationObserver {
    constructor() {
      observers.push(this)
    }
    observe() {}
    disconnect() {
      this.disconnected = true
    }
  }

  return { document, observers, MutationObserver }
}

function load() {
  const { document, observers, MutationObserver } = makeDom()
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          sandbox.spec = spec
        },
      },
    },
    document,
    MutationObserver,
    setTimeout,
    clearTimeout,
    console,
    getComputedStyle: () => ({ color: 'rgb(0, 0, 0)', fontFamily: 'system-ui' }),
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(CLIENT, sandbox, { filename: 'client.js' })
  return { sandbox, document, observers }
}

test('the loader id is the package name', () => {
  const { sandbox } = load()
  assert.equal(sandbox.spec.id, PACKAGE.name)
  assert.equal(typeof sandbox.spec.factory, 'function')
})

test('the module injects the locale service it reads', () => {
  const { sandbox } = load()
  const module = sandbox.spec.factory(() => undefined)
  assert.deepEqual([...module.inject], ['locale'])
  assert.equal(typeof module.apply, 'function')
})

test('a fence is recognised by its first meaningful line', () => {
  const { sandbox } = load()
  const module = sandbox.spec.factory(() => undefined)
  module.apply(makeCtx())
  const { looksLikeMermaid } = sandbox.globalThis.__dshMermaidInternals

  for (const yes of [
    'flowchart LR\n  A --> B',
    'graph TD\n A-->B',
    'graph',
    'sequenceDiagram\n  A->>B: hi',
    'classDiagram\n  class Animal',
    'stateDiagram-v2\n  [*] --> Idle',
    'erDiagram\n  CUSTOMER ||--o{ ORDER : places',
    'gantt\n  title A plan',
    '  \n\n%%{init: {"theme": "dark"}}%%\nflowchart TD\n A-->B',
    '---\ntitle: A\n---\nflowchart LR\n A-->B',
    '%% a comment\n%% another\npie title Pets',
    'gitGraph\n  commit',
    'mindmap\n  root((mind))',
    'C4Context\n  Person(p, "P")',
  ]) {
    assert.equal(looksLikeMermaid(yes), true, `expected a diagram: ${JSON.stringify(yes)}`)
  }

  for (const no of [
    '',
    '   ',
    'const answer = 42',
    'graph = build_graph()\nplot(graph)',
    'SELECT * FROM graph',
    'Flowchart LR\n A-->B',
    '---\nunclosed frontmatter\nflowchart LR',
    '```mermaid',
  ]) {
    assert.equal(looksLikeMermaid(no), false, `expected plain code: ${JSON.stringify(no)}`)
  }
})

test('apply installs one stylesheet and dispose removes every trace', () => {
  const { sandbox, document, observers } = load()
  const module = sandbox.spec.factory(() => undefined)
  const ctx = makeCtx()
  module.apply(ctx)

  assert.equal(document.head.children.length, 1, 'one stylesheet node')
  const style = document.head.children[0]
  assert.match(style.textContent, /data-code-block-content/)
  assert.match(style.textContent, /:has\(/)
  assert.equal(observers.length, 2, 'one observer for the DOM, one for the theme')
  assert.equal(typeof sandbox.globalThis.__dshMermaidInstalled, 'function')

  for (const disposer of ctx.disposers) if (typeof disposer === 'function') disposer()

  assert.equal(document.head.children.length, 0, 'stylesheets removed')
  assert.equal(sandbox.globalThis.__dshMermaidInstalled, undefined, 'install flag cleared')
  assert.ok(observers.every((observer) => observer.disconnected === true), 'observers disconnected')
  assert.equal(document.body.children.length, 0, 'nothing left in the document')
})

/** A context with just the two services the client half touches. */
function makeCtx() {
  const ctx = {
    disposers: [],
    locale: {
      register(namespace, dictionaries) {
        ctx.namespace = namespace
        ctx.dictionaries = dictionaries
      },
      bind: () => (key) => key,
    },
    effect(fn) {
      ctx.disposers.push(fn())
      return () => {}
    },
  }
  return ctx
}
