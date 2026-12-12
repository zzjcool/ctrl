# 002 — Four yardsticks, not one 3:1

Rules: §2 (floor column) and §2.9.

Surfaces are measured by their share of relative luminance, not by a contrast ratio. A ratio is
`(lighter + 0.05) / (darker + 0.05)`, and the same `0.05` at both ends dominates near black and
vanishes near white: two grounds at luminance 0 and 0.007 are 1.14:1 and 0.7% apart, while two at
0.914 and 1.000 are 1.09:1 and 8.6% apart. The step twelve times larger carries the smaller ratio, so
one global floor would pass a dark rail at one twelfth the step of a light one it calls equal.

Strokes have no floor at all: a 1.2:1 hairline is still a hairline. The one stroke that is not
decoration is a control's outline, a non-text graphic, and it clears 3:1. Ink is text and takes the
text floor; data is a graphic and takes the graphic floor. One global number is why the old section
could not catch the three bugs it was written for: a divider spliced into the data scale, a body ink
spent on bars, and a single series fixed for its hue while the shape of the problem stayed.
