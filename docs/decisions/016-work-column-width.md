# 016 — 1720, and width is exclusive

Rule: §1.7.

Four columns are only allowed where the conversation keeps its 400px floor: 260 rail + 440 work + 400
chat + 560 preview = 1660. The rule keeps the conservative 1720, because the floor is about the reading
column and not about the three side columns fitting exactly. Below that one of the two side columns is
open at a time, and the rule belongs to the conversation rather than to either panel: a dragged 640px
work track cannot revive a track the layout closed.

`--work` is a state value `.page` carries — 440px while the column is open, 0px in the blocks that
close it — and `splitter.js` writes it inline on that same element, which is why it cannot live on
`:root`. A zero-width column paints nothing and never scrolls the page, so a closed column costs no
track. `--rail` rides on `:root` for the same reason in reverse: `:root[data-rail="hidden"]` collapses
the track the way a drag does, and the drag writes the same property inline on `:root`.

A drag stops at the bound instead of passing through it (`--rail` 240–420, `--work` 320–640, `--pane`
360–720), and boot runs the stored number through the same clamp before it paints, so a stored width
can never open outside the range the layout supports.
