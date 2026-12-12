# 009 — The composer's two radii and its score

Rules: §4, §5 and §8.5.

Above 900px the composer is 24, not 40. It was a 40px capsule while it held one line and a floating
pair of buttons; it now holds three stacked bands (run panel, field with toolbar, queue), and a 40px
corner on a box whose first band is 38px tall draws a capsule with a lid. 24 is the drawer's rung, and
the drawer is the same shape: a surface that arrived over the page with three things stacked in it.
Below 900px it is 16, because the phone composer never arrives — §1 strips its border, shadow and blur
there, and a 24px corner on a fill is a drawer's shape drawn around a box that no longer floats.

The unfold is three moves in an order, so it cannot be one transition: the box grows its own height
and stops, the controls then travel by transform, and only then does the send control's width and
padding interpolate. Run together, the controls fly through a box that has not made room for them and
a widening while travelling reads as one shape smearing into another. That is why the register is a
fourth duration token instead of `--motion-base`: three ordered segments inside 170ms leaves ~57ms
each, too short to read as an order. The segments are 70 / 128 / 122ms (320ms) above 900px and
56 / 102ms (158ms) on the phone, where there is no label and therefore no third segment.

Every segment wears `--ease-soft`, not the native `ease`: `ease` spends a slow start built for a longer
paragraph, so across 70ms or 128ms its first 20ms barely move and the box reads as hesitating. Folding
back runs the same score in reverse, and the field's band is pinned to its unfolded height for the
whole wait so the 40px it gives up cannot be spent at the top of a box that is still open.

The 38px run panel is the same arithmetic: a 30px 停止 control held in two 4px bands. 40 would leave
it floating in 5px bands and 36 would crop it. The send control's 76px is a floor, not a width: its
content is a 24px arrow, a 4px gap and the word, and 12px padding leaves 50px against the 56px that
排队 needs — which is how the word ended up painted across the button's own padding. So the label
carries `2.5em` of its own and 发送 → 排队 does not jump.
