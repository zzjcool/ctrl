# 017 — Wait dot and unread badge are separate marks

Rule: §1.4.

The focus row carries two independent indicators. A wait on the reader is an 8px `--danger` dot with a
surface ring, drawn only while a focus item is `blocked` on an unanswered `user` wait (`waiting_human` /
`ask_user` / `blocked_user`), never for review, running or deliveries. Unread deliveries are a numeric
capsule — `--fg` on `--bg`, `--text-micro`, 16px high, `99+` above 99, hidden at 0, `—` before
measurement — and never use `--danger`.

A wait on a `signal`, a `job` or a `proposal` clears itself and lights no wait dot. The focus row no
longer carries the active-focus count; active counts stay in the panel heads and status bar.

`.aside` hides itself when the rail collapses, so the sidebar toggle and the phone hump carry the same
`--danger` wait dot from the same measurement. The toggle's `aria-label` names the count
(`导航（2 项待处理）`), because a dot alone is colour and colour alone is not a state. On the phone the
toggle is the hump: while a wait is up it drops its chevron and shows one 6px `--danger` dot on the
hump's centre.

In the expanded rail and phone drawer `.side-marks` sits at the row's right with the capsule and the dot
side by side; in the collapsed 64px rail it pins above the icon's upper-right corner with the dot at the
corner and the number immediately left. Hover and keyboard focus use the one shared `.rail-tip` beside
the collapsed row (`focus · N 条未读 · M 项待处理`), never a native `title`.
