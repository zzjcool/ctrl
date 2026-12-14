# 032 — A new instruction supersedes the question it replaces

`focus_amend` wrote the human's words into the item and stopped there. It filtered `job`
refs when redirect stopped a worker, but a `{kind:"user", id:"ask-…"}` ref was left exactly
as it was — and `resolveRef` says a user ref is met only when the question is
**answered**. So an item parked on a question stayed parked for good.

Focus `foc-mxmy6jyk-rqyz` (the magpie migration) is the proof. The worker finished stage 1
and asked whether to start stage 2 at `07:34:15` (`ask-mxmyik03-novt`), which made the item
`blocked`. The human's stage-2 authorisation went in 40 seconds later as revision
`rev-mxmyjf1q-q655` — the words landed in the item, the ref did not move, and the scheduler
never dispatched it. Nothing but a human noticing could break the tie, because the two
channels (a question, an instruction) had no arbitration rule.

The rule now: **the human's newest word wins, on the item it was said about.**

- `focus_amend` (both `append` and `redirect`) checks the item's `user` refs. A ref naming
  an **open** question is superseded: the question row becomes `withdrawn` with
  `closed_reason = "被 focus_amend <revision> 的新指令取代"`, the ref is dropped, and the
  item is released.
- Releasing means: a plain `blocked` item with no other refs goes to `open` (clear `why`),
  one with other refs stays `blocked` on exactly those, and the `why` is rewritten to say
  the question was replaced. An item that was not blocked keeps its state and only loses
  the ref.
- A **decision ticket** (`kind=decision`, the focus opened for a question asked without a
  `focus_id`) exists only to wait for that answer, and decision tickets are never
  dispatched. Amending one settles it `done` and supersedes the revision it just wrote —
  the instruction stays in the item's evidence instead of lingering as a pending revision
  that could never be consumed.
- Refs naming a question that is **missing or no longer open** are dead weight; the same
  amend drops them (`问句 … 已不存在 / 已是 answered`). A question that has its own
  decision ticket elsewhere is settled there too.

The trail stays visible on purpose: the withdrawal line is appended to the item's
`evidence` (`作废问句 <id>：被 focus_amend <revision> 取代（原问：…）`), the question row
keeps the reason, the tool/route reply names the voided ids, and the CLI prints
`voided <ids>`. `QUESTION_VOID_SYSTEM_KIND = "question-void"` marks the audited write.

What deliberately does **not** change:

- a question **nobody superseded** keeps blocking its item — there is no timeout and no
  sweep that releases it; silence is not an answer;
- a `{kind:"user", note:…}` ref with no question row (relay cap, self-heal exhausted, a
  dropped goal child) is not a question and is left alone;
- `answer_question` and the panel's answer/close paths are untouched: an answered question
  still releases the item, a closed one still drops it.

Recovery for rows already stuck at the time of this change is the same new instruction:
amend the item once and the stale ref is retired.
