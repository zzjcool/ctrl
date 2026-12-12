# 010 — The settings row's two tracks

Rule: §5.

The settings table never had a wide host to spend: above 900px it lives in a `min(560px, 100%)` drawer
box, and below that the sheet is the phone's own width. The first layout replaced the label's
`max-content` with `1fr`, which stretched the label to whatever the control did not need: at 1280 the
label's right edge sat 163.62px from its control on average and 230px on the worst row — two columns
pulled to the ends of the screen across a gap that said nothing.

The narrow rule was the one that broke: it wrote `minmax(0, 1fr) auto`, `auto` takes the widest option
of a select (197–300px), the label track collapsed to 0px, and `white-space: nowrap` let the label paint
across the control — measured at 390: `grid-template-columns: 0px 197.562px`, with `turnModel`
overlapping by 54px and `maxWorkers` by 68px. So below 900px it is one `minmax(0, 1fr)` track, no
nowrap, and the control starts under its label; only the wide drawer pairs `max-content` with
`minmax(0, 1fr)`, where `max-content` never divides its width with a select option.

The notes were measured in characters instead of lines: `SETTING_NOTES_INLINE_MAX = 60` printed a note
inline only when it was short, and on the real table it never fired — the shortest note is 98
characters, so every row folded its notes behind a 详情 word that then held a 24px band of its own,
while `-webkit-line-clamp: 2` sat under a `display: none` and could never run. A character count has
nothing to do with typesetting, and neither has a rendered line count: 60 characters is three lines on
a 390px row and half a line at 1280, and a two-line clamp throws away the rest of a paragraph the user
opened on purpose. Every row with a note therefore carries one 说明 mark, and the note is one layer
that keeps the whole text and scrolls inside itself.

Height is what makes folding worth having: three folded blocks (并发与任务, 自动调度, 记忆与召回) bring
the whole table down to 9 rows and 2.3 screens.
