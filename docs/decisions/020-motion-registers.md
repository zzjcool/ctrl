# 020 — Four registers, one arrival

Rule: §8.5 and §8.6.

`--motion-fast` (120ms) is a control changing its own state; `--motion-base` (220ms) a structural move
such as the phone sheet, the rail or a preview panel, on `--ease-out` so a full-height slide decelerates
into place; `--motion-slow` (240ms) a block arriving in the transcript, which is a large thing landing
on a page that was still, also on `--ease-out` (the curve that decelerates into its resting place).
A panel that arrives in 120ms reads as a glitch and a hover fade that takes 220ms reads as lag, so the
wrong register is a defect.

The 140ms and 160ms that once sat between them had no basis of their own and were folded into the
nearer register: the two chevrons and the toast onto fast, the thinking disclosure onto base. The
structural register moved from 170ms to 220ms so the phone sheet and the rail no longer snap.

An arrival plays once, on the frame its block is inserted, never on a repaint of the same block —
that is a flicker, not an arrival. The gate is the `data-fresh` attribute the client writes when it
appends a block; a block without it matches no rule and cannot replay, and the attribute comes off on
the block's own `animationend`. A block rewriting its own text (the tail a stream is still growing) is
not an arrival and carries no mark, or the last paragraph of a reply would restart its fade on every
chunk.

The card register is the one deviation in the parameters: a card fades and scales slightly (0.975)
while an embedded page only fades and lifts, because a scale puts the frame on a compositing layer its
document would repaint behind.
