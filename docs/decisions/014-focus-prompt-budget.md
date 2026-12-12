# 014 — The focus block pays rent in rows

Rule: §12.

A visible item is worth more than a longer field. One line per item carries id, key, state, text, age
and evidence, and a blocked row's why is clipped to 40 characters. Adding `key=` and `why=` already
costs rows inside the same 2500-character budget: the same budget holds fewer items than before,
because every field that rides along on a row is a row the agent cannot see. So a new field is added
only when it replaces one, or when the block still fits the same row count.

`focus_list` sits in the request every turn whether it runs or not — its schema and description are
about a thousand characters of standing context. That cost is accepted because the tool is the
agent's only way to read the list back, and the persona therefore names it as the answer to one
question ("is this work already open?") instead of a step before every write: a `focus_set` that
repeats the same key answers that question for free, while a `focus_list` before each write pays twice.

`recall` pays the same standing cost and is held to a budget: description ≤600 characters, whole
parameter schema ≤900 (about 1480 together), against the 2076 (875 + 1201) its first draft cost and
the 1026 `focus_list` costs. The tool is worth more than a line of prose because it is the only way
back into the library, and less than a wall of it because the persona already says when to reach for
it. `tests/unit/recall.test.ts` fails when either budget is crossed, so the price is visible in review
rather than only in a bill.
