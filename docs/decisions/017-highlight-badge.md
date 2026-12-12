# 017 — The badge is a subset, not a counter

Rule: §1.4.

The focus row and the rail toggle carry one 6px `--fail` dot, drawn only while a focus item is
`blocked` on an unanswered `user` wait — the set that cannot move without the reader. `#focus-count`
counts every active item, so the two may disagree, and they answer different questions: the badge says
"is anything mine", the number says "how much is there".

A wait on a `signal`, a `job` or a `proposal` clears itself and lights no badge. A dot that lights for
the world trains the reader to ignore the one that is about them. The dot wears the ink
`.focus-item[data-state="blocked"]` already uses for that state, so the two marks agree.

`.aside` hides itself when the rail collapses, so the toggle carries the same badge from the same
measurement. Its `aria-label` names the count (`导航（2 项待处理）`), because a dot alone is colour and
colour alone is not a state. On the phone the toggle is the hump: while a wait is up it drops its
chevron and shows one 6px `--accent` dot on the hump's centre, the single mark the hump leaves room for.
