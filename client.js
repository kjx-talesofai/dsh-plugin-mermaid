/**
 * Mermaid — browser half.
 *
 * ## What this decorates
 *
 * The shipped Markdown renderer turns a fenced block into the code-block
 * primitive (`@deepseek-ai/dsh-client-ui-primitives`), and Chat renders assistant
 * replies through it. There is no slot between "Markdown" and "code block": the
 * only seat a plugin could take is the whole `assistant-step` node, which would
 * mean re-implementing Markdown (file links, images, KaTeX, highlighting, copy,
 * sticky banners) to add one block type.
 *
 * So this plugin decorates the primitive's own markup instead:
 *
 *   div.md-code-block
 *     div[data-code-block-banner]        ← language label + copy
 *     div[data-code-block-content]
 *       pre                              ← the diagram source
 *
 * It adds exactly one node inside `[data-code-block-content]` and one stylesheet
 * rule that hides the `pre` while that node is ready. It never removes, moves,
 * or rewrites a node React owns — the copy button keeps reading the hidden
 * `pre`'s `textContent`, so it keeps working.
 *
 * ## Why the streaming case is the whole design
 *
 * DSH renders a streaming reply with an *incremental* Markdown renderer
 * (`MarkdownText` in the primitives): every complete block is parsed once and
 * its React elements are cached, so only the growing tail is re-rendered. The
 * consequence for us is precise, and it is the reason this approach is safe:
 *
 *   - a completed block's React elements are the same objects on every delta, so
 *     React bails out of that subtree and its DOM is never touched again;
 *   - the tail is re-rendered on every token, so anything injected there is
 *     destroyed by React within one frame.
 *
 * Therefore: never touch the tail. A block is rendered only after its source has
 * been *unchanged* for `STABLE_MS`. While tokens flow, the timer never fires; the
 * fence closes, the following prose starts arriving, the block freezes — and the
 * diagram appears, mid-reply, without waiting for the message to end.
 *
 * The same rule handles the two ways this can be wrong. A model that pauses
 * inside an open fence gets nothing (the source is not stable for long enough to
 * leave a partial diagram on screen), and a source that mermaid rejects leaves
 * the code block exactly as it was.
 *
 * @module dsh-plugin-mermaid/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-mermaid',
  factory() {
    /** Locale namespace, mirrored from cordis.patch.yml's row id. */
    const NS = 'mermaid'
    /** Runtime route, mirrored from `ASSET_PATH` in index.js. */
    const ASSET_URL = '/api/mermaid.asset.js'
    /** Source must hold still this long before it is drawn. */
    const STABLE_MS = 220
    /** Coalescing window for DOM scans. */
    const SCAN_MS = 16
    /** A runtime fetch that never answers must not wedge the render chain. */
    const RUNTIME_TIMEOUT_MS = 15000
    /** Chrome refuses to encode a canvas larger than this on a side. */
    const CANVAS_LIMIT = 8192
    /** How long a block that could not load the runtime waits before retrying. */
    const RETRY_MS = 8000
    /** The container the code-block primitive emits around its `<pre>`. */
    const CONTENT = '[data-code-block-content]'
    /** The diagram type is in the first meaningful line; do not split a 100 kB block. */
    const CLASSIFY_LIMIT = 4096
    /** Rendered screenshots, keyed by source + theme. */
    const CACHE_LIMIT = 24

    const zh = {
      'mermaid.source': '源码',
      'mermaid.diagram': '图表',
      'mermaid.copy': '复制',
      'mermaid.copyImage': '复制图片',
      'mermaid.copySource': '复制源码',
      'mermaid.copied': '已复制',
      'mermaid.copyFailed': '复制失败',
      'mermaid.diagram.label': 'Mermaid 图表',
    }
    const en = {
      'mermaid.source': 'Source',
      'mermaid.diagram': 'Diagram',
      'mermaid.copy': 'Copy',
      'mermaid.copyImage': 'Copy image',
      'mermaid.copySource': 'Copy source',
      'mermaid.copied': 'Copied',
      'mermaid.copyFailed': 'Copy failed',
      'mermaid.diagram.label': 'Mermaid diagram',
    }

    /**
     * First meaningful line decides whether this is a diagram at all. Mermaid
     * rejects anything else anyway; this only keeps `parse` off every ordinary
     * code block, and it is what makes the feature independent of the fence
     * label (` ```mermaid ` is not visible in the DOM when the language is not a
     * syntax-highlighting one — the banner shows the generic code label).
     */
    const OTHER_START =
      /^(?:sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|C4(?:Context|Container|Component|Dynamic|Deployment)|mindmap|timeline|zenuml|sankey-beta|xychart-beta|block-beta|packet-beta|architecture-beta|kanban|radar-beta|treemap(?:-beta)?)\b/

    /**
     * `graph` and `flowchart` are the one ambiguous pair: they are ordinary
     * words in other languages (`graph = build_graph()`), so they count only
     * when followed by a direction or by nothing at all.
     *
     * @param line first meaningful line.
     * @returns whether the line opens a Mermaid diagram.
     */
    function matchesStart(line) {
      const flow = /^(?:graph|flowchart)\b(.*)$/.exec(line)
      if (flow !== null) {
        const rest = flow[1].trim()
        return rest === '' || /^(?:TD|TB|BT|LR|RL)(?![A-Za-z0-9_-])/.test(rest)
      }
      // One-word diagram types are also ordinary identifiers: `timeline = new
      // Timeline()`, `pie = ...`. A diagram never assigns to itself.
      if (/^(?:timeline|pie|journey|gantt|mindmap|gitGraph|kanban|zenuml)\b\s*[=(:]/.test(line)) return false
      return OTHER_START.test(line)
    }

    /**
     * Strip what may legally precede the diagram type: a YAML frontmatter block
     * (`---\ntitle: …\n---`), `%%` comments, and `%%{init: …}%%` directives.
     *
     * @param source raw block text.
     * @returns the text that matters, starting at its first meaningful line.
     */
    function meaningfulText(source) {
      let text = String(source ?? '')
        .replace(/^\uFEFF/, '')
        .replace(/\r\n?/g, '\n')
      text = text.replace(/^[ \t]*\n/, '')
      if (text.startsWith('---')) {
        const close = text.indexOf('\n---', 3)
        if (close !== -1) text = text.slice(close + 4)
      }
      return text
    }

    /**
     * @param source raw block text.
     * @returns whether the block looks like a Mermaid diagram.
     */
    function looksLikeMermaid(source) {
      const text = meaningfulText(source)
      for (const line of text.split('\n')) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        if (trimmed.startsWith('%%')) continue
        return matchesStart(trimmed)
      }
      return false
    }

    /**
     * The source a `<pre>` renders. Trailing newline is not part of the fence
     * body: the primitive already slices it off before rendering.
     *
     * @param pre the code block's `<pre>`.
     * @returns its text.
     */
    function sourceOf(pre) {
      return String(pre?.textContent ?? '').replace(/\r\n?/g, '\n').trimEnd()
    }

    /** @returns the block's content cell, or null when this is not one. */
    function contentOf(pre) {
      const parent = pre?.parentElement
      if (!parent || !parent.hasAttribute('data-code-block-content')) return null
      return parent
    }

    /**
     * Resolve one theme token inside a host element to a concrete color.
     *
     * The palette is installed on `document.body` (`body[data-ds-dark-theme]`
     * swaps it), so a probe appended anywhere above the body sees no tokens and
     * every `var()` falls back to the inherited text colour — which is how the
     * first version drew solid black boxes. The probe therefore goes *inside the
     * panel*, which sits in the same scope as the code block it replaces.
     *
     * @param host element inside the themed scope.
     * @param token CSS custom property name.
     * @returns the computed color, or '' when the token resolves to nothing.
     */
    function probeColor(host, token) {
      const probe = document.createElement('span')
      probe.style.position = 'absolute'
      probe.style.opacity = '0'
      probe.style.pointerEvents = 'none'
      probe.style.color = `var(${token})`
      host.appendChild(probe)
      const value = getComputedStyle(probe).color
      probe.remove()
      return value || ''
    }

    /**
     * Read the live theme into mermaid's `base` theme variables, so diagrams
     * follow light/dark instead of carrying their own palette.
     *
     * A token the current theme does not define must fall back to this file's
     * own value, not to whatever the probe happened to inherit; the sentinel
     * probe is what tells the two apart.
     *
     * @param host element inside the themed scope.
     * @returns variables plus the pieces the caller needs.
     */
    function readTheme(host) {
      const missing = probeColor(host, '--dsh-mermaid-token-that-does-not-exist')
      const color = (token, fallback) => {
        const value = probeColor(host, token)
        return value === '' || value === missing ? fallback : value
      }

      const dark = (() => {
        if (document.body.hasAttribute('data-ds-dark-theme')) return true
        const bg = color('--dsw-alias-bg-base', 'rgb(255, 255, 255)')
        const match = /rgba?\(([^)]+)\)/.exec(bg)
        if (!match) return false
        const [r, g, b] = match[1].split(/[,\s/]+/).map(Number)
        if (![r, g, b].every(Number.isFinite)) return false
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.45
      })()

      const surface = color('--dsw-alias-markdown-code-block', dark ? '#141414' : '#f7f7f7')
      const layer1 = color('--dsw-alias-bg-layer-1', dark ? '#1b1b1b' : '#ffffff')
      const layer2 = color('--dsw-alias-bg-layer-2', dark ? '#232323' : '#f2f2f2')
      const layer3 = color('--dsw-alias-bg-layer-3', dark ? '#2a2a2a' : '#eaeaea')
      const ink = color('--dsw-alias-label-primary', dark ? '#e8e8e8' : '#1a1a1a')
      const inkSoft = color('--dsw-alias-label-secondary', dark ? '#b4b4b4' : '#4a4a4a')
      const inkDim = color('--dsw-alias-label-tertiary', dark ? '#8a8a8a' : '#6a6a6a')
      const border = color('--dsw-alias-border-l2', dark ? '#3a3a3a' : '#d8d8d8')
      const borderSoft = color('--dsw-alias-border-l1', dark ? '#2e2e2e' : '#e4e4e4')
      const accent = color('--dsw-alias-brand-primary', dark ? '#7aa2ff' : '#3a63f0')

      const fontFamily = getComputedStyle(host).fontFamily || 'system-ui, sans-serif'

      return {
        dark,
        fontFamily,
        variables: {
          background: surface,
          fontFamily,
          darkMode: dark,
          primaryColor: layer2,
          primaryTextColor: ink,
          primaryBorderColor: border,
          secondaryColor: layer3,
          secondaryTextColor: ink,
          secondaryBorderColor: borderSoft,
          tertiaryColor: layer1,
          tertiaryTextColor: ink,
          tertiaryBorderColor: borderSoft,
          lineColor: inkDim,
          textColor: ink,
          mainBkg: layer1,
          nodeBorder: border,
          nodeTextColor: ink,
          clusterBkg: layer1,
          clusterBorder: borderSoft,
          titleColor: ink,
          edgeLabelBackground: surface,
          edgeLabelTextColor: inkSoft,
          // sequence diagrams
          actorBkg: layer1,
          actorBorder: border,
          actorTextColor: ink,
          actorLineColor: borderSoft,
          signalColor: inkSoft,
          signalTextColor: ink,
          labelBoxBkgColor: layer1,
          labelBoxBorderColor: borderSoft,
          labelTextColor: ink,
          loopTextColor: ink,
          noteBkgColor: layer2,
          noteBorderColor: border,
          noteTextColor: ink,
          // gantt / journey accents
          sectionBkgColor: layer1,
          altSectionBkgColor: layer2,
          gridColor: borderSoft,
          doneTaskBkgColor: accent,
          activeTaskBkgColor: layer3,
          taskTextColor: ink,
          taskTextOutsideColor: inkSoft,
        },
      }
    }

    /**
     * A short fingerprint of a source, so a panel can say what it was drawn from.
     * FNV-1a: no dependency, stable across runs, and collision is not a security
     * property here — it exists to catch a panel that outlived its source.
     *
     * @param text the diagram source.
     * @returns eight hex characters.
     */
    function fingerprint(text) {
      let hash = 0x811c9dc5
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193) >>> 0
      }
      return hash.toString(16).padStart(8, '0')
    }

    /**
     * Re-prefix the ids inside a cached diagram so a second mount of the same
     * source does not duplicate them.
     *
     * @param svg serialised diagram markup.
     * @param from the id its first render used.
     * @param to the id this mount uses.
     * @returns markup whose internal references follow the new prefix.
     */
    function rewriteIds(svg, from, to) {
      if (typeof from !== 'string' || from === '' || from === to) return svg
      // `from` is `dsh-mermaid-<n>`, a token that cannot occur in a diagram's text.
      return svg.split(from).join(to)
    }

    /**
     * Write plain text to the clipboard.
     *
     * @param text value to copy.
     * @returns a promise that rejects when the API is unavailable.
     */
    async function copyText(text) {
      const clipboard = globalThis.navigator?.clipboard
      if (typeof clipboard?.writeText !== 'function') throw new Error('clipboard text unsupported')
      await clipboard.writeText(text)
    }

    /**
     * Write the rendered diagram to the clipboard as a PNG.
     *
     * Browsers cannot reliably put an SVG on the clipboard, so the diagram is
     * drawn into a canvas and encoded. The surface behind it comes from the same
     * theme token as the block, so a dark-theme diagram does not paste as light
     * text on a transparent background.
     *
     * @param panel the panel holding the diagram.
     * @returns a promise that rejects when the diagram cannot be rasterised.
     */
    async function copyImage(panel) {
      const clipboard = globalThis.navigator?.clipboard
      const ClipboardItemCtor = globalThis.ClipboardItem
      if (typeof clipboard?.write !== 'function' || typeof ClipboardItemCtor !== 'function') {
        throw new Error('clipboard image unsupported')
      }
      const png = await rasterise(panel)
      await clipboard.write([new ClipboardItemCtor({ 'image/png': png })])
    }

    /**
     * Serialise the panel's SVG through an `<img>` and a canvas.
     *
     * @param panel the panel holding the diagram.
     * @returns the encoded PNG blob.
     */
    async function rasterise(panel) {
      const svg = panel.querySelector('.dsh-mermaid-stage > svg')
      if (svg === null) throw new Error('no diagram to copy')

      const viewBox = svg.viewBox?.baseVal
      const box = svg.getBoundingClientRect()
      const width = Math.max(1, Math.round(viewBox?.width || box.width || 640))
      const height = Math.max(1, Math.round(viewBox?.height || box.height || 360))
      // Usually 2-3x (a 1x PNG looks soft when pasted into a document). The
      // dimension cap wins when it has to: a canvas beyond the browser's limit
      // encodes to nothing, and falling back to text there would be a surprise.
      const scale = Math.min(3, Math.max(2, 1600 / Math.max(width, height)), CANVAS_LIMIT / Math.max(width, height))

      const clone = svg.cloneNode(true)
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
      clone.setAttribute('width', String(width))
      clone.setAttribute('height', String(height))
      clone.removeAttribute('style')

      const markup = new XMLSerializer().serializeToString(clone)
      const url = URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml;charset=utf-8' }))
      try {
        const image = await loadImage(url)
        const canvas = document.createElement('canvas')
        canvas.width = Math.round(width * scale)
        canvas.height = Math.round(height * scale)
        const context = canvas.getContext('2d')
        if (context === null) throw new Error('no 2d context')
        context.fillStyle = surfaceOf(panel)
        context.fillRect(0, 0, canvas.width, canvas.height)
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        return await new Promise((resolve, reject) => {
          canvas.toBlob((value) => (value === null ? reject(new Error('png encode failed')) : resolve(value)), 'image/png')
        })
      } finally {
        URL.revokeObjectURL(url)
      }
    }

    /**
     * @param url object URL of the SVG.
     * @returns the decoded image, ready to draw.
     */
    function loadImage(url) {
      return new Promise((resolve, reject) => {
        const image = new Image()
        image.onload = () => resolve(image)
        image.onerror = () => reject(new Error('the diagram could not be drawn'))
        image.src = url
      })
    }

    /**
     * The colour behind the diagram, from the same token the block uses.
     *
     * @param panel element inside the themed scope.
     * @returns a CSS colour.
     */
    function surfaceOf(panel) {
      const missing = probeColor(panel, '--dsh-mermaid-token-that-does-not-exist')
      const surface = probeColor(panel, '--dsw-alias-markdown-code-block')
      return surface === '' || surface === missing ? '#ffffff' : surface
    }

    /** The stylesheet. The `:has()` rules do the work; the rest is the panel. */
    const CSS = `
.dsh-mermaid {
  display: block;
  box-sizing: border-box;
  padding-bottom: 10px;
}
.dsh-mermaid[data-state="pending"] { display: none; }
/* A bar of our own: the primitive's banner would say "Code block" over a
   diagram, and it is the one thing that can carry controls for both views. */
.dsh-mermaid-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  background: var(--dsl-code-block-banner-background-color, var(--dsw-alias-markdown-code-block-banner, transparent));
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  line-height: 16px;
}
.dsh-mermaid-name { letter-spacing: 0.01em; }
.dsh-mermaid-actions { display: flex; align-items: center; gap: 6px; }
.dsh-mermaid-button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 22px;
  padding: 0 7px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  /* Not a hover-only affordance: getting the source back is half the feature. */
  opacity: 0.78;
  transition: opacity 120ms ease, color 120ms ease, border-color 120ms ease, background-color 120ms ease;
}
.dsh-mermaid-button:hover,
.dsh-mermaid-button:focus-visible {
  opacity: 1;
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-border-l2);
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-mermaid-button:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-mermaid-button[data-copied="1"] { opacity: 1; color: var(--dsw-alias-state-success-primary); }
.dsh-mermaid-copy { padding: 0 6px; }
.dsh-mermaid-stage {
  display: flex;
  justify-content: center;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 2px 12px;
}
.dsh-mermaid-stage > svg {
  display: block;
  max-width: 100%;
  height: auto;
}
/* The diagram replaces the source; the copy button still reads it. */
[data-code-block-content]:has(> .dsh-mermaid[data-state="ready"]) > :not(.dsh-mermaid) {
  display: none;
}
/* Showing the source puts the block back the way the renderer made it. */
[data-code-block-content]:has(> .dsh-mermaid[data-state="ready"][data-source="1"]) > :not(.dsh-mermaid) {
  display: block;
}
/* Its banner would read "Code block" above a diagram, and the panel has its
   own bar. The wrapper is selected the way the host selects it. */
.md-code-block:has([data-code-block-content] > .dsh-mermaid[data-state="ready"]) > :has(> [data-code-block-banner]),
.md-code-block:has([data-code-block-content] > .dsh-mermaid[data-state="ready"]) > [data-code-block-banner] {
  display: none;
}
.dsh-mermaid[data-source="1"] .dsh-mermaid-stage { display: none; }
`

    const SOURCE_ICON =
      '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
      '<path d="M5.75 4.25 2 8l3.75 3.75M10.25 4.25 14 8l-3.75 3.75" fill="none" stroke="currentColor" ' +
      'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'

    const COPY_ICON =
      '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
      '<rect x="5.5" y="5.5" width="8" height="8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.3"/>' +
      '<path d="M10.5 5.5v-1a1.6 1.6 0 0 0-1.6-1.6H4.1A1.6 1.6 0 0 0 2.5 4.5v4.8a1.6 1.6 0 0 0 1.6 1.6h1" fill="none" ' +
      'stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>'

    const COPIED_ICON =
      '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" focusable="false">' +
      '<path d="M3.25 8.5 6.5 11.75 12.75 4.75" fill="none" stroke="currentColor" stroke-width="1.6" ' +
      'stroke-linecap="round" stroke-linejoin="round"/></svg>'

    return {
      inject: ['locale'],
      apply(ctx) {
        const registerLocale = () => ctx.locale.register(NS, { zh, en })
        ctx.effect(registerLocale, `${NS}: dictionaries`)
        const t = ctx.locale.bind(NS)

        /**
         * One install per page. A reload or a second activation must not leave a
         * second observer behind, so the previous install is disposed first.
         */
        const install = () => {
          const previous = globalThis.__dshMermaidInstalled
          if (typeof previous === 'function') {
            try {
              previous()
            } catch {}
          }

          let disposed = false
          /** pre → state, for the blocks we are watching. */
          const states = new WeakMap()
          /** pre elements with state, so themes can redraw them. */
          const tracked = new Set()
          /** panels we inserted, so disposal removes every one. */
          const panels = new Set()
          /** source+theme key → svg */
          const cache = new Map()
          let scanQueued = 0
          let renderSeq = 0
          let runtime = null
          let runtimePromise = null
          let scriptEl = null
          let configuredKey = ''
          let chain = Promise.resolve()
          /** Timers owned by this install, cleared on dispose. */
          const timers = new Set()

          const stateOf = (pre) => {
            let state = states.get(pre)
            if (state === undefined) {
              state = { text: undefined, readyText: null, failedText: null, retryAt: 0, panel: null, timer: 0 }
              states.set(pre, state)
            }
            return state
          }

          const dropPanel = (state) => {
            if (state.panel) {
              panels.delete(state.panel)
              state.panel.remove()
              state.panel = null
            }
          }

          const queueScan = () => {
            if (disposed || scanQueued !== 0) return
            // A timeout, not requestAnimationFrame: a background window keeps
            // streaming while its frame callbacks are paused, and a reply must
            // not have to wait for the window to be looked at again.
            scanQueued = setTimeout(() => {
              scanQueued = 0
              if (disposed) return
              prune()
              const containers = wantsFull ? null : [...dirty]
              dirty.clear()
              wantsFull = false
              if (containers === null || containers.length === 0) scanAll()
              else scanContainers(containers)
            }, SCAN_MS)
          }

          // ------------------------------------------------------------ runtime

          function loadRuntime() {
            if (runtime !== null) return Promise.resolve(runtime)
            if (runtimePromise !== null) return runtimePromise
            runtimePromise = new Promise((resolve, reject) => {
              const script = document.createElement('script')
              let settled = false
              const settle = (error) => {
                if (settled) return
                settled = true
                clearTimeout(timeout)
                if (error === undefined) return
                reject(error)
              }
              // A request that is neither answered nor refused would leave the
              // render chain waiting forever, and every later diagram with it.
              const timeout = setTimeout(
                () => settle(new Error(`timed out loading ${ASSET_URL}`)),
                RUNTIME_TIMEOUT_MS,
              )
              script.src = ASSET_URL
              script.async = true
              script.setAttribute('data-dsh-mermaid-runtime', '')
              // A cached copy still fires `load`; a 304 from the Host is answered
              // from cache without one, so both paths end here.
              script.onload = () => {
                const api = globalThis.mermaid
                if (!api || typeof api.render !== 'function') {
                  settle(new Error('mermaid runtime did not expose render()'))
                  return
                }
                runtime = api
                settle()
                resolve(api)
              }
              script.onerror = () => settle(new Error(`cannot load ${ASSET_URL}`))
              scriptEl = script
              document.head.appendChild(script)
            })
            runtimePromise.catch(() => {
              runtimePromise = null
              scriptEl?.remove()
              scriptEl = null
            })
            return runtimePromise
          }

          function configure(api, host) {
            const theme = readTheme(host)
            // The variables, not just light/dark: two light themes have different
            // palettes, and a key of `l` would serve the previous theme's diagram.
            const signature = JSON.stringify(theme.variables)
            theme.signature = signature
            if (signature === configuredKey) return theme
            configuredKey = signature
            api.initialize({
              startOnLoad: false,
              securityLevel: 'strict',
              theme: 'base',
              themeVariables: theme.variables,
              fontFamily: theme.fontFamily,
              // A rejected diagram must not paint an error graphic into <body>.
              suppressErrorRendering: true,
              // SVG <text>, not foreignObject HTML: a diagram has to be rasterisable
              // with canvas when the user copies it as an image.
              htmlLabels: false,
              flowchart: { htmlLabels: false, useMaxWidth: true },
              sequence: { useMaxWidth: true },
              gantt: { useMaxWidth: true },
            })
            return theme
          }

          // ------------------------------------------------------------- panels

          /**
           * Build (or reuse) the panel: a bar with the name, a copy button and the
           * source toggle, then the diagram stage. The bar replaces the
           * primitive's banner, which would otherwise label a diagram
           * "Code block" and offer no way back to the source.
           */
          function ensurePanel(pre, state) {
            const sibling = pre.nextElementSibling
            if (sibling !== null && sibling.classList.contains('dsh-mermaid')) {
              state.panel = sibling
              panels.add(sibling)
              return sibling
            }

            const panel = document.createElement('div')
            panel.className = 'dsh-mermaid'
            panel.setAttribute('data-dsh-mermaid', '')
            panel.setAttribute('data-state', 'pending')
            panel.setAttribute('data-source', '0')
            panel.setAttribute('role', 'figure')
            panel.setAttribute('aria-label', t('mermaid.diagram.label'))

            const bar = document.createElement('div')
            bar.className = 'dsh-mermaid-bar'

            const name = document.createElement('span')
            name.className = 'dsh-mermaid-name'
            name.textContent = 'Mermaid'

            const actions = document.createElement('div')
            actions.className = 'dsh-mermaid-actions'

            const copy = document.createElement('button')
            copy.type = 'button'
            copy.className = 'dsh-mermaid-button dsh-mermaid-copy'
            copy.innerHTML = COPY_ICON
            copy.title = t('mermaid.copyImage')
            copy.setAttribute('aria-label', copy.title)

            /**
             * Copy what is on screen: the picture while the diagram is shown, the
             * source while it is not. An image write can fail (no ClipboardItem,
             * an un-rasterisable diagram); falling back to the source still beats
             * a button that silently does nothing.
             */
            copy.addEventListener('click', () => {
              const showingSource = panel.getAttribute('data-source') === '1'
              const flash = (state) => {
                if (state === 'failed') {
                  copy.innerHTML = COPY_ICON
                  copy.setAttribute('data-copied', 'failed')
                  copy.title = t('mermaid.copyFailed')
                } else {
                  copy.innerHTML = COPIED_ICON
                  copy.setAttribute('data-copied', '1')
                  copy.title = t('mermaid.copied')
                }
                const timer = setTimeout(() => {
                  timers.delete(timer)
                  if (disposed) return
                  copy.innerHTML = COPY_ICON
                  copy.removeAttribute('data-copied')
                  copy.title = showingSource ? t('mermaid.copySource') : t('mermaid.copyImage')
                  copy.setAttribute('aria-label', copy.title)
                }, 1200)
                timers.add(timer)
              }
              const attempt = showingSource ? copyText(sourceOf(pre)) : copyImage(panel)
              attempt.then(
                () => flash('done'),
                (error) => {
                  console.debug('[mermaid] image copy failed:', error?.message ?? error)
                  copyText(sourceOf(pre)).then(
                    () => flash('done'),
                    () => flash('failed'),
                  )
                },
              )
            })

            const toggle = document.createElement('button')
            toggle.type = 'button'
            toggle.className = 'dsh-mermaid-button dsh-mermaid-toggle'
            toggle.setAttribute('aria-pressed', 'false')
            toggle.innerHTML = `${SOURCE_ICON}<span class="dsh-mermaid-toggle-label"></span>`

            const label = (showingSource) => {
              const text = showingSource ? t('mermaid.diagram') : t('mermaid.source')
              toggle.querySelector('.dsh-mermaid-toggle-label').textContent = text
              toggle.title = text
              if (copy.getAttribute('data-copied') !== '1') {
                copy.title = showingSource ? t('mermaid.copySource') : t('mermaid.copyImage')
                copy.setAttribute('aria-label', copy.title)
              }
            }
            label(false)

            toggle.addEventListener('click', () => {
              const showingSource = panel.getAttribute('data-source') !== '1'
              panel.setAttribute('data-source', showingSource ? '1' : '0')
              toggle.setAttribute('aria-pressed', showingSource ? 'true' : 'false')
              label(showingSource)
            })

            const stage = document.createElement('div')
            stage.className = 'dsh-mermaid-stage'

            actions.append(copy, toggle)
            bar.append(name, actions)
            panel.append(bar, stage)
            pre.after(panel)
            state.panel = panel
            panels.add(panel)
            return panel
          }

          function mount(pre, state, svg, text) {
            const panel = ensurePanel(pre, state)
            panel.querySelector('.dsh-mermaid-stage').innerHTML = svg
            panel.setAttribute('data-state', 'ready')
            panel.setAttribute('data-rendered', fingerprint(text))
            panel.setAttribute('aria-label', t('mermaid.diagram.label'))
          }

          // ------------------------------------------------------------ drawing

          function enqueue(task) {
            chain = chain.then(task).catch(() => {})
            return chain
          }

          function fail(state, text, error, retryable = false) {
            // A parse rejection is final for this source; a runtime that would not
            // load is not, or one 503 disables every diagram until the theme next
            // changes.
            if (retryable) {
              state.failedText = null
              state.retryAt = Date.now() + RETRY_MS
            } else {
              state.failedText = text
              state.retryAt = 0
            }
            dropPanel(state)
            // Leaving the block as the renderer made it is the honest outcome —
            // the source is still on screen. The reason goes to the console.
            if (error !== undefined) console.debug('[mermaid]', text.slice(0, 40), error?.message ?? error)
          }

          async function draw(pre, text) {
            if (disposed) return
            const state = stateOf(pre)
            if (!pre.isConnected || state.readyText === text || state.failedText === text) return

            let api
            try {
              api = await loadRuntime()
            } catch (error) {
              fail(state, text, error)
              return
            }
            if (disposed || !pre.isConnected || sourceOf(pre) !== text) return

            // The panel exists before the theme is read: it is the element the
            // token probes live in, and it is inside the palette's scope.
            const panel = ensurePanel(pre, state)
            const theme = configure(api, panel)
            const key = `${theme.signature}\u0000${text}`
            const cached = cache.get(key)
            if (cached !== undefined) {
              // The cached markup carries the ids of the render that produced it.
              // Mounting it a second time unchanged would duplicate those ids, and
              // `url(#…)` resolves to whichever copy the browser sees first — so
              // removing that first panel would strip the second one's markers.
              mount(pre, state, rewriteIds(cached.svg, cached.id, `dsh-mermaid-${++renderSeq}`), text)
              state.readyText = text
              state.failedText = null
              return
            }

            const id = `dsh-mermaid-${++renderSeq}`
            let svg
            try {
              const result = await api.render(id, text)
              svg = result?.svg
              if (typeof svg !== 'string' || svg === '') throw new Error('empty svg')
            } catch (error) {
              // `suppressErrorRendering` keeps the error graphic out of the page;
              // the measurement node is ours to clean up either way.
              document.getElementById(id)?.remove()
              fail(state, text, error)
              return
            }
            if (disposed || !pre.isConnected || sourceOf(pre) !== text) return

            cache.set(key, { svg, id })
            if (cache.size > CACHE_LIMIT) {
              const oldest = cache.keys().next()
              if (oldest.done !== true) cache.delete(oldest.value)
            }
            mount(pre, state, svg, text)
            state.readyText = text
            state.failedText = null
          }

          function schedule(pre, delay) {
            const state = stateOf(pre)
            if (state.timer !== 0) clearTimeout(state.timer)
            state.timer = setTimeout(() => {
              state.timer = 0
              if (disposed || !pre.isConnected) {
                tracked.delete(pre)
                return
              }
              // Capture, do not read later: the queue can be busy for a whole
              // render, and by the time this task runs `state.text` may already be
              // a newer, never-stabilised source — which would be drawn mid-stream.
              const text = state.text
              if (sourceOf(pre) !== text) return // a mutation rescheduled us
              if (state.readyText === text || state.failedText === text) return
              enqueue(() => draw(pre, text))
            }, delay)
          }

          // -------------------------------------------------------------- scans

          function prune() {
            for (const pre of tracked) {
              if (pre.isConnected) continue
              const state = states.get(pre)
              if (state !== undefined) {
                if (state.timer !== 0) clearTimeout(state.timer)
                state.timer = 0
                state.panel = null
              }
              tracked.delete(pre)
            }
            for (const panel of panels) {
              if (!panel.isConnected) panels.delete(panel)
            }
          }

          /**
           * One code block: classify, decide whether it needs drawing, schedule.
           *
           * @param pre a `[data-code-block-content] > pre`.
           */
          function considerPre(pre) {
            const text = sourceOf(pre)
            if (text === '' || !looksLikeMermaid(text.slice(0, CLASSIFY_LIMIT))) {
              // React can reuse a `pre` for different content (a regenerate, a
              // re-render). A panel left over from the previous source would then
              // hide the new code and show the old diagram.
              if (states.has(pre)) {
                const stale = stateOf(pre)
                if (stale.timer !== 0) clearTimeout(stale.timer)
                stale.timer = 0
                stale.text = undefined
                stale.readyText = null
                stale.failedText = null
                stale.retryAt = 0
                dropPanel(stale)
                tracked.delete(pre)
              }
              return
            }
            const state = stateOf(pre)
            tracked.add(pre)

            if (state.text !== text) {
              state.text = text
              state.readyText = null
              state.failedText = null
              dropPanel(state)
              schedule(pre, STABLE_MS)
              return
            }
            if (state.readyText === text) {
              // The panel is ours, not React's: something else can remove it (a
              // subtree rebuild, another plugin). The source still says it should
              // be there, so treat the loss as "not drawn yet".
              const panel = state.panel
              if (panel !== null && panel.isConnected && panel.parentElement === pre.parentElement) return
              state.readyText = null
            }
            if (state.failedText === text) return
            if (state.retryAt !== 0) {
              if (Date.now() < state.retryAt) return
              state.retryAt = 0
            }
            if (state.timer !== 0) return
            schedule(pre, STABLE_MS)
          }

          /** Sweep every code block: the first scan, and any structural change. */
          function scanAll() {
            for (const pre of document.querySelectorAll('[data-code-block-content] > pre')) considerPre(pre)
          }

          /**
           * Sweep only the blocks a mutation touched. A streaming reply mutates
           * one text node at a time, and a document-wide sweep 60 times a second
           * would read `textContent` of every code block in the conversation.
           *
           * @param containers content cells to re-check.
           */
          function scanContainers(containers) {
            for (const container of containers) {
              if (!container.isConnected) continue
              for (const pre of container.querySelectorAll(':scope > pre')) considerPre(pre)
            }
          }

          // --------------------------------------------------------- observation

          /** Content cells touched since the last flush. */
          const dirty = new Set()
          /** Set when a change was structural, so the sweep has to be global. */
          let wantsFull = false

          const domObserver = new MutationObserver((records) => {
            for (const record of records) {
              if (record.type === 'characterData') {
                const host = record.target.parentElement?.closest?.(CONTENT)
                if (host !== null && host !== undefined) dirty.add(host)
                else wantsFull = true
                continue
              }
              const host = record.target.closest?.(CONTENT)
              if (host !== null && host !== undefined) dirty.add(host)
              else wantsFull = true
            }
            queueScan()
          })
          domObserver.observe(document.body, { childList: true, subtree: true, characterData: true })

          // A theme switch rewrites custom properties, not the Markdown: redraw
          // what is already on screen instead of waiting for a new message. The
          // palette lives on `body` (dark is `body[data-ds-dark-theme]`), so the
          // body is the element that actually changes.
          const redrawAll = () => {
            configuredKey = ''
            for (const pre of tracked) {
              const state = states.get(pre)
              if (state === undefined) continue
              if (!pre.isConnected) {
                tracked.delete(pre)
                continue
              }
              if (state.text === undefined) continue
              // A failure can have been transient (the runtime was still loading,
              // the palette was mid-switch); a theme change is a cheap moment to
              // try once more.
              state.failedText = null
              if (state.readyText === state.text) {
                state.readyText = null
                schedule(pre, 0)
              }
            }
          }

          const themeObserver = new MutationObserver(redrawAll)
          themeObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-ds-dark-theme'],
          })
          themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-theme', 'data-dsw-theme', 'data-color-scheme'],
          })

          const scheme = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
          const onScheme = () => redrawAll()
          scheme?.addEventListener('change', onScheme)

          // ------------------------------------------------------------- styles

          const style = document.createElement('style')
          style.setAttribute('data-dsh-mermaid-style', '')
          style.textContent = CSS
          document.head.appendChild(style)

          wantsFull = true
          queueScan()

          const dispose = () => {
            if (disposed) return
            disposed = true
            domObserver.disconnect()
            themeObserver.disconnect()
            scheme?.removeEventListener('change', onScheme)
            if (scanQueued !== 0) clearTimeout(scanQueued)
            scanQueued = 0
            for (const pre of tracked) {
              const state = states.get(pre)
              if (state !== undefined && state.timer !== 0) clearTimeout(state.timer)
            }
            for (const timer of timers) clearTimeout(timer)
            timers.clear()
            tracked.clear()
            for (const panel of panels) panel.remove()
            panels.clear()
            cache.clear()
            style.remove()
            scriptEl?.remove()
            scriptEl = null
            runtime = null
            runtimePromise = null
            if (globalThis.__dshMermaidInstalled === dispose) delete globalThis.__dshMermaidInstalled
            if (globalThis.__dshMermaidInternals !== undefined) delete globalThis.__dshMermaidInternals
          }

          globalThis.__dshMermaidInstalled = dispose
          // Test seam: the DOM harness drives these without re-implementing them.
          globalThis.__dshMermaidInternals = { looksLikeMermaid, meaningfulText, sourceOf, fingerprint, STABLE_MS }
          return dispose
        }

        ctx.effect(install, `${NS}: chat decoration`)
      },
    }
  },
})
