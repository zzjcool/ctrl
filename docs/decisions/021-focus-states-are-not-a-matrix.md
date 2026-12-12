# 021 — A focus picks its own next state

`review` had become a dead end: three tables and three predicates had to agree before a row could
move, so a reviewed ticket could only wait for a person, a converged goal parked in `review` instead
of finishing, and the reconciler skipped every row that was not `doing` or `blocked`.

The matrix is gone. A focus may move to any state as long as it can show the field that state asks
for (`FOCUS_REQUIREMENTS`), and the one edge still refused is a `done` landing out of thin air — from
`open` or `dropped`, where no work was ever recorded. `review` is an ordinary unsettled state now: it
can be scheduled, pumped, parked, dropped, and the ticket reconciler settles it once the dependency it
named has landed or its output is already there.

The sync origins (`applied` / `closed`) stay as labels on the write and no longer grant edges. The
proposal hook keeps its own policy (which fields it clears, which rows it skips), and a plain caller
walks the same edges the sync walks.
