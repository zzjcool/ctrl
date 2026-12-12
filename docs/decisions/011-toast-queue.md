# 011 — The toast is a queue

Rule: §8.14.

Three visible is the smallest count that lets a failure, a success and the next act's failure be told
apart without stacking a wall over the transcript; with three slots turning over together, an
eight-entry cap bounds the worst wait to two dwell windows (7.2s), the longest a message can sit unseen
and still describe what the reader just did. A ninth arrival therefore drops the oldest *waiting*
entry: an entry already on screen is a message the reader has begun reading. There is no
error-over-success priority — reordering makes the screen claim an order the acts did not have, and
the cap already bounds an error's wait.

The host is out of flow on purpose. An in-flow host is a row the composer gains while entries are
visible and gives back when they leave, so every toast moves the transcript under the reader's eyes —
up to three rows, twice per message, without the reader touching anything. A `position: static` toast
host is a defect, not a variant.

The layer floats and does not cover: it takes the composer box's width from its two insets, is at most
three rows, and is `pointer-events: none` so only an entry takes the click that dismisses it. `z-index:
21` puts it above the jump pill's dock (20) and below the unlock gate (80). The one accepted overlap is
the jump pill itself: a message nobody can read is the worse of the two failures, and the pill can be
pressed again the moment the entry leaves.

3600ms is a named constant in `api.js` (`TOAST_DWELL_MS`), not a token. `§7`'s `--motion-*` names are
the three one-shot CSS registers plus the ambient period and the ring; stretching one to 3.6s or
minting a sixth for a JavaScript timer would make the motion table stop meaning what it says. A JS
dwell time has no rendering job and belongs to the queue that schedules it.

This decision is re-opened by a number, not by a mood: an entry that wraps onto a second line, a
fourth visible slot, or copy that runs past the ellipsis in what the client actually sends today each
turn three rows into a wall over the transcript, and each is the signal to re-open this file.
