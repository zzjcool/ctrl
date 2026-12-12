# 001 — Rename the colour families by job

Status: scheduled, not executed. Rule: §2.8.

`--fg`, `--line` and `--chart-1` name an appearance, so a misuse reads as reasonable:
`--chart-1: var(--fg)` looks fine until you notice it paints a bar in the body colour. Named by job
(`--data-seq: var(--ink-strong)`) the same line is wrong on sight.

The four target families appear 637 times across `src/web/public/*.css` (372 in `styles.css`). Every
consuming rule moves with the declaration, because the guard fails a reference that resolves in no
token block (§7). That migration is one review of its own, with the tests as the net; smuggling it
into a palette change would make one review out of two. The principle is in force now: a new token
is named for its job.
