# 019 — The run panel lives inside the composer box

Rule: §8.8.

The line that says what the turn is doing does not live in the transcript. It is the composer's first
row, inside the box and above the input, sharing the box's border, radius and shadow, separated from
the input by one hairline, with 停止 at its right end.

The price is a shift, paid on purpose: while the panel is hidden the box holds the input row alone,
and the moment a turn starts it shifts the input by one row — 38px down, 38px back when the turn
settles, which the CDP measurement reads against the box's own offsetHeight.

An earlier design put this line in an overlay above the box so the input never moved. The fused box
gives that up because a status line floating over the transcript and an input typed at one fixed y read
as two unrelated objects. The jitter the overlay was built to avoid was per-wrapped-line; this is once
per turn.

`--motion-pulse` is the ambient period, and the ring is the one thing that does not breathe: a ring
that pulses says "something is happening in here" and stops there, while a ring that turns says "this
is still in flight" for as long as the turn lasts, which is what the panel actually knows. Linear,
because a rotation that accelerates has a beat in it and an ambient mark with a beat reads as progress
toward a known end. It carries no per-phase icon: the words beside it are the stage.
