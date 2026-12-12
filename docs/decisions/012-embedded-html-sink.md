# 012 — One markup-string sink

Rule: §10.

A fenced `html` block is the one place the client runs a document the reader wrote. The source is the
message text and nothing else — no route serves embedded HTML, no column stores it, no second fetch —
and `markdown.js` emits a host carrying the escaped source that `html.js` turns into `iframe.srcdoc`.
Both steps cache by source string because a message is re-rendered on every reveal frame; parsing in
the timeline instead would re-parse and re-create a frame per animation frame, and an unclosed fence
would run half a document the reader is still typing.

`allow-scripts` exactly. `allow-same-origin` is never emitted: a frame carrying both can reach its own
sandbox attribute and remove it, which is documented as equivalent to no sandbox at all, and the first
thing a hostile message would do is drop its own fence. The other tokens stay off at a smaller scale:
the frame may draw and compute, never steer the page around it, raise a dialog, or hand the reader a
file. `connect-src 'none'` and `form-action 'none'` stop it calling the app's own API with the
reader's cookies; `base-uri 'none'` stops a `<base>` from re-basing relative URLs onto the app's
routes; inline-only `script-src` keeps it from becoming a loader for remote code. Images, media and
fonts may come from anywhere, because a pixel cannot read the page.

The height is measured, not designed, which is why it is the one length allowed off the 4px grid, and
why it is written inline on the frame instead of becoming a token. `srcdoc` is the only markup-string
sink the guard allows, as a literal exemption with this reason attached; the rest of the client builds
nodes.
