# 008 — 900 and 919 are two axes

Rule: §7.1.

`rail` (900/901) is the collapse of the left column. `phone` (919/920) is the phone's geometry: the
work column leaves, the preview takes the sheet shape, and nothing is left to drag. A 912px viewport
is wide enough for the rail column and too narrow for a third column beside it, which is exactly what
901–919 paints.

They were once described as one: prose said the rail *is* the phone's one sheet below 920px while the
rail only stopped being a column below 900. The numbers were never wrong; the sentence was. Both now
have a row, and the row's axis names which half it is.

Width is one axis, so its `max-width` side is the narrow half and its `min-width` side is the same
split one pixel up. `tests/unit/styles-single-definition.test.ts` checks the pairing, so a third phone
number cannot arrive unnoticed.
