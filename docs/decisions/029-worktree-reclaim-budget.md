# 028 — A settled job's checkout is reclaimed by a schedule its arrival rate can outrun

The collector already existed (`src/server/worktree-gc.ts`): every hour it reclaimed
registered checkouts that were clean, merged into the base branch, unheld by a job or a
focus lease, and older than ten minutes; a second pass recycled the checkout of any
settled job under the agent's own `worktrees/` and `delegate/` roots. It ran from the
heartbeat tick's daily checkup hook (`src/server/diagnostics-checkup.ts:144`), throttled
by `worktree_gc_last_at`.

It did not hold the count. On 2026-12-14 06:40 UTC the delegate root held 22 directories
while the diagnostics metric read 6. The job log holds 172 jobs over roughly two days
(~3.6/hour on average) with bursts of 12 jobs in 24 minutes, and three separate leaks
outran the schedule.

## What actually leaked

1. **Leftover directories with no `.git`.** A checkout whose git metadata is gone is not
   a worktree any more, so `git worktree list` does not report it and no pass ever looked
   at it. 16 of the 22 directories were this shape, 4–20 KB each (452 KB in total), and
   their own contents say where they came from: `.audit-cwd` reads "placeholder so the
   job cwd exists again; the worktree was removed mid-audit", `.keep` reads "worktree
   removed by gc after the merge; this file only keeps the session cwd alive". A session
   whose cwd was removed recreates a bare directory so its next write does not fail —
   and nothing ever removed that directory afterwards. They are invisible to the
   diagnostics metric, which counts registered worktrees only (6 read as healthy while 22
   directories existed).
2. **The hourly cadence set the peak.** A merged branch's checkout is normally removed by
   its `job_cleanup` step, so the schedule mainly governs the *unmerged* tail — read-only jobs,
   failed jobs. One sweep per hour with a fifteen-minute recycle grace meant such a
   checkout lived 15–75 minutes: 2 were present at the audit (consistent with the average
   rate), but a 12-jobs-in-24-minutes burst alone can leave a dozen settled trees between
   sweeps, above the threshold of 10 even though every one of them was removable.
3. **Nothing looked at a process that only *cwd*'d into a tree.** `ps` argv matching and
   the server's own cwd were checked; a shell sitting inside a clean, merged tree was
   not. That is the one path where the old sweep could have removed a tree a person was
   still using.

## What the collector does now

- **Every five minutes** (`WORKTREE_GC_INTERVAL_MS`), still throttled through the meta
  stamp, still never overlapping itself.
- **A short grace when the job is provably gone.** A clean checkout whose recorded pid no
  longer exists is recycled after **2 minutes** (`WORKTREE_RECYCLE_FAST_GRACE_MS`);
  a live pid, or a dirty tree, keeps the 15-minute window. The clean+merged sweep keeps
  its 10-minute new-tree grace.
- **A `/proc` cwd gate** (`cwdHeldByProcess`) before every removal: if any process's cwd
  is the tree or inside it, the removal is skipped with reason `cwd-held`. Linux only;
  on macOS the argv and `busyDirs` checks still apply.
- **An ignored-leftover gate.** A clean tree can still hold ignored files (`secrets/`,
  `.env`, a data directory). `git status --ignored=matching` is consulted and anything
  outside a small regenerable allowlist (`node_modules`, `dist`, `coverage`, `.pi*`,
  `.gitignore`, `.github`, `.audit-cwd`, `.keep*`, `*.log`, `.DS_Store`) keeps the tree
  with reason `ignored-leftovers`, rather than committing secrets to a branch or dropping
  them. An ignored `.env` is deliberately not allowlisted.
- **Leftover directories are reclaimed, bounded by content.** For a settled job whose
  recorded path still exists but has no `.git`, the directory is removed only when every
  top-level entry is on a second allowlist: the regenerable names above plus the
  placeholder markers ctrl itself writes when a session's cwd vanishes
  (`.session-cwd-recovery`, `.keep-recovery`, `.keep-recreated`, `.keep-cwd`,
  `.worktree-restored`, `.cwd-restored`, `.probe-cwd`). Each of those holds a one-line
  note saying why it exists and nothing else. Any other entry — a stray `docs/`, a
  `.env`, an unlisted dotfile — gives the reason `stump-content` and a human decides;
  an entry is never assumed removable merely for starting with a dot.
  `git worktree prune` follows so the stale admin entry goes away too.
- **Every removal is traceable to its job.** Each recycle logs
  `recycling the checkout of job <id> at <path> (branch <b>)` before and
  `recycled the checkout of job <id> …; branch <b> kept|deleted` after; leftovers log
  the same pair. The last sweep's full decision list (removals with `jobId`, action,
  preserved flag; skips with reason) is persisted under the meta key
  `worktree_gc_last` and read back by `readWorktreeGcAudit(db)`.

## What a tree costs

Measured on a fresh delegate checkout of this repository:

| item | size | inodes |
| --- | --- | --- |
| working tree (source only; `node_modules` is one symlink) | ~21.5 MB | 1,619 (1,546 files + 73 dirs) |
| `.git/worktrees/<id>/` admin (HEAD, index, commondir, gitdir, …) | — | 7 |
| shared object store / branch refs | delta of the job's commits | — |
| leftover directory after a partial removal | 4–20 KB | 2–3 |

So a fleet of 12 checkouts is ~260 MB and ~19.5k inodes; 20 checkouts is ~430 MB. The
leftover directories are the cheap part in bytes and the expensive part in comprehension
— they are why "16 entries" and "6 worktrees" were both true at once.

## Steady state after the change

`N ≈ running + manual WIP trees + rate × fast-grace + 1 in-flight sweep`

- running is the scheduler's concurrency (observed peak 8, current 4);
- manual WIP trees are outside the collector on purpose (today 3: `ctrl-int12`,
  `/tmp/kernelq-verify`, `/tmp/verify-ctrl`);
- at ~30 settlements/hour and a 2-minute fast grace that term is ~1.

Measured after the change, the 22 directories were really 6 checkouts plus 16 leftover
directories: the collector *was* keeping the checkouts bounded (2 settled ones present at
the audit, both inside the grace), and the leak was the 16 stumps, which no pass ever
looked at. With stumps reclaimed and a five-minute cadence, the unmerged tail is
`rate × (fast grace + interval/2)` — at the measured 3.6 jobs/hour that is well under 1,
and even a 12-job burst is cleared within one or two intervals. So **~running + 3 manual
+ ~1**: about 12 with 8 running, about 8 with the current 4, versus 22 before. That is
bounded, not zero: the diagnostics threshold of 10 sits below the structural floor when
8 jobs run, so a breach there is a prompt to look, not proof of a leak.

## What is in scope, and what is not

- **In scope:** registered worktrees under `/tmp`, `/private/tmp`, `<agentHome>/worktrees`
  and `<agentHome>/delegate`, plus registered worktrees parked beside the repository root
  (`besideCheckout`), and leftover directories recorded by a settled job under the agent
  roots.
- **Out of scope:** `ctrl-int12` is registered beside the repo and dirty, so it is seen and
  skipped (`dirty`) — the right outcome. `ctrl-wt-kernelq`, `ctrl-wt-memrebuild`,
  `ctrl-wt-minimal`, `ctrl-wt-version` are `.pi-subagents`-only stumps beside the repo
  with no job record; no job owns them, so the collector reports nothing and never
  touches them. They are for a human to delete, by design: a directory nobody has a
  record of could be a hand-made experiment, and the collector only removes what it can
  attribute to a job and prove is dead.

## Zero impact on running jobs

Before any removal the collector requires all of: a recorded job, that job terminal
(`running`/`queued` skipped outright), the checkout not named by any running or queued
job, no unsettled focus lease or pending edit, no open proposal branch, the branch not
the current one nor locked, no process argv or cwd holding the path, clean content (or,
for stumps, only allowlisted content), the grace elapsed, and — for worktrees — either
git's own refusal (`git worktree remove` without `--force`) or an unmerged branch left in
place. Removing a tree never deletes a branch whose work is unmerged; a dirty tree is
committed as `wip: … job <id>` first, which by construction makes the branch unmerged and
therefore kept.

## Who may remove a checkout, and what they must leave behind

One rule: a path that removes a delegate checkout writes one line naming the job, the
path, the branch, the actor and the reason, and a path that might still be in use refuses
instead of removing. Attribution is not a nice-to-have here: on 2026-12-14 a live
worker's tree vanished with no line that named it, and the only answer the logs could
give was "not the GC".

The non-GC removals now go through one gate, `src/jobs/checkout-removal.ts`:

- **`job_cleanup`** (`src/jobs/git-inspect.ts`) still refuses the record it is handed if
  that record is running or queued, but it also reads the other job records and the
  process table. A job continued into the same checkout (`job_continue` keeps the
  original cwd) is a *different* id, so the old id looked settled while a worker was
  still running in the tree. That case now refuses with the live job's id, keeps the
  checkout and the branch, and logs why.
- **`abandonDelegate` → `discardDelegateWorktree`** (`src/jobs/tools.ts`,
  `src/jobs/delegate-worktree.ts`) is the rollback of a dispatch that never started. It
  now refuses when any process cwd is inside the checkout, any job is still running
  there, the checkout is dirty, or its HEAD is not an ancestor of the repository's HEAD
  (someone committed in a tree that was supposed to be thrown away) — those are the three
  ways a "throw this empty checkout away" can become data loss. Its removal is
  `git worktree remove` *without* `--force`, so git gets a veto.

Both log the same sentence, e.g. `删除了 checkout <path>（job <id>、分支 <b>、谁
job_cleanup、原因：…）` or `保留了 checkout <path>（…、拒绝：job <id> 还是 running…）`, to
the job log (`jobs/<id>/out.log`) and to the calling session's log. A shell
`git worktree remove` run by an agent still bypasses ctrl — git has no pre-remove hook —
but it is not silent: the tool call and its output are in the session JSONL
(`jobs/<id>/pi/*.jsonl`, `sessions/<id>/events.jsonl`), which is where that path's
who/when answer lives.
