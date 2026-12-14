# 027 — A worker is a card, and its meta line says only what the server knows

The worker page was a row: short id, a 12ch focus chip, the task, the last line,
the duration and 停止. The chip named the focus only by its id middle and the focus's
own state — whether it was doing, blocked on a stage — never reached the page. The
user picked the card from three previews (`~/.ctrl/preview/worker-page-compare.html`,
variant ③), so the page now draws one card per job: the head is the focus the job
rides (title as a button plus its state word and stage id), the body is the task, the
server's `lastLine`, and one meta line ending in 停止.

The meta line asks for model, role, branch and the token count. They were already in
each job's `meta.json`, but `/api/v1/jobs` returned ten keys and dropped all four, so
a page could not print them without guessing. The summary now carries:

- `model` — `meta.model`, else the model the provider actually answered with
  (`usage.model`); every live meta had an empty `meta.model`, so the fallback is the
  only value that is not a lie.
- `role` — the worker role (`builder` / `scout` / `reviewer`), null when unscheduled.
- `branch` — the job's own branch, null for a job that never got a worktree.
- `tokens` — `promptTokens + completionTokens`, null when the run recorded no usage.

A null is answered on the key, not omitted, so the card prints `—` per §1.3 and
§1.17: a field the server could not report is a dash, never a blank and never a
guess. Queued cards still say `排队` with the wait they tick, the last line is still
clipped to 60 characters with the whole line as its `title`, and 停止 stays on every
card.

## A running card counts what the run has spent so far

The first cut read all four fields from `meta.json`, and `usage` only lands there
when the run finalizes — so every running card printed `—` for `model` and `Token`,
the two values a person watching a job actually wants. The user asked for them
while it runs: 做，在跑时也显示模型和 token.

`jobSummary` now falls back to `liveJobUsage` (`src/jobs/live-usage.ts`) when the
meta carries no usage yet. It reads the job's own pi session log
(`<job>/pi/*.jsonl`, one `{"type":"message","message":{role:"assistant",usage}}`
line per answer) and accumulates the same numbers the settled frame reports:
`promptTokens = usage.input`, `completionTokens = usage.output`, `cachedTokens =
usage.cacheRead`, model from the last answer that named one. Those are the numbers
`meta.usage` already holds for an ended job, which is why the card does not move
when the run ends — verified against 150 live metas: the settled total and the
parsed log agree token for token.

Cost, measured rather than assumed:

- **Writes: none.** The reader never touches `meta.json`, so the runner's settle
  path and the token accounting stay exactly as they were.
- **Per poll: one `stat` and one read of the bytes appended since the last poll**
  per running job, cursor kept in a 64-entry LRU. `/api/v1/jobs` is polled every
  700ms while a worker runs (`POLL_RUNNING_MS`), a live log appends a few KB per
  minute, so a poll reads a few hundred bytes and parses at most a handful of
  lines. The first poll after a server start reads the whole session file once.
- **Runner hot path: untouched.** No timer, no flush, no extra `updateJobMeta`.
- **API payload: no new keys.** `model`/`tokens` were already in the 14-key
  summary; only their values change from `null` to a string and a number
  (about 40 bytes per running job).

A continued job shares its parent's session file, so the reader filters entries by
`timestamp >= startedAt` when `meta.continuedFrom` is set — otherwise 107 parent
answers would be reported as the child's spend. A run that never settled (killed
before its frame) keeps the count its log recorded instead of dropping back to
`—`, and a file that shrinks or is replaced starts its count over rather than
subtracting.
