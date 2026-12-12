# 015 — Bar, ring, and never a pie

Rule: §13.

An angle has no baseline, so two slices five points apart cannot be compared and a slice under 2% is a
sliver that cannot be read. A stacked bar puts every segment on one baseline, which is how every other
chart on the page is read, and it survives a 390px screen: a segment can be 8px wide and still
visible, where a sector would have to be cut out of the ring. Anything with three or more parts is
therefore a 100% stacked bar.

A ring is the one exception, and only for exactly two parts when the ratio itself is the message:
`neverSpec` in `charts.js` paints the recalled / never-recalled split as a doughnut with the share in
the middle. There is nothing to compare against a baseline, the centre states the number, and a
two-segment bar would be a bar that says less. A pie is still never built — it has no centre to carry
the number.

The axis carries the unit and no title: a rotated `次数` is a second label for a fact the ticks already
say, and it costs the plot a band of height at 390px. A property of the scale is not a unit, so it
stays in the title in words (`对数刻度`): a reader who sees `p99 1.2s` cannot tell the axis is
logarithmic, and a row of bars cannot say which end is now.
