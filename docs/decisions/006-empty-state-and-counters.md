# 006 — One line, and no invented numbers

Rules: §1.2 and §1.3.

The focus empty state is the whole rule in one 21-character sentence: it names the region, the field
(`在上方输入`) and the key (`回车`). A second line would be a second instruction; if the line needs
two clauses to be understood, the affordance is wrong, not the copy. It stays on `.panel-empty`
because an empty list is not a failure, and a failure keeps `.panel-note.is-fail` — that pair is what
makes a placeholder, an empty list and an error tellable apart at a glance. It points at what is
already on screen: no button, no second entry point.

Counters follow the same principle from the other side: `—` is the absence of a measurement and `0`
is a measurement, so a phone that shows `workers 0` while the job list is in flight tells the user
something false. The four rail counters are one measurement taken once by `GET /api/counts`, so they
arrive together and fail together; a field the server could not compute is `—` on its own. The inbox
is counted because it is something the server measures for the agent, but the rail paints four of its
five fields — the questions themselves are on the focus panel (§1.12).
