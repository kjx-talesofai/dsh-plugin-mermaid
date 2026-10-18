# dsh-plugin-mermaid

Draws ```` ```mermaid ```` code blocks in DSH replies as diagrams — including
while the reply is still streaming.

## What it does

The model writes a fenced block:

````text
```mermaid
flowchart LR
    A["工作区"] --> B["暂存区"] --> C["仓库"]
```
````

You see the diagram, under a small bar that names it and offers **源码**
(source) and copy. The block's own "Code block" banner is hidden while the
diagram is shown, because the plugin never touches the `<pre>` React owns — it
adds a sibling and hides the original with CSS.

**Copy follows the view.** With the diagram on screen the button puts a PNG on
the clipboard (2–3× the drawn size, on the block's own surface colour, so it
pastes into a document without a transparent-background surprise); with the
source on screen it copies the Mermaid text. Browser clipboards will not take an
SVG reliably, so the diagram is drawn through a canvas first — which is also why
Mermaid runs with `htmlLabels: false`: `foreignObject` HTML does not survive that
trip.

## Why this is not a Markdown plugin

There is no slot between "Markdown" and "code block". The only seat a plugin can
take is the whole `assistant-step` node, and taking it would mean re-implementing
Markdown — file links, image lightboxes, KaTeX, syntax highlighting, copy
buttons, sticky banners — to add one block type.

So the plugin decorates the primitive's own markup instead:

```
div.md-code-block
  div[data-code-block-banner]      ← language label + copy (left alone)
  div[data-code-block-content]
    pre                            ← the source (left in place, hidden by CSS)
    div.dsh-mermaid                ← the one node the plugin adds
```

The coupling is that markup. `tests/dom.test.mjs` drives a stand-in with the same
shape in a real browser, so a change to it fails loudly here instead of silently
drawing nothing.

## Why streaming needs care

DSH renders a live reply with an incremental Markdown renderer: every completed
block is parsed once and its React elements are cached, so only the growing tail
is re-rendered on each token. That gives one precise rule:

> never draw the tail; draw only a source that has stopped changing.

A block is drawn after its source has been unchanged for 220 ms. While tokens
flow the timer keeps resetting; when the fence closes and the next prose starts,
the block freezes, and the diagram appears mid-reply — no waiting for the turn to
end. If a model pauses inside an open fence, nothing is drawn, and a source
Mermaid rejects leaves the code block exactly as it was.

Rendered diagrams are cached by source + theme, so a re-render (React rebuilding
the message, a theme switch) costs no Mermaid work.

## Where Mermaid comes from

The browser half asks the Host for `/api/mermaid.asset.js`; the Host serves the
`mermaid.min.js` from this package's own dependency tree over the same
authenticated, same-origin channel as the rest of the Web UI. It is a 3.4 MB
script, so it is fetched the first time a diagram is seen, not on every page
load, and revalidated with an ETag.

## Limits

- Diagrams are rendered in the browser only. A DSH client without the plugin (a
  phone on an old tab, `--no-client` tooling) shows the code block.
- Mermaid's `strict` security level is used: HTML labels are sanitized, and
  click-to-activate links are not available.
- A diagram Mermaid rejects is not decorated at all. The reason is logged to the
  browser console (`[mermaid] …`); there is no inline error row, because during
  streaming an incomplete diagram would flash one.
- No per-block history: the panel is a view of the file's Markdown, not a record.

## Install

Install it with the Plugin Manager — point it at this directory, or run
`plugin_manager` `install_bundle` with the absolute path.

A new bundle activates through HMR, but the client module is a page script:
**reload the window (`⌘R`)** after installing or upgrading, or the plugin stays
inert until the next launch.

## Tests

```bash
npm test        # classifier, loader contract, patch/manifest consistency
npm run test:dom  # headless Chrome: `:has()` hiding, real Mermaid output, the streaming sequence
```

`test:dom` skips when no Chrome or Chromium is installed.

## Licence

MIT.
