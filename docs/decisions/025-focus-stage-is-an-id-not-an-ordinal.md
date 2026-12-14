# 025 — A stage is a plan id verbatim, and a done row lands on the last one

Two silent lies had the same shape: the worker's `nextStage` was checked against the plan
and, when it did not match, dropped on the floor (`focus-advance.ts:220`), so the stage
never moved; and `done` never touched the stage at all, so a finished item kept reading
"step 1 of 4". In the live database 61 of the 75 planned items had parked on their first
stage, most of them because a worker wrote `"2"` or `"s3"` where the plan carried `s1..s3`.

The field is not a description. It is the row's position in its own plan, and the plan is
the only thing that can say what the legal values are. So the relay now matches `nextStage`
against the plan ids exactly: a match moves the stage, a miss parks the item as blocked on
the human with the legal ids in its `why` and its notice (`stage "2" 不是计划里的阶段 id：
nextStage 必须原样照抄计划里的某个 id（合法 id：s1, s2, s3）`), and the relay budget, the lease
and the revision bookkeeping are left untouched — no partial write, no guessed ordinal, no
prefix match. A focus without a plan has
no legal id to name and no stage to display; there the field is ignored, because parking a
relay on a cosmetic field would strand work that never had a plan to lie about.

The freeze that keeps a done row's plan and stage from moving still holds after the landing.
Only the move into `done` is exempt, and it lands on the plan's last stage: `done` with a
plan means the plan finished, so `3/3` is the only honest reading. A planless done has no
stage and stays that way.

The context had the same gap. The task book printed `计划：1. 接线 → 2. 补测试` — positions
without ids — while asking for a stage id, so a worker had nothing to copy. It now prints
`计划：1. wire 接线 → 2. test 补测试` and says the rule in one line, and the `focus_set`
description, the `stage` schema and the persona all carry the same sentence with the
counter-example (`s2`, never `2`).
