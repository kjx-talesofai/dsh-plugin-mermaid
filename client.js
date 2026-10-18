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
    /** Rendered screenshots, keyed by source + theme. */
    const CACHE_LIMIT = 24

    const zh = {
      'mermaid.source': '查看源码',
      'mermaid.diagram': '查看图表',
      'mermaid.diagram.label': 'Mermaid 图表',
    }
    const en = {
      'mermaid.source': 'Show source',
      'mermaid.diagram': 'Show diagram',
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
     * Resolve a theme token to a concrete color. `getPropertyValue` returns the
     * raw custom-property text (`var(--x)` chains and all), which mermaid cannot
     * do arithmetic on; assigning it as `color` and reading the computed value
     * makes the browser resolve it for us.
     *
     * @param token CSS custom property name.
     * @param fallback value when the token is absent.
     * @returns a CSS color string the browser understands.
     */
    function resolveToken(token, fallback) {
      const probe = document.createElement('span')
      probe.style.color = `var(${token})`
      probe.style.position = 'absolute'
      probe.style.opacity = '0'
      probe.style.pointerEvents = 'none'
      document.documentElement.appendChild(probe)
      const value = getComputedStyle(probe).color
      probe.remove()
      return value && value !== '' ? value : fallback
    }

    /**
     * Read the live theme into mermaid's `base` theme variables, so diagrams
     * follow light/dark instead of carrying their own palette.
     *
     * @returns variables plus the pieces the caller needs.
     */
    function readTheme() {
      const dark = (() => {
        const bg = resolveToken('--dsw-alias-bg-base', 'rgb(255, 255, 255)')
        const match = /rgba?\(([^)]+)\)/.exec(bg)
        if (!match) return false
        const parts = match[1].split(/[,\s/]+/).map(Number)
        const [r, g, b] = parts
        if (![r, g, b].every(Number.isFinite)) return false
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.45
      })()

      const surface = resolveToken('--dsw-alias-markdown-code-block', dark ? '#141414' : '#f7f7f7')
      const layer1 = resolveToken('--dsw-alias-bg-layer-1', dark ? '#1b1b1b' : '#ffffff')
      const layer2 = resolveToken('--dsw-alias-bg-layer-2', dark ? '#232323' : '#f2f2f2')
      const layer3 = resolveToken('--dsw-alias-bg-layer-3', dark ? '#2a2a2a' : '#eaeaea')
      const ink = resolveToken('--dsw-alias-label-primary', dark ? '#e8e8e8' : '#1a1a1a')
      const inkSoft = resolveToken('--dsw-alias-label-secondary', dark ? '#b4b4b4' : '#4a4a4a')
      const inkDim = resolveToken('--dsw-alias-label-tertiary', dark ? '#8a8a8a' : '#6a6a6a')
      const border = resolveToken('--dsw-alias-border-l2', dark ? '#3a3a3a' : '#d8d8d8')
      const borderSoft = resolveToken('--dsw-alias-border-l1', dark ? '#2e2e2e' : '#e4e4e4')
      const accent = resolveToken('--dsw-alias-brand-primary', dark ? '#7aa2ff' : '#3a63f0')

      const fontFamily = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif'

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

    /** The stylesheet. Two rules do the work; everything else is the panel. */
    const CSS = `
.dsh-mermaid {
  position: relative;
  display: block;
  box-sizing: border-box;
  padding: 14px 12px 12px;
  border-radius: 8px;
}
.dsh-mermaid[data-state="pending"] { display: none; }
.dsh-mermaid-stage {
  display: flex;
  justify-content: center;
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
}
.dsh-mermaid-stage > svg {
  display: block;
  max-width: 100%;
  height: auto;
}
.dsh-mermaid-toggle {
  position: absolute;
  top: 4px;
  right: 4px;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
  opacity: 0;
  transition: opacity 120ms ease, background-color 120ms ease, color 120ms ease;
}
.dsh-mermaid:hover .dsh-mermaid-toggle,
.dsh-mermaid:focus-within .dsh-mermaid-toggle { opacity: 1; }
.dsh-mermaid-toggle:hover {
  background: var(--dsw-alias-interactive-bg-hover);
  color: var(--dsw-alias-label-primary);
}
.dsh-mermaid-toggle:focus-visible {
  opacity: 1;
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
/* The rendered panel replaces the source; the copy button still reads it. */
[data-code-block-content]:has(> .dsh-mermaid[data-state="ready"]) > :not(.dsh-mermaid) {
  display: none;
}
/* Showing the source puts the block back the way the renderer made it. */
[data-code-block-content]:has(> .dsh-mermaid[data-state="ready"][data-source="1"]) > :not(.dsh-mermaid) {
  display: block;
}
.dsh-mermaid[data-source="1"] .dsh-mermaid-stage { display: none; }
`

    const TOGGLE_ICON =
      '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false">' +
      '<path d="M5.75 4.25 2 8l3.75 3.75M10.25 4.25 14 8l-3.75 3.75" fill="none" stroke="currentColor" ' +
      'stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'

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

          const stateOf = (pre) => {
            let state = states.get(pre)
            if (state === undefined) {
              state = { text: undefined, readyText: null, failedText: null, panel: null, timer: 0 }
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
              scan()
            }, SCAN_MS)
          }

          // ------------------------------------------------------------ runtime

          function loadRuntime() {
            if (runtime !== null) return Promise.resolve(runtime)
            if (runtimePromise !== null) return runtimePromise
            runtimePromise = new Promise((resolve, reject) => {
              const script = document.createElement('script')
              script.src = ASSET_URL
              script.async = true
              script.setAttribute('data-dsh-mermaid-runtime', '')
              // A cached copy still fires `load`; a 304 from the Host is answered
              // from cache without one, so both paths end here.
              script.onload = () => {
                const api = globalThis.mermaid
                if (!api || typeof api.render !== 'function') {
                  reject(new Error('mermaid runtime did not expose render()'))
                  return
                }
                runtime = api
                resolve(api)
              }
              script.onerror = () => reject(new Error(`cannot load ${ASSET_URL}`))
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

          function configure(api) {
            const theme = readTheme()
            const key = JSON.stringify(theme.variables)
            if (key === configuredKey) return theme
            configuredKey = key
            api.initialize({
              startOnLoad: false,
              securityLevel: 'strict',
              theme: 'base',
              themeVariables: theme.variables,
              fontFamily: theme.fontFamily,
              // A rejected diagram must not paint an error graphic into <body>.
              suppressErrorRendering: true,
              flowchart: { htmlLabels: true, useMaxWidth: true },
              sequence: { useMaxWidth: true },
              gantt: { useMaxWidth: true },
            })
            return theme
          }

          // ------------------------------------------------------------- panels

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

            const stage = document.createElement('div')
            stage.className = 'dsh-mermaid-stage'

            const toggle = document.createElement('button')
            toggle.type = 'button'
            toggle.className = 'dsh-mermaid-toggle'
            toggle.setAttribute('aria-pressed', 'false')
            toggle.innerHTML = TOGGLE_ICON

            const label = (showingSource) => {
              toggle.title = showingSource ? t('mermaid.diagram') : t('mermaid.source')
              toggle.setAttribute('aria-label', toggle.title)
            }
            label(false)

            toggle.addEventListener('click', () => {
              const showingSource = panel.getAttribute('data-source') !== '1'
              panel.setAttribute('data-source', showingSource ? '1' : '0')
              toggle.setAttribute('aria-pressed', showingSource ? 'true' : 'false')
              label(showingSource)
            })

            panel.append(stage, toggle)
            pre.after(panel)
            state.panel = panel
            panels.add(panel)
            return panel
          }

          function mount(pre, state, svg) {
            const panel = ensurePanel(pre, state)
            panel.querySelector('.dsh-mermaid-stage').innerHTML = svg
            panel.setAttribute('data-state', 'ready')
            panel.setAttribute('aria-label', t('mermaid.diagram.label'))
          }

          // ------------------------------------------------------------ drawing

          function enqueue(task) {
            chain = chain.then(task).catch(() => {})
            return chain
          }

          function fail(state, text, error) {
            state.failedText = text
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

            const theme = configure(api)
            const key = `${theme.dark ? 'd' : 'l'}\u0000${text}`
            const cached = cache.get(key)
            if (cached !== undefined) {
              mount(pre, state, cached)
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

            cache.set(key, svg)
            if (cache.size > CACHE_LIMIT) {
              const oldest = cache.keys().next()
              if (oldest.done !== true) cache.delete(oldest.value)
            }
            mount(pre, state, svg)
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
              if (sourceOf(pre) !== state.text) return // a mutation rescheduled us
              if (state.readyText === state.text || state.failedText === state.text) return
              enqueue(() => draw(pre, state.text))
            }, delay)
          }

          // -------------------------------------------------------------- scans

          function scan() {
            if (disposed) return
            const found = document.querySelectorAll('[data-code-block-content] > pre')
            for (const pre of found) {
              const text = sourceOf(pre)
              if (text === '' || !looksLikeMermaid(text)) continue
              const state = stateOf(pre)
              tracked.add(pre)

              if (state.text !== text) {
                state.text = text
                state.readyText = null
                state.failedText = null
                dropPanel(state)
                schedule(pre, STABLE_MS)
                continue
              }
              if (state.readyText === text || state.failedText === text) continue
              if (state.timer !== 0) continue
              schedule(pre, STABLE_MS)
            }
          }

          // --------------------------------------------------------- observation

          const domObserver = new MutationObserver(() => queueScan())
          domObserver.observe(document.body, { childList: true, subtree: true, characterData: true })

          // A theme switch rewrites custom properties, not the Markdown: redraw
          // what is already on screen instead of waiting for a new message.
          const themeObserver = new MutationObserver(() => {
            configuredKey = ''
            for (const pre of tracked) {
              const state = states.get(pre)
              if (state === undefined) continue
              if (!pre.isConnected) {
                tracked.delete(pre)
                continue
              }
              if (state.text === undefined) continue
              if (state.readyText === state.text) {
                state.readyText = null
                schedule(pre, 0)
              }
            }
          })
          themeObserver.observe(document.documentElement, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-theme', 'data-dsw-theme', 'data-color-scheme'],
          })

          const scheme = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null
          const onScheme = () => {
            configuredKey = ''
            for (const pre of tracked) {
              const state = states.get(pre)
              if (state === undefined || !pre.isConnected) continue
              if (state.text !== undefined && state.readyText === state.text) {
                state.readyText = null
                schedule(pre, 0)
              }
            }
          }
          scheme?.addEventListener('change', onScheme)

          // ------------------------------------------------------------- styles

          const style = document.createElement('style')
          style.setAttribute('data-dsh-mermaid-style', '')
          style.textContent = CSS
          document.head.appendChild(style)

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
          }

          globalThis.__dshMermaidInstalled = dispose
          // Test seam: the DOM harness drives these without re-implementing them.
          globalThis.__dshMermaidInternals = { looksLikeMermaid, meaningfulText, sourceOf, STABLE_MS }
          return dispose
        }

        ctx.effect(install, `${NS}: chat decoration`)
      },
    }
  },
})
