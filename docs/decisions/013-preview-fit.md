# 013 — The preview fit covers the panel, not just its width

Rule: §11.

A document wider than the panel is laid out at the width it was drawn for and scaled by one factor.
The width factor alone is not enough: a 1440×900 deck in a panel body of 560×700 lands at 560/1440
(39%) and leaves a band under it. So the panel also compares the reported height with its own body
height and, when the width-scaled height is the shorter of the two, takes the body height over the
document's height and uses the larger factor — 700/900 here, which fills the panel instead of
shrinking to a third of it.

The check only decides how far a document that had to be shrunk is shrunk. A document that already fits
the panel's width keeps its own scale and is never magnified, so nothing that fits today gains a
sideways scroll.

`transform: scale` is the mechanism and its cost is paid where it is incurred: a scaled frame keeps its
layout size, so the height it reports is the unscaled one, and the panel writes the wrapper's height as
that number times the same factor. The wrapper (`.html-embed`, `position: relative; overflow: auto`)
scrolls sideways when the height factor lays the frame out wider than itself, inside the panel — a
390-wide phone reads the same deck by scrolling it under its own column rather than widening the page.
The fit is re-run when the panel's own width or height moves by more than 40px, and it is never
animated: §8.5's "an embedded page only fades and lifts" is about an arrival, not a number that keeps
the page whole.
