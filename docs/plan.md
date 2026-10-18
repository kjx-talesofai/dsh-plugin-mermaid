# dsh-plugin-mermaid — design record

## 1. The ask

A reply contains

````text
```mermaid
flowchart LR
  A --> B
```
````

and DSH shows the code. It should show the diagram — and it should do so while
the reply is still streaming, not after the turn ends.

The example that started this: session `session-f52721af-e16e-4f59-ad8c-0fc836551874`
("科普 Git 的命令和工作流") wrote **14** Mermaid fences. All 14 rendered as text.

## 2. What the shipped renderer actually is

Read from `@deepseek-ai/dsh-web-frontend/dist/assets/index-*.js` (bundled
`@deepseek-ai/dsh-client-ui-primitives`):

- `MarkdownText({ text, streaming, labels, … })` renders a hand-written
  mdast → React walker. There is no `components` prop, no plugin registry, no
  "custom fence" hook.
- A `code` node goes through `QF` → the `CodeBlock` primitive (`rw`), which emits

  ```html
  <div class="… md-code-block">
    <div data-code-block-banner>… language label, copy …</div>
    <div data-code-block-content>
      <pre class="shiki …"><code>…</code></pre>
    </div>
  </div>
  ```

- That markup is the only stable thing to attach to. The class `md-code-block`,
  and the two `data-code-block-*` attributes, are written by the primitive
  itself, not by the plugin.

### The streaming renderer, and why it decides the design

`MarkdownText` has two paths. When `streaming` is true it uses an incremental
renderer (`fU` in the bundle) that:

1. parses the text incrementally and splits it into **frozen blocks** (complete,
   parsed once) and a **tail** (the last, still-growing block);
2. converts frozen blocks to React elements **once**, and keeps those element
   objects in an array;
3. re-renders only the tail on each delta.

Step 2 is the important one. On every token the container re-renders with
`[...frozenElements, newTail]`; the frozen elements are the *same objects*, so
React sees identical props and bails out of those subtrees. Their DOM is not
touched again.

That gives one precise rule:

> **Never decorate the tail. Decorate a block that has stopped changing.**

The tail is re-rendered every token, so anything injected there is destroyed
within a frame (and mermaid would be asked to render a half-written diagram
dozens of times a second). A frozen block is stable for the rest of the stream,
so a node added next to it survives — and survives the final settle in the common
case, because the `pre` element is updated in place rather than replaced.

The same rule covers the two awkward cases for free:

| Situation | Source changes? | Result |
|---|---|---|
| Reply streaming, model inside the fence | every token | no timer fires, nothing drawn |
| Fence closed, prose continues | block froze | drawn immediately, mid-reply |
| Model pauses inside an open fence | no, for < 220 ms | nothing drawn |
| Model pauses for longer | **yes** | draw; if the source then grows, the panel is dropped and redrawn |
| Turn ends | no | drawn |
| Theme switched | no | redrawn with the new tokens |

## 3. Why not a slot

The slot tree has no seat between "Markdown" and "code block". The nearest
seats are:

- `conversation.chat.node` keyed `assistant-step` — replaces the **entire**
  assistant body. Taking it means re-implementing Markdown: file links that open
  the right sidebar, image lightboxes, KaTeX, Shiki highlighting, copy buttons,
  tables, footnotes, sticky code banners. One block type is not worth that, and
  it would freeze every future renderer improvement.
- `conversation.chat.reasoning.body`, `conversation.chat.assistant-actions`,
  `conversation.chat.message.images` — different parts of the row.

So the plugin decorates instead: **one node added inside
`[data-code-block-content]`**, and **one CSS rule** that hides the `pre` while
that node is ready. It never removes, moves, or rewrites a node React owns. The
copy button keeps reading the hidden `pre`'s `textContent`, so it keeps working;
the language banner stays where the renderer put it.

`references/practices.md` says not to write DOM outside your component. This is
the one place where the honest options are "violate that narrowly" or
"re-implement Markdown"; the violation is bounded to one appended node with no
mutation of React's nodes, and `tests/dom.test.mjs` pins the behaviour.

## 4. Detection: the fence label is not in the DOM

`CodeBlock` prints the language only when the language is a highlighting one
(`R_(lang)`); `mermaid` is not, so the banner shows the generic "代码" label and
the `<code>` element carries no `language-mermaid` class. The fence label is
effectively invisible.

So detection is by content: the first meaningful line must be a Mermaid diagram
keyword, after stripping a YAML frontmatter block, `%%` comments, and
`%%{init}%%` directives. `graph`/`flowchart` additionally require a direction,
because `graph = build_graph()` is a Python line. Mermaid's parser is the real
judge: a candidate that does not parse leaves the code block untouched.

## 5. Theme

Mermaid is configured with `theme: 'base'` and theme variables resolved from the
live `--dsw-alias-*` tokens. Token values are read with a probe element
(`style.color = var(--token)` → read the computed color) because
`getPropertyValue` returns unresolved `var()` chains, which Mermaid's colour
arithmetic cannot use.

**The probe has to live inside `body`.** The first version appended it to
`documentElement`, which is above the palette: DSH installs the custom properties
on `body` (and dark is a separate `body[data-ds-dark-theme]` rule), so every
`var()` was invalid at computed-value time, every colour fell back to the
inherited text colour, and a real diagram came out as a field of solid black
boxes. The probe now goes inside the panel we own, which sits in the same scope
as the code block; a second probe for a token that cannot exist tells a missing
token apart from an inherited colour, so an absent token uses this file's own
fallback instead of whatever it inherited.

Light/dark comes from `body[data-ds-dark-theme]` with a luminance fallback. The
theme observer watches `body` (class, style, that attribute) and
`documentElement`, and a scheme change redraws everything already on screen.

## 6. Where the runtime comes from

`mermaid.min.js` is 3.4 MB. It is a real dependency of this package, and the Host
half serves it at `/api/mermaid.asset.js` behind `connection.admit` — the same
authenticated, same-origin channel as the rest of the Web UI.

- Not a CDN: the renderer would change without the plugin changing.
- Not inlined in `client.js`: that bundle is fetched on every page load, before
  any diagram exists.
- `cache-control: no-cache` + ETag: the URL is stable across versions, so
  `immutable` would pin an old renderer for a year; a 304 costs a few bytes.

## 6b. The header

The code block's own banner labels a Mermaid fence "Code block", because the
language is not one the highlighter knows, and it offers a copy button but no way
back. While a diagram is shown the plugin hides the banner wrapper — the same
`display: none` trick, no node moved — and the panel carries its own bar:
"Mermaid", a copy button, and a **源码 / 图表** toggle. The toggle is always
visible: hiding a control until hover is how the first version shipped a diagram
with no obvious way back to the text.

## 6c. Copy

The control copies what is in front of the user: a PNG while the diagram is
shown, the Mermaid source while the source is shown. The button's title follows
the mode (`复制图片` / `复制源码`), so the two never have to be guessed.

An SVG cannot be put on a clipboard reliably (Chromium accepts `image/png` and
`text/html`; `image/svg+xml` is not a supported clipboard flavour), so the
diagram is serialised, loaded through an `<img>`, and drawn into a canvas at 2–3×
the natural size. That path is exactly why `flowchart.htmlLabels` is `false`:
`<foreignObject>` content does not render when an SVG is used as an image, so a
diagram built from HTML labels would rasterise with empty boxes.

The canvas is filled with `--dsw-alias-markdown-code-block` first, so a diagram
from a dark theme pastes as a dark card rather than light text on transparency.
If the image write fails for any reason the code falls back to copying the
source; a button that silently does nothing is worse than one that copies the
next-best thing.

## 7. Failure behaviour

- A source Mermaid rejects: no panel, the code block is left exactly as the
  renderer made it, one line to the browser console. No inline error row, because
  during streaming an incomplete diagram would flash one.
- The asset cannot be served: the same silent fallback, plus a Host log naming
  the missing file (`mermaid asset unavailable: …`).
- Two installs (reload, HMR): the previous install is disposed first.
- Uninstall: observer disconnected, every panel and the stylesheet removed.

## 8. Evidence

- `npm test` — 18 checks: classifier cases, loader id, locale injection, patch
  shape, manifest/files/exports, route-path agreement, runtime file present,
  nothing appended to `document.body`, install/dispose leaves no style, observer,
  or global behind; plus the Host half driven for real (200/304/405/401/403/503,
  HEAD, weak and list ETags) and the module resolution that finds the Mermaid
  build in a pnpm virtual store.
- `npm run test:dom` — 33 checks in headless Chrome against a stand-in for the
  primitive's markup, with the palette installed on `body` the way DSH installs
  it: a flowchart and a sequence diagram draw, the node fill comes from the
  theme token (and is never `fill="#000000"`), plain code is untouched, the
  `:has()` rule hides the source, the copy source is still readable, the
  primitive banner is replaced rather than duplicated, the bar names the
  renderer and carries copy and an always-visible toggle, a growing source never
  gets a panel, a settled one draws, the toggle works both ways, a rejected
  source stays code, a re-mounted block draws again,
  `body[data-ds-dark-theme]` redraws with the dark palette, the SVG carries no
  `foreignObject`, copying in diagram mode writes an `image/png` that starts with
  the PNG signature, and copying in source mode writes the source text.

  The harness is driven over CDP (`Runtime.evaluate` with `awaitPromise`) rather
  than `--dump-dom --virtual-time-budget`: virtual time fast-forwards timers but
  not an image decode, which made the clipboard assertion race the rasteriser.
- Live: the row mounts (`application: applied`). The client half is a page
  script, so the window needs `⌘R` before it runs.

## 9. Adversarial review, round 1

An independent review was run against the released v0.2.0. Defects it produced
that were real, and what changed:

| Defect | Failure it would have caused | Fix |
|---|---|---|
| `loadRuntime` had no timeout | a request that is neither answered nor refused left the single render chain waiting forever: no diagram would ever draw again, silently | `RUNTIME_TIMEOUT_MS` (15 s) rejects and releases the chain |
| cache key was `d`/`l` + source | two *light* themes share the key: switching between them left diagrams in the previous palette | the key is the full resolved theme signature |
| a cached diagram mounted twice reused its original DOM ids | `url(#…)` resolves to the first copy, so removing the first panel stripped the second one's arrowheads | `rewriteIds` re-prefixes a cache hit |
| a panel removed by something else was never redrawn | the diagram vanished and stayed gone, because `readyText` still matched | the scan treats a missing or detached panel as "not drawn yet" |
| a theme switch did not retry a failed block | a block that failed while the runtime was still loading stayed a code block for the session | the theme redraw clears `failedText` |
| the rasterised canvas had no dimension cap | a very large diagram produced a canvas the browser refuses to encode | the scale yields to `CANVAS_LIMIT` before the encode fails |
| classification split the whole block into lines on every scan | a 100 kB code block cost a full string split 60×/s | only the first 4 kB is classified |
| `./node_modules/mermaid/…` was a *path*, not a resolution | every Git install (pnpm keeps dependencies beside the package) 503'd, so no diagram ever drew, while the linked checkout's tests stayed green | `resolveAssetFile()` resolves through `createRequire`, with the nested path as a fallback; a synthetic pnpm layout is now a test |
| the queued draw read `state.text` lazily | a render that had to wait its turn drew a *newer*, never-stabilised source — a partial diagram mid-stream | the timer captures the text it stabilised |
| a block whose text stopped being a diagram kept its panel | the `:has()` rule hid the new code and showed the old picture | the scan drops the panel when the source stops qualifying |
| a runtime-load failure was recorded as final | one 503 on the first diagram left that block a code block for the session | that failure is retryable, with an 8 s backoff |
| every 16 ms scanned the whole document and read every block's `textContent` | on a long conversation, a streaming reply re-serialised every code block 60×/s | scans are scoped to the content cells the mutation touched |
| the ETag compare was exact-string | `W/"…"` and lists never revalidated | weak prefix, lists, and `*` are matched |
| the copied fingerprint could go stale silently | nothing could tell a panel from a panel that outlived its source | the panel carries the fingerprint of the text it drew, and the harness asserts every panel matches |

Test-suite changes from the same round: the browser harness polls for a deadline
(`waitFor`) instead of sleeping a fixed 900 ms, so a slow machine no longer turns
a passing suite into a failing one; and four checks were added — a removed panel
returns, a cached second mount gets fresh ids, a palette change (same
light/dark) redraws, and the copied PNG's signature.

Kept as-is, with the reason:

- **A near-miss on `:has()` without a fallback.** Every Chromium since 105 and
  Safari since 15.4 supports it; the degraded behaviour (code and diagram both
  visible) is a visible bug, not a silent one.
- **Fixed 40 ms growth in the streaming check.** It encodes "the source is still
  changing", which is the property under test; making it machine-speed
  independent would mean asserting the timer instead of the behaviour.
- **`state.timer` on a block that left the DOM.** The timer fires, sees
  `!pre.isConnected`, and drops the state; a `WeakMap` key already releases it.

## 10. Open questions

- An `autoStart`-style preference is not needed; but a user who wants the
  diagrams *off* for a session must disable the bundle. A config flag would be
  cheap if it ever comes up.
- Mermaid supports `click … href` interactions; `securityLevel: 'strict'` blocks
  them. Loosening it is a security decision, not a rendering one.
- The DOM contract (`md-code-block`, `data-code-block-content`) is the coupling.
  The harness pins the behaviour, but a future DSH that renames those attributes
  would stop the plugin silently — a Host-side version probe could turn that into
  a visible warning.
