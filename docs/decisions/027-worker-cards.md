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
