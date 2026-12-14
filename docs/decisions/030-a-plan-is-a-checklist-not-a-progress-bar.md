# 028 — A plan is a checklist, not a progress bar

Every planned row read "step 1 of N" for its whole life. The renderer was innocent:
`focus-stage.js` looks the stage up by id and prints `i/n` from the row's own column, and an
unknown id prints no number at all. The column is what said 1.

It says 1 because a plan has three writers and none of them runs while a worker works:

1. the write that **opens** the plan puts the stage on `plan[0]`
   (`focus-progress.ts:121-129`, `opensAtFirstStage`);
2. the write that **finishes** it puts the stage on `plan[last]`
   (`focus-progress.ts:131`, `finishing`);
3. a **relay** (`outcome.next`) puts it on `nextStage`, validated against the plan ids
   (`focus-advance.ts:180`, `resolveNextStage`), which is the only write that can land a
   middle id at all.

A worker holds no focus tool — the child `pi` is spawned without one (`pi-adapter.ts:34`
passes `--tools` only when a frame sets it, and nothing does) — so a worker cannot move its
own row mid-run. One dispatch carries the whole plan inside a single job, and the only stage
write that job produces is the one the server makes when it settles. Measured on the live
ledger at 2026-12-14T07:22Z: 129 planned rows, **71 never recorded a stage write, 57
recorded exactly one, one recorded two, none recorded three**; of the 59 transitions ever
written, **54 landed on the plan's last stage** and 5 on a middle, and 37 of the 59 were
written within three seconds of a job settling. Every `doing` row sat at index 0. A 4-step
plan therefore had two reachable readings — `1/4` for as long as it ran, `4/4` the instant it
finished.

So `1/4` was true in the narrow sense (the last write put it there) and false in the sense
the card invited: a filled quarter of a bar is a measurement, and nothing measured anything.
The fraction also has two meanings that cannot be told apart — at open it names the step
about to start, at finish it names the step just done.

The card now tells the two apart by what the row can prove. `i/n` and the bar are drawn only
when something moved the plan between dispatches — `relayCount > 0` — or when the item is
`done`, where the whole plan finished. Otherwise the chip names the step the dispatch opened
on and the line reads `计划 4 步`, with the plan behind the fold marking that step. The
detail's 阶段 row follows the same rule. A plan that *is* relayed keeps its fraction, so the
one measurement the system really has is still shown.

Making the number move mid-run is a different fix, not this one: it means one dispatch per
stage (the `next` contract already carries `nextStage`) or a write-back tool on the worker.
Both cost a job or a protocol change per stage, and neither is a rendering decision.
