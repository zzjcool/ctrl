# 024 — The preview opens as its own page, and that page is still sandboxed

Rule: §11.

The owner asked for the preview to leave the frame: `#preview-panel` shows an agent's html inside ctrl,
and they wanted that same file as a page of its own. The cheap version is a link to
`/api/preview?path=<basename>` and nothing else. That version is a privilege escalation: the file is
served from ctrl's own origin, so a top-level `document` there reads `localStorage` (auth token, theme,
palette), calls `/api/**` with the browser's own cookie, and owns every same-origin power ctrl has. A
fenced `html` block already lives in `iframe[sandbox="allow-scripts"]`; a plain tab has no such box.

## The route carries the box

`/api/preview` now answers with `Content-Security-Policy: sandbox allow-scripts; …` — the policy
`html.js` already writes for the embedded frame, with `sandbox` in front of it. The browser turns the
document into an opaque origin, so:

- `window.origin` is `null`; `localStorage`, `sessionStorage`, `document.cookie`, `indexedDB` and
  `caches` all throw `SecurityError`;
- `location.origin` still prints the URL's origin. That is a property of the URL, not of the document's
  security origin, and reading it as "not sandboxed" is the one wrong conclusion the API invites;
- `connect-src 'none'` (already in the shared policy) refuses the page's own `fetch`, so it never even
  reaches the network to be refused a cookie;
- inline `script` still runs, which is what makes a preview worth opening — the isolation is origin and
  capability, not execution.

The sandbox rides on **every** response the route serves rather than on a second "standalone" route. The
panel reads the same bytes through `fetch`, which no CSP header can affect, so one route keeps one code
path and no caller can obtain the file unsandboxed. The directive is exactly `allow-scripts`; never
`allow-same-origin` (that alone would undo everything above), `allow-top-navigation`, `allow-popups`,
`allow-modals`, `allow-forms` or `allow-downloads`.

## The entry is a link, not a button

The head gained `<a id="preview-open-tab">` with `target="_blank"` and `rel="noopener noreferrer"`
between the file name and 全屏. An anchor is what a browser, a phone and a long-press already know how
to open in a tab; a `window.open` button would be the same thing with fewer affordances and a popup
blocker in the way. Its `href` is written when a preview opens and dropped when it closes, so a closed
panel offers no page to open. It wears the shared `.icon-btn` chip — 40px above 900px, 44px at or below
it — like the back chevron, the toggle and the refresh control beside it, draws the `external` glyph
(18×18 body in a 24×24 frame, 1.5 stroke, `currentColor`), and is named 在新标签页打开 for the same
reason every icon-only control is.

## What was measured

A document was written to `~/.ctrl/preview/demo.html` that probes its own origin, storage, cookie,
indexedDB and a credentialed `fetch('/api/v1/agent/events')`, and prints one row per probe. Opened
through the new entry in a real Chrome: `window.origin` reads `null`, four storage APIs throw
`SecurityError`, the fetch rejects with `TypeError`, the inline script runs. The same `fetch` from
ctrl's own page in the same browser answers `200` with one event, which is the control that says the
refusal is the sandbox and not a broken server.
