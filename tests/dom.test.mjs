/**
 * Headless-Chrome run of tests/harness.html, driven over CDP.
 *
 * The earlier version used `--dump-dom --virtual-time-budget`, which reports as
 * soon as its virtual budget is spent: timers are fast-forwarded, but an image
 * decode or a `canvas.toBlob` is not, so the clipboard assertion raced the
 * rasteriser and failed for the wrong reason. Driving the page with CDP and
 * awaiting the harness's own promise removes the race and gives structured
 * results instead of a title to parse.
 *
 * Skipped where Chrome is absent (CI).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from './dom-server.mjs'

const CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
]

const chrome = CANDIDATES.find((candidate) => existsSync(candidate))
if (chrome === undefined) {
  // Locally this is a developer without Chrome. In CI it means the job would pass
  // without running a single browser check, which is worse than failing.
  const message = 'no Chrome/Chromium found; the DOM harness needs a browser'
  if (process.env.CI) {
    console.error(`::error::${message}`)
    process.exit(1)
  }
  console.log(`skip: ${message}`)
  process.exit(0)
}

const server = await startServer()
const profile = mkdtempSync(join(tmpdir(), 'dsh-mermaid-harness-'))
const child = spawn(
  chrome,
  [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--window-size=1000,1400',
    `${server.url}?manual=1`,
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] },
)

/** @returns {Promise<string>} the browser's DevTools websocket URL. */
function devtoolsUrl() {
  return new Promise((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('Chrome never announced its DevTools endpoint')), 20000)
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(buffer)
      if (match !== null) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    child.on('exit', () => {
      clearTimeout(timer)
      reject(new Error('Chrome exited before it was ready'))
    })
  })
}

/** @returns {Promise<{send: Function, close: Function}>} a tiny CDP connection. */
async function connect(browserUrl) {
  const origin = new URL(browserUrl).host
  const targets = await (await fetch(`http://${origin}/json/list`)).json()
  const page = targets.find((target) => target.type === 'page' && target.url.startsWith(server.url))
  if (page === undefined) throw new Error(`no page target among ${targets.map((target) => target.type).join(', ')}`)

  const socket = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP socket failed')), { once: true })
  })

  let nextId = 1
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    const entry = pending.get(message.id)
    if (entry === undefined) return
    pending.delete(message.id)
    if (message.error !== undefined) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  })

  const send = (method, params = {}, timeoutMs = 120000) => {
    const id = nextId++
    socket.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => {
      // Without a watchdog an unanswered evaluate hangs until the CI job's limit.
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`CDP ${method} timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
    })
  }

  // A browser that dies mid-run must reject what is waiting, not hang.
  socket.addEventListener('close', () => {
    for (const [, entry] of pending) entry.reject(new Error('the DevTools socket closed'))
    pending.clear()
  })

  return { send, close: () => socket.close() }
}

let failure = null
let session = null
try {
  const cdp = await connect(await devtoolsUrl())
  session = cdp

  // The page is navigated by the command line, so the target exists before the
  // document does; wait for the harness to be defined rather than assuming.
  const deadline = Date.now() + 15000
  for (;;) {
    const probe = await cdp.send('Runtime.evaluate', { expression: 'typeof window.__runHarness', returnByValue: true })
    if (probe?.result?.value === 'function') break
    if (Date.now() > deadline) throw new Error('the harness never loaded')
    await new Promise((resolve) => setTimeout(resolve, 100))
  }

  const result = await cdp.send('Runtime.evaluate', {
    expression: 'window.__runHarness()',
    awaitPromise: true,
    returnByValue: true,
  })
  if (result?.exceptionDetails !== undefined) {
    failure = JSON.stringify(result.exceptionDetails, null, 2)
  } else {
    const summary = result?.result?.value
    if (summary?.ok !== true) failure = JSON.stringify(summary, null, 2)
    else console.log(`ok — ${summary.passed}/${summary.total} checks, mermaid runtime loaded: ${summary.mermaid}`)
  }
} catch (error) {
  failure = String(error?.stack ?? error)
} finally {
  session?.close()
  await stopBrowser()
  await server.close()
  // Best effort: Chrome's helper processes can still be writing their profile a
  // moment after the browser exits, and a leftover temp directory is not a test
  // failure. Keep the checks' verdict independent of the cleanup.
  try {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {}
}

/** Kill the browser and wait for it to actually be gone. */
async function stopBrowser() {
  if (child.exitCode !== null || child.signalCode !== null) return
  const closed = new Promise((resolve) => child.once('close', resolve))
  child.kill('SIGKILL')
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5000))])
}

if (failure !== null) {
  console.error(failure)
  process.exit(1)
}
