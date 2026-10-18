/**
 * Headless-Chrome run of tests/harness.html.
 *
 * Unit tests can prove the source classifier; only a real browser can prove that
 * `:has()` hides the `<pre>`, that Mermaid measures text correctly, and that the
 * panel survives while the source grows. Skipped where Chrome is absent (CI).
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
  console.log('skip: no Chrome/Chromium found; the DOM harness needs a browser')
  process.exit(0)
}

const server = await startServer()
const profile = mkdtempSync(join(tmpdir(), 'dsh-mermaid-harness-'))

function run() {
  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    `--user-data-dir=${profile}`,
    '--virtual-time-budget=20000',
    '--dump-dom',
    server.url,
  ]
  return new Promise((resolve) => {
    const child = spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk
    })
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

let failure = null
try {
  const { code, stdout, stderr } = await run()
  // The page sets the title; the same literal also appears in the inline
  // script source, so anchor on the title element.
  const match = /<title>RESULT:([^<]*)<\/title>/.exec(stdout)
  if (match === null) {
    failure = `harness did not report (chrome exit ${code})\n${stderr.slice(-2000)}`
  } else {
    const summary = JSON.parse(decodeURIComponent(match[1]))
    if (summary.ok !== true) failure = JSON.stringify(summary, null, 2)
    else console.log(`ok — ${summary.passed}/${summary.total} checks, mermaid runtime loaded: ${summary.mermaid}`)
  }
} finally {
  await server.close()
  rmSync(profile, { recursive: true, force: true })
}

if (failure !== null) {
  console.error(failure)
  process.exit(1)
}
