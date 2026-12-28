# DESIGN.md — visual rules for the ctrl web client

The enforced rule set for `src/web/public/`. Authority: this file > existing CSS > habit; code that disagrees is wrong. Every line here is decisive — the reasoning behind one lives in `docs/decisions/`, and a rule is changed here first, in the same commit as the code.

## 1. Layout and information

1. One container level per region. No card in a card, no outlined panel in a panel, no bordered input inside a bordered box. No decorative dividers: a hairline separates two data regions and nothing else.
2. No taglines, subtitles, restating headers, secondary labels or explanatory copy. Text is a value, a name or a state. An empty state is one short line on `.panel-empty` naming the one affordance that creates the content — the focus panel's is `没有 focus，在上方输入，回车就建一条` — with no button, no second sentence and no `.panel-note.is-fail`; a failure keeps `.panel-note.is-fail`. A placeholder, an empty state, a clamp hint and an error are distinguishable at a glance.
3. A counter that has not loaded says `—`, never `0`. The rail's unread badge and the worker count in the header and phone bar come from one `GET /api/counts` and fail together as `—` in the same frame; a field the server could not compute is `—` alone. The inbox is counted by that reply and painted only on the focus panel.
4. The focus row carries two independent indicators. A wait on the reader is an 8px `--danger` dot, drawn only while a focus item is `blocked` on an unanswered `user` wait (`waiting_human` / `ask_user` / `blocked_user`), never for review, running or deliveries; `.aside`'s toggle and the phone hump carry the same wait mark from the same measurement, with the count in the toggle's `aria-label` (`导航（2 项待处理）`). Unread deliveries are a separate numeric capsule — `--fg` on `--bg`, `--text-micro`, 16px high, `99+` above 99, hidden at 0, `—` before measurement — and never use `--danger`. In the expanded rail and phone drawer the dot and number sit in `.side-marks` at the row's right; in the collapsed 64px rail `.side-marks` pins to the row's upper-right above the icon with the dot at the corner and the number immediately left of it, so neither covers the icon lines and the two never overlap. The focus row carries no active-focus count; active counts stay in the focus panel heads and status bar. Hover and keyboard focus use the one shared `.rail-tip` beside the collapsed row (`focus · N 条未读 · M 项待处理`), never a native `title` and never over the icon or badge; it closes on leave, blur, click, Escape, outside press, scroll or resize. The worker count stays in the header and phone bar, not on the rail; the connection lamp lives in the brand face's mouth, not a separate dot beside it.
5. Hierarchy comes from type weight, ink and space — never from borders, backgrounds, icons or explanation. Every spacing value is on the 4px grid (§5), and component padding and margins run 1.5× density.
6. One form has one navigation surface. A phone opens one sheet, never a sheet on a sheet. That surface model — sheet, page and detail, their one Escape order — is declared once in `layout.js`, and a second copy is wrong. The two drawer surfaces share one chrome and one controller too: `sheet.css` declares the 72px sheet head (a 24px handle band above a 48px row), 44px close X, `.sheet-grip`, `--surface` face, z-index 40 and the fixed 35 scrim under `body.sheet-open`, while `drawer.js` wires both `.aside` and `.preview-panel` to one overlay with one top-only scrim click and focus trap.
7. A desktop is three columns: `.page` is `grid-template-columns: var(--rail) var(--work) minmax(0, 1fr)`; `.work` is `grid-column: 2`, `.stage` is `grid-column: 3`. The rail is a 64px icon rail (`--rail-icon`) by default at every width above 919px and opens inline to `--rail-full` (260px) while `data-rail-open="true"` sits on `:root`, pushing the work and stage columns; when a work column and a preview coexist between 1024 and 1599px the open rail instead floats fixed over the work column at `--rail-full` with the collapsed 64px track still reserving its three-column widths, and at 1600px and above it opens inline; the open choice persists as `ctrl-rail=open`. `--work` is `0px` by default and `440px` under `.page.has-work`; a closed track paints nothing. `.work-inner` inside `.work` stays fixed at `--work` on desktop (self-sized at or below 919px), so the column's 220ms open transition clips one final-width layout instead of reflowing its content on every frame. At 1024px and above a work column and a preview coexist: `.page.has-work.has-preview` keeps the rail | work | stage columns with the work track `clamp(240px, calc(100vw - var(--rail-icon) - var(--pane, 400px) - 480px), var(--work))` (`--rail-icon` while the rail floats in the 1024–1599px overlay arc and `--rail-full` when it opens inline at 1600px and above), while the stage keeps its chat + preview two columns (`minmax(0, 1fr)` and `min(var(--pane, 400px), max(360px, 100vw - var(--rail) - 560px))`), the timeline and composer stay visible, and `.work-inner` takes `width: auto; min-width: 0`. Between 1024 and 1599px the open rail floats over the work column without changing those three tracks; it closes on Escape, the collapse toggle, a click outside it, or choosing a navigation row, and hands focus back to the rail trigger. Between 920 and 1023px a work column and a preview still coexist, but the preview takes the full viewport over the work column until closed instead of squeezing it into a third column; at or below 919px the preview is the phone sheet.
8. Three 5px `[role="separator"]` handles with `tabindex="0"` drag `--rail` on `:root` (240–420), `--work` on `.page` (320–640) and `--pane` on `:root` (360–560, default 400, with the ceiling clamped so a chat column without a work column keeps its 560px floor wherever the viewport allows; while a work column and a preview are both open the work track is clamped 240–`var(--work)` and the chat column takes what remains), persisted as `ctrl-rail-w` / `ctrl-work-w` / `ctrl-pane-w` and clamped on boot; arrows move 16px, `Shift` 64px, a double-click restores 260 / 440 / 400. Below 920px no handle is painted or focusable, and between 920 and 1023px the preview handle stays hidden while the preview overlays the page.
9. At or below 900px the pages are views inside the rail's one sheet: `#work` moves into the rail's scroll area, one page at a time, and 返回 walks the browser history back one page — a page opened from another (agent → focus, focus 列表 → focus agent 对话) returns to the page it was entered from, and only with no page behind it does 返回 put the menu back. A page's second level shows in place — the row list leaves the flow, the detail takes the same column and the one scroll, and a cold `#work-back` leaves the detail first, then steps up to its list — and Escape runs detail → page → sheet. A detail carries no `role="dialog"`, no backdrop and no z-index of its own. A focus's agent conversation is another view at that same second level, reached by the `对话` link on the row or `和 agent 对话` in the detail: `#/focus/<id>/agent` uses the same column and the same back, the transcript scrolls under a fixed head while the composer holds the foot, and it carries no dialog of its own.
10. The rail is one level: a group caption (编排 / 记忆) over rows of icon + name, no chevron, `aria-current="page"` on the open row, no footer. 设置 is one node moved between `.aside-scroll` and the work page at the breakpoint; its dialog role and `aria-modal` exist only while it is a modal. Above 919px the rail defaults to the 64px icon rail — the face mark whose mouth is the connection lamp and the four icons on one centre axis, the focus row's unread capsule and wait dot stacked above the icon's upper-right corner, and one custom tooltip beside the rail on hover or focus instead of native titles — with one expand toggle in the head; the main header's sidebar toggle is hidden there, so the collapse toggle is the only sidebar control and wears an X labelled 收起侧栏, not a back chevron. The open state returns the full 260px rows, keeps the page a click on an icon opened, closes on the collapse toggle or Escape, and persists as `ctrl-rail=open`; above 1180px an open rail can still be dragged wider.
11. Settings on a phone is a view, not a block: `data-view="settings"` on the rail, the four sections and four footer rows leave the flow, 返回 (`aria-label="返回菜单"`) restores the menu, and closing the sheet resets it to the menu. One scroll container, nothing raised above the sheet.
12. The focus panel opens with 等你处理. A `blocked` focus whose blocker is a `user` ref with a question is listed there once, above the list, and leaves the list while it waits; its child rows travel with it, flat. The area is never capped. The row shows the whole question, one `button` per offered option, one field with 回答, and 不答，停掉, which withdraws the question and drops the focus. Controls act on the question, re-read the list after the call, and are disabled in flight. A `decision` focus is `blocked` until answered and `done` after, never `open` again; a `user` ref written before questions carries no question and keeps its 你回答 line. The second pinned area is 在跑, under 等你处理 and above the unread deliveries: one head line naming the count, then the `doing` rows flat, in the order the panel already received them, each child row travelling with the row it belongs to. This area is never capped and its rows are not drawn again below it. The third pinned area is 刚交付 · 未读, under 在跑 and above the ordinary list: one head line naming the count with 全部已读 at its right end, and one flat row per unread delivery — an ink dot, the state word (已交付 / 待复核 / 失败 / 已放弃) at `--text-micro`, the title, one clean line of the delivery summary at `--text-small`, then 知道了 and, when the delivery carries a seq, 看对话, both 24px text controls whose hit area grows on a pseudo element. A row leaves the area when it is acknowledged, so an unread item never sinks into the list, and an item the area shows is not drawn again below it. An empty area draws nothing at all, and the panel's empty line stays hidden while the area holds a row. Every focus card gives its title the full head row; role, trigger, machine, cwd and state chips share one bottom-left meta row above the band, wrapping on narrow cards, and an unread delivery says 未读 once — folded into its state chip — never twice.
13. At or below 919px the rail is no longer a left column. It is the phone's one bottom sheet, one shape declared once as `.sheet` (`sheet.css`): pinned to the bottom edge, full width, `height: var(--clamp-rail-sheet)` = `min(80dvh, 680px)`, 20px on the top two corners, a 36×4 grip 16px under the top edge (17px of air above it in the 24px handle band), a 1px `--line-strong` top edge, bottom padding that clears `env(safe-area-inset-bottom)`, closed at `translateY(101%)`. Two entry points wear it — the rail `.aside` and the panel `.preview-panel` — sharing one 72px `.sheet-head` (24px handle band above a 48px row, 16px inset, 14px semibold title, 1px `--line` bottom), one 44px `.sheet-close` X centred in the row, one `.sheet-grip`, one `--surface` face and one fixed 35 scrim that appears whenever either sheet is open; each keeps only its own placement (the rail's in `styles.css`, the panel's in `preview.css`). The grip is the connection lamp: green when the push stream is live, amber while polling or reconnecting, grey when down, with 已连接 / 轮询中 / 已断开 in `title` and `aria-label`; the brand face's short mouth in the expanded lockup, the collapsed mark `.side-logo-mark` and the phone drawer logo uses the same triad and state table, with `ctrl · 已连接` / `轮询中` / `已断开` in the brand's `title` and `aria-label`; the phone drawer head carries no separate connection row and the desktop rail carries no standalone connection dot or words. `drawer.js` is the one drawer controller: opening either surface adds `.sheet-open` to the body, a scrim click closes only the top sheet and never clicks through to the page beneath, and Escape follows the same order. `.is-max` grows a sheet to the viewport less its 44px top line by overriding `max-height` and the corners only; a short view keeps the same height and is left with air below it.
14. The same breakpoint removes the header. A phone carries one 30px line under the composer — connection dot and agent name on the left, `workers N/M` on the right — centred on the viewport as a 180×24 hump whose 100-unit dome runs from one level shoulder, one cubic up to a single crest point, and its exact mirror down, filled with `var(--surface-soft)`, the bar's own colour, so only the field's 5% grey tells the two apart and no rule is drawn. The chevron drops 4px so its ink keeps 8px of air under the crest and on both flanks; while a focus item waits the chevron leaves and one 6px `--danger` dot holds the hump's centre. Events, last-activity and secondary badges are desktop-only; above 900px the bar is the header again. In a narrow header column (a split preview or the work column) the search trigger collapses to its icon button and the events and last-activity badges leave first, so the bar stays one line.
15. A phone composer is a filled field, not an outlined one (§4). Settings keeps its categories in the page body alone: no sticky bottom bar and no side strip at any width.
16. The page's title carries the waiting count: `(N) ctrl`, N = 等你处理 + 未读交付, and the bare title once N is 0. The two numbers are the same measurements the panel and the rail already read, the sum is written in one place and nowhere else, and the badge arrives and clears on the frame that number changes.
17. A worker card is one job the server already reported. Its head is the focus the job rides — the focus title as a button that opens it, and the focus's state word with its stage id beside it — and a job with no focus draws no head. The body is the task, the server's `lastLine` clipped to 60 characters with the whole line as its `title`, and one meta line: short id, duration, `model`, role, branch and `Token`, with 停止 at its right end. A field the server did not report reads `—`, never blank and never a guess. A running job's `model` and `Token` are the run's own so far, read from the session log it appends to, so the two grow while it works and the settled total is the same measurement — the card never climbs backwards at the end. The list holds running and queued jobs — a job waiting for a slot is never hidden behind 最近结束, which is history and takes only ended states. A queued card says `排队` before the wait it ticks from the stamp the server sent (`排队 1m05s`), and `排队中` when no measurement exists; the one-second repaint rewrites the clock and never the state word. The card is `--panel-2` at `--radius-sm` with one 12px inset, and 4px between its head, body and meta.
18. A plan is a checklist, not a progress bar: the card prints `i/n` and the 4px track only once something moved the plan between dispatches — `relayCount > 0`, or the item is `done` — because one dispatch carries the whole plan inside a single job and the stage then still names the step it opened on. Until then the chip names that step and the line carries `计划 4 步` at `--fg-faint` with no fill, and the detail's 阶段 row names the step alone. A fraction nothing measured is the same lie as a `0` for a counter that has not loaded (§1.3); the plan behind the fold is what says which step the row is on.

## 2. Color

Five layers, five jobs. No colour value is written in this file (§7).

| Layer | Job | Hue | Floor |
| --- | --- | --- | --- |
| Surface 表面 | the ground content sits on | none | another ground: ≥1.5% of relative luminance |
| Ink 墨 | text and nothing else | none | strong / body / dim / muted ≥4.5:1, faint ≥3:1 |
| Stroke 描边 | separation and nothing else | none | none as a separator; a control outline is 3:1 |
| Accent 强调 | the one "look here" | one hue | ≥4.5:1 |
| Data 数据 | encoding a number | hue is the point | ≥3:1, class pairs and sequence levels ≥25 ΔE |

State is not a sixth layer: success, failure and warning are a weight, an opacity and a shape — a failure is a filled dot. `--fail` is the strongest ink of its theme, never a hue. The one alert hue is `--danger`, reserved for the actionable wait mark (the focus row dot and the sidebar and phone hump wait dots, §1.4 and §1.14); it never encodes failure text, unread deliveries or any other state. The connection status is the one three-tone lamp: `--conn-ok` green for live, `--conn-warn` amber for polling/reconnecting, `--conn-down` grey for down, painted on the brand face mouth (expanded lockup, collapsed mark and phone drawer logo), the phone sheet grip and the phone status dot from one state table.

1. 90% of the painted area is neutral; at most 10% carries the accent, and only to mark the primary action or the one number that matters.
2. One accent. No second accent, no semantic rainbow, no per-state hue. The exceptions are the wait mark's `--danger` (§2), the connection lamp's green/amber/grey triad (§1.6) and data: `--series-1` … `--series-6` may carry categorical hue inside a chart, and no chrome rule reaches it.
3. No gradients (linear, radial, conic, text, mask), no neon, no saturated fills. Shadows are at most one soft ambient layer on a real overlay. The sole exception is the alpha-only `mask-image` edge fade on rolling status digits (`.num-cell.is-rolling`): transparent 0–30%, opaque 30–70%, transparent 100%, never a painted fill.
4. Two base grounds: the page (`--bg`) and the rail (`--surface-soft`), tellable apart at a glance and by ≥1.5% of relative luminance, with one hairline on the rail's edge. Below 900px no rail column is drawn, so the page takes `--surface-soft` too. A light theme has no third surface above the page — `--surface` / `--panel` alias `--bg` there — so a state ground paints `--surface-soft`, `--panel-2` or `--bg-soft`, or carries a border.
5. Theme is a user choice with a system default: `auto` (default), `light`, `dark`, applied as `data-theme-mode` plus a pinned `data-theme`, with `auto` removing `data-theme`. `ctrl-theme` in `localStorage` is a first-paint cache painted by `theme.js` in `<head>`; the `theme` setting is the answer and overwrites the cache. The two dark blocks are byte-identical.
6. `palette` is the second axis, orthogonal to depth: `candy` (the default, which is `:root` and the absence of the attribute) plus `terracotta`, `forest`, `dusk` in `palettes.css`, each opening the same three block shapes as §7 one attribute deeper. `ctrl-palette` is the first-paint cache. The chart observer's `attributeFilter` carries `data-palette` beside `data-theme` and `data-theme-mode`.
7. Who may take a colour from which layer:

   | Element | Surface | Ink | Stroke | Accent | Data |
   | --- | --- | --- | --- | --- | --- |
   | page, card and rail ground | ✓ | — | — | — | — |
   | body, title, label, number | — | ✓ | — | — | — |
   | hairline, border, control outline | — | — | ✓ | — | — |
   | primary button, the one number that matters | — | — | — | ✓ | — |
   | one series (bars, a row, a ring) | — | — | — | — | `seq` |
   | two or more series in one frame | — | — | — | — | `cat` |
   | threshold / reference line | — | — | — | ✓ | — |
   | the plot's grid and axis labels | — | ✓ faint | ✓ | — | — |
   | state: success, failure, warning | — | ✓ weight, opacity, shape | — | — | — |

   The grid and axis labels are furniture, borrowed through `--chart-grid` and `--chart-axis` and never handed to a series. A state is Ink, never Accent and never Data — except the actionable wait mark, which uses `--danger` (§1.4, §1.14).
8. A token is named for its job: `--fg*` → `--ink-*`, `--line*` → `--stroke*`, `--chart-1…5` → `--data-seq(-strong)`, `--series-N` → `--data-cat-N`, `--chart-accent/grid/axis` → `--data-ref/grid/axis`, six grounds → three. This round executes no rename; a rename moves the declaration and its references in one commit (§7).
9. The laws, each one a test: ink clears its floor on `--surface`, `--surface-soft` and `--panel-2` in every palette and both dark blocks; data is ≥3:1 on `--surface` and `--panel` and ≥25 CIE76 ΔE from `--fg`; `--series-*` pairs are ≥25 ΔE apart and carry >20 Lab chroma; `--chart-bar` / `--chart-bar-strong` are ≥25 ΔE apart; both dark blocks are one palette token for token; the rail steps off the page by ≥1.5% and stays inside a contrast band in both themes.
10. A stroke is never data: no data token takes a `--line*` value, except `--chart-grid` = `--line` and `--chart-axis` = `--fg-faint`, which are never handed to a series.
11. The brand artwork (`icon.svg`, `logo.svg`, `logo-dark.svg`, the two PNG icons) keeps its own colours in every theme and palette. No token holds it, no element samples it, and its ink never becomes text, a border or a state.

## 3. Type

1. Geist (`--font-sans`); `Geist Mono` (`--font-mono`) for ids, counters, logs and code.
2. Sizes and weights come from §7. Titles are 18px at 600–700; body is 16px or 14px at 400–500; reading text is `--text-read` (16px, 15px below 620px); a settings row label is `--text-small` at `--weight-semibold`. Nothing else exists.
3. Primary text is `--fg`, secondary is `--fg-muted`; numerals are `tabular-nums`. Titles are heavier and darker than body, never the reverse.
4. A text control is `--text-body` (16px) at every width, declared on the bare element and never inline; under 16px iOS Safari zooms the page, and no palette or breakpoint buys that back.

## 4. Radius

`8 · 12 · 16 · 24 · 40` px by the size of the thing: controls 8, inputs and rows 12, panels 16,
drawers and dialogs 24, full-page overlays 40; the phone's bottom sheet is 20 (`--radius-sheet`). No
`50%`, no pill, no value outside the scale. A ring is `--radius-lg` on a 12px box — radius clamps to
half the side, and a literal `50%` is what this section forbids. An inline row action (保存, 恢复默认) is
8 on a 24px box; a bigger hit area grows on a pseudo element, never the box.

The composer is 24 (`--radius-lg`) above 900px, not 40. Below 900px the composer is 16 (`--radius-md`) instead.
It rests as one line at every width while it holds nothing and its field is not focused: the field
and its toolbar share one band, the send control rests as the image control's own square (40px above
620px, 44px on a phone), and its label is clipped, not removed. A pointer press or focus of the
field unfolds the empty box; with text, or an attachment stands on the strip, or an image is dragged
over the field or is being uploaded into it, the box unfolds too. An empty field folds back when it
loses focus while text keeps it open. The unfolded box takes the three bands. On a
phone the field is one grey band inside a `--surface-soft` box, and the box's own ground is the
bar's, so no fill of the frame can reach the hump: `border: 0`, no `box-shadow`, no `backdrop-filter`, no separate
`border-top`; `color-mix(in srgb, var(--fg) 5%, var(--surface-soft))` on the band, deepening to 7%
inside the box's `:focus-within`. The unfold is not a transition but the box's own measured flight (§8.5).

## 5. Spacing grid

Base unit 4px. Every padding, margin, gap, offset and spacing size is a multiple of 4 (`0 4 8 12 16 20 24 32 40 48 64 80 96`); 1px hairlines, 1.5px icon strokes and optical offsets inside icons are the only exceptions. Sizes stated off the grid:

- The composer's run panel centers one 20px line box in a 28px row on desktop (4px vertical padding, a 4px gap, a 32px 停止 icon control overhanging by 2px above and below), and in a 32px row below 620px (4px vertical padding, 8px horizontal padding, a 4px gap); its 停止 icon control keeps a 44×44 touch target that overhangs the row by 6px above and below. The toolbar band is 42px — two 40px controls with 1px of air — and below 620px it takes the 44 its own controls do so field, toolbar and controls agree.
- The field band carries the inset — `--space-3` on all four sides, `--space-2` on a phone — and the box itself writes `padding: 0`.
- The send control has `min-width: 76px` and its label carries `2.5em`, so the word stays centred while the control keeps its place; below 620px the label is clipped and the control is the same 44×44 square as the image control. `margin-left: auto` closes the band's right end.
- A rail navigation row is 44px tall (a 20px title line in 8px padding), rows stack with a 4px gap, and the scroll area fills the rail's height down to its 16px bottom pad. No footer, no hairline under the last row.
- A settings row is one main band plus an action band that folds through `hidden` when neither 保存 nor 恢复默认 shows, above 900px and below alike. The wide row is `max-content` beside `minmax(0, 1fr)`, capped at the drawer's `min(560px, 100%)`. Below 900px it is one `minmax(0, 1fr)` track with no nowrap, and the 44px action band sits in the right column with `align-self: end`, capped at 240px.
- The action band is 44px and its boxes draw 24px, filled by a pseudo element; the note mark's hit area never crosses into the action band.
- A row carries no standalone range/default/已改 line: the note is one absolutely positioned layer under the row (flipping above with `.is-above`), `max-width: min(320px, 100vw - 32px)`, `max-height: var(--clamp-help)` with `overflow-y: auto`, carrying the description, range with unit, default and status chips. Hovering or focusing the field name or its 说明 mark opens it, a touch taps it, and Escape, an outside press or a second press shuts it. An empty input shows `range · 默认 X` as its placeholder, and 已改 / 需重启 stay visible beside the label.
- 设置 is a page, not a layer: it heads with one search field over the folded category groups, and carries no second navigation strip at any width.
- The sheet's page margin is one 16px edge. The menu rows hang it off `.aside-scroll`; a second-level page replaces those rows in the same scroll area, so that area drops its own horizontal pad and the page body spends the 16 once. A nested pad was the defect: the menu read 16px while every detail read 32px. Inside a page every block starts on that body edge: the focus form's input (`.focus-add` spends no pad of its own; the 保存 action rides the field's right end as a 44px text control, so the form stays one box), an unread, worker or recent row, a memory list row and its search band, a section head (等你处理 / 在跑 / 刚交付 / 已回答 / 最近结束) and a note or empty line. A list row stays one block even when it carries a dot: on a phone its plate and its action column take no second inset, above 900px both take the same 8px. A chain child never shifts its row — only its body indents (16px, 28px at the third step), so every dot stays in one column. The right action column (全部已读, a state word, 停止, 知道了 / 看对话, a memory row's controls) ends on that one row inset.

  | Element | Inline margin | Source |
  | --- | --- | --- |
  | `.aside-scroll` (menu layer) | 16 | `styles.css` `@media (max-width: 900px) .aside .aside-scroll` |
  | `.side-head` | 16 | `styles.css` `@media (max-width: 900px) .aside .side-head` |
  | `.side-title`, `.side-menu-panel` (rows in the menu) | 0 | `styles.css` `@media (max-width: 900px) .aside-scroll .side-title`, `.aside-scroll .side-menu-panel` |
  | `.aside[data-view="work"] .aside-scroll` (the page's scroll area) | 0 | `work.css` `@media (max-width: 919px)` |
  | `.work-head` (the 24px icon box) | 16 = 8 + (40 − 24) / 2 | `work.css` `.work-head` |
  | `.work-head` on a phone (the same 24px icon box) | 18 = 8 + (44 − 24) / 2, 2px inside the edge | `work.css` `@media (max-width: 919px) .aside[data-view="work"] .work-head` keeps the one 8px head pad; the 44px touch chip is the wider box |
  | `.work-body`, `.work-detail` | 16 | `work.css` `@media (max-width: 919px) .aside[data-view="work"] .work-body` |
  | `.settings-search`, `.settings-tools`, `.settings-body`, `.settings-search-empty`, `.settings-system`, `.settings-about` | 16 | `work.css` `.settings-search`, `.settings-search-empty`, `.work-page[data-work-page="settings"] .settings-tools`, `.settings-body`; `.settings-system`; `styles.css` `.settings-about` |
  | `.focus-add` (the input is the block; 保存 rides its right end) | 0 inside the body | `styles.css` `.focus-add`; `@media (max-width: 900px) .side-menu-panel .focus-input` keeps the field's own gutter vertical; `@media (max-width: 620px) .focus-submit` is a 44px text control on the field, and the input reserves 52px |
  | `.focus-unread-head`, `.focus-unread-row`, `.recent-job`, `.memory-list`, `.memory-item`, `.drawer-search` | 0 inside the body; right 0 on a phone and 8px above 900px | `work.css`, `memory.css`; `@media (max-width: 900px) .side-menu-panel` drops the phone's second inset |
  | `.panel-note`, `.panel-empty`, `.focus-wait-head`, `.focus-answered-toggle`, `.recent-jobs-toggle` | 0 left | `styles.css`, `work.css` |

  Above 900px the same rule holds the work column: `.work-head`'s 40px chip puts its 24px icon box on 16, and `.work-body` starts its content on 16, so the head no longer sits 4px inside the rows. On the phone the 44px chip puts the same icon box at 18, the closest 4px-grid pad allows, so the mark reads on the same edge instead of a second inset inside it. `tests/unit/work-block-edge.test.ts` holds every block and action edge above; `tests/unit/drawer-page-edge.test.ts` holds every page margin row of the table.

## 6. Icons

1. Reicon (https://reicon.dev), Outline weight; path data is vendored in `icons.js`.
2. An icon is an 18×18 body in a transparent 24×24 frame (`span.icon`), stroke-width 1.5, `currentColor` only, never decoration. A short status label may be carried by its icon; where a pointer hovers, the word returns as a hint inside `@media (hover: hover) and (pointer: fine)`; on a touch screen the word becomes the icon's accessible name. Only a label short enough to be a name becomes an icon.
3. No text glyphs as icons: `☰ ✕ × ＋ ↑ ⊙ ⌄` in markup is a defect.
4. 观测 wears the `pulse` glyph; `refresh` is the preview's reload control, and no navigation row borrows it.

## 7. Tokens (the enforced contract)

Declared once per theme in `styles.css`; every other rule consumes them. Only three blocks may
declare: `:root`, `:root:not([data-theme="light"])` under `prefers-color-scheme`, and
`:root[data-theme="dark"]`, which repeats the system dark palette verbatim. `palettes.css` opens the
same three shapes one attribute deeper per non-default system and is linked after `styles.css`. The
only `--text-*` redeclared in a media query is `--text-read` in `@media (max-width: 620px)`; layout
tokens may answer one. Motion and clamp live in `:root` only.

A `var(--x)` reference must resolve in light, system dark and pinned dark of its own sheet. A name the client sets from JavaScript is exempt only as a literal entry with a written reason in the guard's `RUNTIME_TOKENS` list. A rename moves the declaration and its references in one commit. A `max-height` is a `--clamp-*` token or `none`.

Token index — names and jobs; every value lives in `styles.css`:

| Token | Job |
| --- | --- |
| `--space-1` `--space-2` `--space-3` `--space-4` `--space-5` `--space-6` `--space-7` `--space-8` | the 4px grid steps |
| `--radius-xs` `--radius-sm` `--radius-md` `--radius-lg` `--radius-xl` `--radius-sheet` | 8 / 12 / 16 / 24 / 40, plus the sheet's 20 |
| `--text-title` `--text-body` `--text-small` `--text-micro` `--text-read` | 18 / 16 / 14 / 12, and 16 (15 below 620px) for what the user reads |
| `--weight-regular` `--weight-medium` `--weight-semibold` `--weight-bold` | 400 / 500 / 600 / 700 |
| `--motion-fast` `--motion-base` `--motion-slow` `--motion-pulse` `--motion-spin` | 120 / 220 / 240 ms, the ambient period, one ring turn |
| `--composer-morph-desk-box` `--composer-morph-desk-travel` `--composer-morph-desk-name` `--composer-morph-phone-box` `--composer-morph-phone-travel` `--composer-morph-field` `--composer-morph-none` | the segments of the composer's morph (§8.5) |
| `--ease-out` `--ease-soft` `--font-sans` `--font-mono` | the arrival curve, the morph curve, Geist, Geist Mono |
| `--space-run-row-height` `--space-run-row-line` `--space-run-row-pad-y` `--space-run-row-pad-x` `--space-run-row-gap` `--space-run-time-width` | the run panel's single row: 28/20/4/12/4 desktop and 32/20/4/8/4 below 620px, with a 7ch clock slot |
| `--card-bg` `--card-bg-hover` | the card fill stepping off the page ground and its hover step |
| `--chart-bar` `--chart-bar-strong` `--series-1` … `--series-6` | one hue at two levels for a single series, six classified hues for several |

Clamp index — the one ceiling each capped box may reach:

| Token | Box |
| --- | --- |
| `--clamp-media` `--clamp-media-msg` `--clamp-tool` `--clamp-thought` | a prose image, a message thumbnail, tool output, the thinking body |
| `--clamp-help` `--clamp-composer` `--clamp-composer-wide` `--clamp-drawer` `--clamp-drawer-mobile` | a note layer, the composer field at rest, the composer field unfolded, the unlock gate on desktop and phone |
| `--clamp-shot` | a picture a `view_image` call looked at |
| `--clamp-rail-sheet` `--clamp-settings` `--clamp-log` | a phone bottom sheet, the settings drawer, a job detail's log |
| `--clamp-mention` | the composer mention picker list |
| `--clamp-lines-2` `--clamp-lines-3` | two and three lines at line-height 1.6 |

Mobile caps are `dvh`, never `vh`. Five colour families — surface, ink, stroke, accent, data — with
their values in the two stylesheets; this file owns the family, the job (§2.7), the name (§2.8) and
the numbers to clear (§2.9). `--text-micro` is for counters, ids, log text and the word of a 24px
inline control (收起, 恢复默认) and of the run panel's status line; it is never a label or a sentence. A
single-series chart wears one hue at two levels, never `--fg`: `--chart-bar` for every bar,
`--chart-bar-strong` for the one bar that matters. `--text-read` is `.row-body` — the user's
message, prose, lists, quotes and tables — 15px below 620px, and a table inside it stacks below
620px with each cell led by its `data-label` at `--text-small` and wrapping `overflow-wrap: anywhere`.

### 7.1 The breakpoint registry

| query | required | why |
| --- | --- | --- |
| `@media (hover: hover)` | yes | the secondary actions that fade in for a real pointer |
| `@media (hover: hover) and (pointer: fine)` | yes | the hint block only a mouse can use |
| `@media (hover: none)` | yes | a finger keeps no hover tint |
| `@media (max-width: 620px)` | yes | the `reading` axis: reading text steps down here |
| `@media (min-width: 621px)` | yes | the wide half of the `reading` split |
| `@media (max-width: 900px)` | yes | the `rail` axis: the rail leaves the grid, pages become rail views, tabs become a bottom bar, the composer narrows |
| `@media (min-width: 901px)` | yes | the desktop half of the same `rail` split |
| `@media (max-width: 919px)` | yes | the `phone` axis: no work column, the preview takes the sheet shape |
| `@media (min-width: 920px)` | yes | the wide half of the same `phone` split |
| `@media (max-width: 1180px)` | no | the `mid` axis used by splitter.js; no stylesheet rule depends on it after the rail lamp moved into the face mouth |
| `@media (max-width: 1023px)` | yes | the narrow side of the preview axis: the preview splitter is hidden while the preview overlays the page |
| `@media (min-width: 920px) and (max-width: 1023px)` | yes | the narrow desktop range of the preview axis: a preview overlays the full viewport instead of squeezing the work column |
| `@media (min-width: 1024px)` | yes | the wide desktop half: work, chat and preview coexist, with the work track clamped 240–var(--work) and the chat column targeting 480px |
| `@media (min-width: 1024px) and (max-width: 1599px)` | yes | the side-overlay arc: with work and preview open the expanded rail floats over the work column, leaving the three tracks at their collapsed widths until 1600px |
| `@media (prefers-color-scheme: dark)` | yes | the system dark palette |
| `@media (prefers-reduced-motion: reduce)` | yes | motion is dropped for a reader who asked |

Width is one axis: its `max-width` side is the narrow half and its `min-width` side is the same
split one pixel up, never a second opinion. `rail` (900/901) collapses the left column; `phone`
(919/920) removes the work column and gives the preview the sheet shape; `preview` (1023/1024) lets the
work, chat and preview columns coexist above 1023px, with the work track clamped 240–`var(--work)` and
the chat column targeting 480px. `side-overlay` (1024–1599) keeps that three-column grid unchanged while the open rail
floats over work; at 1600px the inline rail has room again. A 901–919px viewport keeps the rail column and paints no third column. `palettes.css` reuses the
registered `prefers-color-scheme` query and registers no query of its own.

## 8. Interaction

1. Controls appear by intent, read from meaning before pointer. 恢复默认 is on screen exactly when the value differs from its default — a fact about the value, so no media query and no hover decides it, and `hover: none` shows the same table. Hover only reveals the reset on a row edited back to its default before saving (`.is-idle`). Secondary actions may be hover-revealed, but they stay keyboard reachable, never shift layout, and a same-meaning button sits at the same x on every row.
2. Focus is visible everywhere: a 2px accent ring with a 2px offset. No `outline: none` without a replacement. One exception: the phone bar's hump toggle keeps its hairline contour and draws no ring — the crest is what the reader looks at, so focus recolours none of it.
3. A rail row acts on intent, never on hover: nothing opens on the pointer crossing a row, and nothing schedules a close. A row is a `button` with `data-work-open` that opens the page it names in the 界面 column, carries `aria-current="page"` while open, and a second click collapses that page. The work column's head carries one exit, 返回: it walks the browser history back one page — the entry is stamped in `history.state`, so a cold start (no page behind it) falls back to leaving a detail first and closing the page second. The desktop column has no second ✕: Escape and a second click on the open row close the same page, while the phone sheet keeps its own head ✕ to close the sheet. A navigation row has no chevron, panel, `aria-expanded` or `aria-controls`; the desktop rail's own expand toggle sits in the head, not in a row, and names its state with `aria-expanded`.
4. The appearance switch is two rows in the 外观 block: `theme` = `auto` / `light` / `dark`, `palette` = `candy` / `terracotta` / `forest` / `dusk`, both with 保存 and 恢复默认, both server-owned, saving repaints in place. The sidebar carries no theme row.
5. Motion has four registers. `--motion-fast` (120ms) is a control changing state, never size; `--motion-base` (220ms) a structural move; `--motion-slow` (240ms) a block arriving, on `--ease-out`; `--composer-morph-*` is the only sequence — 640ms above 900px in three ordered segments (140 / 256 / 244), 440ms below in the two a phone has (180 / 260), with the field's own height settling at 400ms, every one on `--ease-soft`. A duration inside a rule is always one of these tokens; only the `prefers-reduced-motion` block may write `0s` or `1ms`, and only a token block may declare `0ms`. `--composer-morph-*` governs one move.
6. An arrival plays once, on the frame its block is inserted, gated on `data-fresh` and cleared on its `animationend`; a block rewriting its own text (a streaming tail) carries no mark. A card lifts and scales 0.975 at `--motion-slow`; an embedded page only lifts, and every card fill stays solid from its first frame instead of fading over the page ground.
7. `--motion-pulse` (1.5s) is the ambient period: the running job dot, the doing focus dot and a loading skeleton. The run panel's ring is not ambient: a 12px spinner, 1.5px `--line` ring, one `--fg-muted` arc, one turn per `--motion-spin` (900ms) on a linear curve. The words beside it are the server's phase — 等模型, 思考中, 生成中, 调用工具 (调用 <tool> when named), 压缩中, 重试中, 已完成 — followed by step and wait detail (第2步 · 准备上下文) and, when known, context size in its own cell (上下文 205k). One unlabelled clock in a fixed 7ch slot counts the whole turn from `startedAt` across every phase; `requestStartedAt` is read only to note a first token that is late after ten seconds (等首字), a silent phase after fifteen seconds reads 响应慢 with N秒无输出, and a lost connection reads 连接中断 / 重连中 with no clock. The token rate follows only while thinking or writing, wears `≈` while it is an estimate, and sits beside the clock; below 620px the context cell and rate are visually clipped while their text and titles stay in the accessibility tree. Titles carry the full text when a long tool name or wait detail is ellipsized.
8. That line does not live in the transcript. It is the composer's first row, inside the box and above the input, sharing the box's border, radius and shadow. Its cells pack from the left on one 4px gap (spinner, phase, detail, context, clock and rate); 停止 is a 32px rounded icon button at the row's right end with a solid stop-square glyph and no visible word, grown to a 44px touch target below 620px, pinned there by an auto margin so no title, step, clock or rate width change moves its rect; its accessible name and tooltip are 停止. No rule separates the row from the input: the row's own height and the field's inset keep them apart, and below 900px the field's own fill does. The row is 28px on desktop and 32px below 620px. While it is hidden the box holds the input row alone; the moment a turn starts it shifts the input by one row, 28px down and back (32px below 620px).
9. The queue is the server's inbox, not the page's memory. Every send goes straight to `POST /api/v1/agent/messages`, which answers `202` whether or not a turn is running; nothing is queued in the browser. The list under the input is `GET /api/v1/agent/inbox`, kept live by the `inbox.update` stream frame, and it survives a reload because the server owns it. `排队 N 条` draws one line per unconsumed message with its own remove control, which sends `DELETE /api/v1/agent/inbox/:seq`; 取消排队 puts the whole list back into the field in order under the draft and cancels each seq. The send control reads 发送 in every turn state, because a send never waits for the current turn. The field is one line until it holds more — one row, growing to two, then scrolling at `--clamp-composer` at every width; its height moves at `--composer-morph-field` on `--ease-soft`, and the box folds on the morph register. A `展开` control in the toolbar unfolds the field to `--clamp-composer-wide` for editing long text, and the control itself is the way back: `aria-expanded` and the mark (`maximize` while folded, `compress` while unfolded) name the state, Escape folds it too. Both marks stand in the markup — the boot pass hydrates two `[data-icon]` hosts, not one — and the press is a hand-off, not a cross-fade: the mark `aria-expanded` names is drawn at full weight on the frame of the press and only rides its 0.6 scale up, while the mark it replaces dissolves out on `--motion-fast` over `--ease-soft` — the fast register because a glyph changes state and no size, the morph curve because that is the curve the toolbar's own travel rides. Both glyphs at half weight is a cross-fade's middle, and a hairline at half weight is no glyph at all: on a 44px touch target the button painted blank for two frames and the press read as an instant swap, so the arriving mark never leaves opacity 1 and the state change is legible from its first frame. `aria-expanded` alone says which mark is drawn, so the mark a reader sees cannot disagree with the state a screen reader hears; the swap is a hand-off and never a spin, because the brackets of `maximize` and the chevrons of `compress` share no axis a rotation could interpolate — a turn would read as the box tumbling, a claim the field is not making. The manual unfold rides the same morph as text does — the form carries `is-wide`, `composerExpanded` reads it — so the box, the toolbar and the send label travel by the one score; 展开 is measured and flown with the two controls beside it, on their flight, so it cannot land a frame early while the row it sits in is still moving. The placeholder lives once in the markup: no script rewrites it, so the hint line stays the only place the Enter key is named.
10. A reply in progress carries no clock. Its row is a stage: the timestamp belongs to the message, so it is drawn once `assistant_message` has landed and the row is settled, and the running panel and the partial bubble draw none. The stream's last frame holds the answer until `appendEvents` replaces it in the same step; a poll that brings no message lets it go. The hold is `partial-hold.js` and owns no timer. The thinking block stays where the turn began; step texts and tool cards land under it and the answer arrives last, and a step with no text draws no row while the live thinking block holds its reasoning. When reasoning resumes after a fold the block opens again unless the reader folded it. Every row is one track: the body takes the full width and the clock is the message's own last line, under the body, on its left edge, one `--space-1` below.
11. Loading is a line, not a sentence: `.skeleton-line` bars, 8px tall, `--line-strong`, breathing at `--motion-pulse`. A bar stands in the box the content will occupy so the swap shifts nothing; under `prefers-reduced-motion: reduce` it stands still; the sentence it replaces stays for assistive tech in `.skeleton-label`, clipped. The boot skeleton is a sibling of the timeline placed over the timeline's own row (row 2 above 900px, row 1 below, where the composer takes row 2), outside the scroll container, its row count taken from the timeline's measured height and capped; `revealTimeline()` removes it in the same task that clears `is-booting`. No spinner stands in for content, and a counter takes `—`, never a skeleton.
12. Time on screen is a display value: a running duration ticks locally every second from the turn's `startedAt`, across waiting, tools and writing alike, drawn once without a label in a fixed 7ch slot; `requestStartedAt` only decides whether the first-token wait has run ten seconds. The rate is drawn only when the server sent a token count and a nonzero window, wears `≈` while it is an estimate, and appears only while the line says thinking or writing; it takes the duration's grey and `tabular-nums`.
13. An error is drawn on exactly one channel, chosen by how long the reader must keep it: the toast (momentary, one act's outcome, never state), a panel's own `.panel-note.is-fail` line (standing until that region succeeds), or `body[data-conn="down"]` with `.is-conn-fail` (ambient, one global fact the reader did not cause: the brand face mouth turns grey and the phone status bar reads 已断开). One failure, one channel. Every standing error container carries `role="alert"`; the toast host keeps `role="status"`.
14. The toast is a queue, not a slot: one `#toast` live region, one `.toast-entry` per message, appended and never written over the host's `textContent`. Three visible, five waiting, eight in all. The layer floats above the composer out of flow (`position: absolute; bottom: 100%`) on a `pointer-events: none` host at `z-index: 21`, takes the box's width from its two insets, and is one line per entry at `--text-micro` with nowrap and an ellipsis: chips on `var(--panel)` at `--radius-sm`. A ninth arrival drops the oldest waiting entry, never one on screen. Arrival order is display order, with no priority. Identical text is one entry and keeps its own expiry. An entry dwells 3600ms from the frame it takes a slot (`TOAST_DWELL_MS`, a JS constant, not a token); its fade is `--motion-fast`. A click removes an entry and frees its slot; a reload drops the queue.
15. A `focus_notice` event is one card on the shared timeline track and wears the focus large-card format (`focus-item[data-card="large"]`): a `--space-4` inset at `--radius-lg` on `var(--card-bg)` with no border, deepening to `var(--card-bg-hover)` on hover, a `focus-head` with the latest title at `--text-body` and the kind chip (`focus-state`) at its right edge, one `--text-small` muted summary, then a `focus-band` carrying the time, seq, raw kind and a faint focus id. The kind word is 已交付 / 待验收 / 等你回答 / 失败 / 已放弃 / 系统通知; the chip dot is ink only — `--ok` when the work landed, `--fail` when it is blocked on the reader or failed, `--fg-faint` for a muted system notice — and no hue ever marks a kind. Each notice keeps its own card at its own place in the conversation; a later notice for the same focus never folds an earlier one into a nested list. The whole card is one `button` that opens that focus item's detail; a notice with no focus item stays a plain span. An automatic watchdog notice — including an older stored `blocked_user` stall row — reads 系统通知, never 等你回答, which is reserved for a real user-blocked question.
16. A focus detail shows the ledger the server keeps: 来源 names the message seqs the item came from, 租约 names the worker holding it with its expiry and attempt, 接力 counts the automatic relays, and 心跳 appears only while the item carries a watchdog heartbeat — 下次体检 plus the clock time of `nextCheckAt`, 已续 N 次 once `watchdogRenewals` is above zero, and the last `watchdogNote` in one qualifier — and is absent entirely when all three are empty. 修订 lists every revision oldest first with its status word — 待生效 (pending), 已注入 (steered), 已消化 (consumed), 已作废 (superseded) — its kind (追加 / 改向), its seq and the job it reached. The status word is ink weight, never colour: `--fg` for a live revision, `--fg-muted` for pending, `--fg-faint` for superseded. Below them one 补充需求 field at `--text-body` and two 24px text controls, 追加 and 改向, post `{ text, mode }` to `POST /api/v1/focus/:id/amend` and repaint from the next read. No section is a card, every gap is on the 4px grid, and no icon is used where a word fits.
17. Reading a delivery never acknowledges it: opening the panel, a poll, a `focus_notice` row, a notification click and opening the detail all leave `unread` alone, and no agent tool or route marks a delivery read on the reader's behalf. Only the reader clears it — 知道了 posts `POST /api/v1/focus/:id/ack` for that one id and 全部已读 posts `POST /api/v1/focus/ack`; both are disabled in flight and re-read the panel and the rail counters after the call. The acknowledgement is idempotent — a second post, or one for an item already read, is not an error and draws no toast. The detail's 交付 line names the delivery time and, once read, the acknowledgement time, and carries 看对话 when the delivery has a seq.
18. A delivery row names its conversation seq (`data-seq`), and 看对话 — from the unread area or from a detail carrying `noticeSeq` — jumps to it: on a phone the sheet closes first, the row scrolls to the middle of the timeline, and it takes `is-located` for 1600ms (`LOCATE_HIGHLIGHT_MS`, a JS constant, not a token) — one `--surface-soft` fill at `--radius-sm`, no border and no second box. A seq older than the rendered window is fetched first (`GET /api/v1/agent/events?before=<seq + 1>`), so the target is on screen before it is scrolled to; a seq the fetch does not bring is one toast, never a silent no-op.
19. A new `focus_notice` while the page is hidden (`document.hidden`) and `Notification.permission === "granted"` is one browser notification: the item's title, its summary as the body, the focus id as its `tag` so a second delivery replaces the first, and a click that focuses the window and opens that item's detail — the item stays unread (§8.17). Nothing rings until the first transcript read has landed, so a reload replays history without one notification. Permission is asked for once, from a control the reader pressed (知道了 / 全部已读), never on load.

## 9. Acceptance

1. Real rendering, not computed values: `node scripts/experience.mjs --url <instance> --out <dir> --widths 390,768,1280,1440`, then look at the screenshots for alignment, wrapping, whitespace rhythm, overlap, clipped text and icon baselines.
2. The same report's `report.json` shows zero horizontal overflow and no console errors.
3. `npm run typecheck`, `npm test`, `npm run test:contract`, `npm run test:e2e`.
4. A screenshot is the evidence; "it should look right" is not.

## 10. Embedded HTML

A fenced `html` block is the one place the client runs a document the reader wrote. It is an
embedded page, not a card: the fence keeps its label and the `--space-3` inset on the embed box
only, and the page gets no client chrome. The frame opens one 64px row (`--space-8`), invisible
until the document reports a height, and settles into that height at `--motion-base` while it fades
in at `--motion-fast`. The source is the message text and nothing else: `markdown.js` recognises a
closed fence and emits a host carrying the escaped source, `html.js` turns the host into
`iframe.srcdoc`, both caching by source string (200 entries). An unclosed fence stays a code block.

1. `sandbox="allow-scripts"` exactly. Never `allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-modals`, `allow-forms` or `allow-downloads`.
2. The frame carries its own CSP: `connect-src 'none'`, `form-action 'none'`, `base-uri 'none'`, inline-only `script-src`. The wrapper copies `--panel-2`, `--fg` and `--font-sans` onto the canvas, and values are filtered to `[#A-Za-z0-9(),.% "'+-]`.
3. Height is the document's own: the frame posts `scrollHeight`, the parent writes it on that one frame, capped at 12000px, only from that frame's own `contentWindow` and token. The report also carries the width the page draws: the layout viewport it was given, its own `scrollWidth`, and the right edge of its boxes over the first 2000 boxes — never the hidden text of a clipped line (`scrollWidth` of a `text-overflow` row is content, not layout), capped at 4096px. The measured height is the one length allowed off the 4px grid, written inline on the `iframe` and never a token. `data-html-measured` ends the invisible opening state.
4. `srcdoc` is the one markup-string sink in the client and is written down as one in the guard; the rest of the client builds nodes.
5. A payload that cannot be embedded — empty, over 64KB, or a frame whose sandbox did not survive — renders as a code block with one line of reason.
6. A link in the frame never navigates it: the frame reports the click and the parent answers only `http:` / `https:` through `isSafeUrl`.

## 11. File reference preview

A fenced `preview` block names one machine path per line (blank lines and `#` lines are not paths; a
path may sit on the fence line). Each path becomes a row card, not a code fence: 44px tall,
`--radius-md`, one `--line` edge, no fill and no shadow, an 18×18 `file` icon in its 24×24 frame,
the basename at 14px in `--fg` with the whole path in `title`, and 预览 with a chevron-right beside
it. Several paths are several cards; a list that did not change is not repainted. An image path
(`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, case-insensitive) draws the `image` icon instead, and a
fence whose paths are all images carries `data-preview-image="1"`.

A message carries attachments as one of two markers, `[image:<path>]` and `[file:<path>]`, and both
render the same in a user's message and in the assistant's reply: the thumbnail (one `GET /media/<name>` per stored name, capped at `--clamp-media-msg`, opening the original) and the attachment chip. Both are lifted out of
the text around them, which keeps its own presentation, and the link is named by the basename.
Inside a fenced code block or an inline code span both markers stay exactly as written.

Historical message and attachment pictures carry `loading="lazy"` and `decoding="async"`; a live
message keeps `loading="eager"` and `decoding="async"`. A thumbnail whose dimensions are known carries
`width` and `height` plus `srcset`/`sizes` on the thumbnail route `/media/<name>?w=386|772`, while the
opening link stays the original `/media/<name>`. The media route streams its bytes, answers `HEAD` and
`If-None-Match`/`If-Modified-Since` with `304`, carries `ETag`, `Last-Modified` and
`Cache-Control: public, max-age=31536000, immutable`, and keeps `nosniff`, the media CSP and the
content disposition; a `?w=386|772` thumbnail is generated as WebP on demand under
`<data root>/cache/media-thumbs/<agent>` (override with `CTRL_CACHE_DIR`) and falls back to the original `200` when the tool is unavailable, fails or
the picture is animated. `GET /api/v1/agent/events` carries a `media` map of `{width, height}` for the
`/media` images that page references, cached by path, mtime and size; uploads answer `width` and
`height` too. Markdown pictures carry `loading="lazy"` and `decoding="async"`.

A marker is read in prose, and the composer's field never shows one. The composer holds a
`.composer-attach` strip above the field, one `.user-file` chip per attachment, and the marker is
written into the message only at send time, from that strip, ahead of the words, in the protocol it
always was: `[image:<path>]` and `[file:<path>]`. A chip is a `button` whose `aria-label` names what it removes (`移除 notes.md`), its `x` drawn by `iconMarkup`, and one press removes that one attachment. A marker typed into the
field stays the characters typed. A payload that is empty or only dots names nothing and paints
`附件标记无效` on `.user-file.is-invalid` in `--fail`.

Uploading reports above the field, never over it: a `.composer-progress` band inside the composer
box, a 4px `--line` track with an `--accent` fill, the file name, the percentage and the bytes (`42% · 512 KB / 1.2 MB`), hidden again when the last file is stored or refused. A failed request keeps
the successful chips and stands in a `.composer-upload-failures` `role="alert"` strip inside the
composer box, one `.composer-upload-failure` row per failed file naming the file and reason in
`--fail` with 重试 and 关闭 buttons, until that file succeeds or the row is dismissed; the same
outcome also answers with the toast. A picture is requested as soon as its row is built, and its
box is reserved before the bytes land; the frame drops that reservation the moment the picture lands
and then ends on the picture's own last row, so the border never frames an empty band.

面板是舞台的第二列，不是浮层：舞台关闭预览时单列；打开时两列：对话列 `minmax(0, 1fr)`、面板列固定 `min(var(--pane, 400px), max(360px, 100vw - var(--rail) - 560px))`，`--pane` 默认 400px，可拖拽范围 360–560px（`ctrl-pane-w` 持久化，双击恢复 400px），无 work 列时对话列保底 560px。当 work 列与预览同时打开（≥1024px）时，`.page` 保持 rail | work | stage 三列，work 左侧轨道为 `clamp(240px, calc(100vw - var(--rail-icon) - var(--pane, 400px) - 480px), var(--work))`（rail 展开时用 `--rail-full`），舞台保持 chat+preview 两列：对话列目标 480px（`minmax(0, 1fr)`）、预览仍是舞台的第二列，宽度同为 `min(var(--pane, 400px), max(360px, 100vw - var(--rail) - 560px))`，timeline 与 composer 始终可见；关闭预览后舞台恢复对话单列，中栏 work 始终保留。视口 920–1023px 且 work 与预览同时打开时，预览占满视口覆盖页面，不与 work 挤成第三列；关闭后回到两栏。对话列的内容仍受
`--content-max` 约束并居中。视口宽度 ≤ 919px 时（`@media (max-width: 919px)`），面板改为贴底面板，与侧栏 `.aside`
在窄屏下同一形态：贴屏幕底边、顶部两角圆角、顶部一条 36×4 的把手（上面留 17px 空气，位于 24px 把手区）、底部让开安全区；打开时自底滑入，默认高度为
`--clamp-rail-sheet`（半开），对话在其上方可见；面板标题栏的切换按钮此态显示为「全屏」，按下后面板高度解除上限、自距顶 44px
处占满视口，按钮变为「退出全屏」，再按一次回到半开；关闭时向下滑出。不整屏覆盖、不跳转页面。视口 ≥ 920px 一律分栏。开合用 `transform` 滑入滑出，列宽用 `transition`
过渡。两套抽屉共用 `sheet.css` 的 72px 标题栏（顶部 24px 把手区 + 48px 行，左右内边距 16px、1px `--line` 下边框、14px/600 标题）、行内垂直居中的 44px X 关闭按钮与同尺寸图标按钮、`.sheet-grip` 把手、`--surface` 底色与 z-index 40；`drawer.js` 让两者共用同一遮罩和点外关闭，只关最上层、不穿透底层内容，Esc 同样逐层关闭。把手同时是连接状态灯：已连接绿（`--conn-ok`）、轮询/重连中黄（`--conn-warn`）、已断开灰（`--conn-down`），`title` 与 `aria-label` 同步为 已连接 / 轮询中 / 已断开；品牌脸的短横嘴巴（展开锁标、折叠 `icon.svg` 位与手机抽屉 logo）用同一套状态表和同一组三色，品牌 `title` / `aria-label` 同步为 `ctrl · 已连接 / 轮询中 / 已断开`；手机抽屉头部不再单列「已连接」点与文字，桌面 rail 删除独立连接圆点与文案，不再出现第二个状态指示。桌面三栏顶栏也共用这一条 48px 顶栏：同样的内边距、1px 下边框、14px/600 标题与 40px 按钮；收起侧栏与关闭预览都画 X 并标注「收起侧栏 / 关闭预览」，只有真正的历史返回仍用左箭头「返回」。

The panel is `--surface` with one `--line` edge on the left, a 48px head (file name at
14px 600, an 在新标签页打开 link, the 全屏 toggle, a refresh icon button, and a trailing X close in
the same 40/44px `.icon-btn` chip as the rail collapse), and a body that is the same
sandboxed frame §10 builds. No gradient,
no shadow, one preview at a time. Escape, the X close or a click on the shared scrim closes it and
returns focus to the card that opened it; 返回 stays the work header's history back. Loading says 加载中 in 14px `--fg-faint`; a failed fetch says 取不到文件：<status> with a 重试
text button. A skeleton belongs to a message card, not to this panel. The open state is not stored.

The head carries a 全屏 toggle beside the refresh button. The default is the split; fullscreen sets the stage's template to `0 minmax(0, 1fr)` and the toggle reads 退出全屏. The choice is remembered per file name under `preview.fullscreen.<basename>`, and closing does not clear it. At or under 919px the toggle drives the panel's own `.is-max` class instead.

Beside the toggle the head carries 在新标签页打开 (`external` glyph), an `a` that opens the same file as
its own page: `href` is `GET /api/preview?path=<basename>`, written when a preview opens and dropped
when it closes, with `target="_blank"` and `rel="noopener noreferrer"`. It is one `.icon-btn` chip — a
40px target above 900px, 44px at or below it — so a pointer and a thumb both reach it, and it carries
`aria-label` because an icon-only control has no word of its own. That page is never a ctrl page: the
route answers with `Content-Security-Policy: sandbox allow-scripts; …`, which puts the document in an
opaque origin, so the agent's HTML reads no `localStorage`, sends no ctrl cookie to `/api`, and
`connect-src 'none'` refuses its own requests. The sandbox is exactly `allow-scripts` — never
`allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-modals`, `allow-forms` or
`allow-downloads` — and it rides on every `/api/preview` response, so no caller can obtain the file
unsandboxed. The panel keeps reading the same bytes through `fetch`, which the header does not touch.

An image fence mounts one `<img>` per path, stacked in the fence's order, `width: 100%`, `object-fit: contain`, no height of its own, from `GET /media/<名>`. A name the route does not serve says 取不到文件：404, and an image the browser cannot decode says 取不到文件：网络错误.

A `view_image` tool card draws the picture it looked at as one `figure` above the folded output row: one `img` as wide as its column and no taller than `--clamp-shot`, `object-fit: contain`, the file name under it as a `figcaption`, and the receipt still in the output row. A press opens the same panel on that one path — the panel's 在新标签页打开 carries the image url — so a tall picture is capped in the card and read at full size in the panel. The bytes come from `GET /api/image?path=<absolute path>`, which answers only a file whose `realpath` is under the agent home or `/tmp`, only PNG/JPEG/WebP, at most 5MB, `GET`/`HEAD`, `no-store`, `inline`, with the media CSP; a path that escapes those roots is 403 and no byte of it is read. A picture the browser cannot load is replaced by the file name and one line 图片加载失败 — never a torn icon — and the tool result keeps its own state.

A picture the assistant read through `view_image` comes back to it as a `user_message` whose kind is
`view_image`, never as a message the human sent: the text leads with `[view_image] You (the assistant) called
view_image yourself — this picture was not sent by the user:` above the `[image:<path>]` marker, so the model
reads who looked at it, and nothing counts that event as the human's — not the inbox, not a `user` card, not the
memory role `user`. The timeline paints that row on the tool side of the column as a folded `.view-image-block`,
a `details` whose `summary` names `view_image` beside 助手自己用 view_image 读取的图片 · 不是你发送的 and whose
body holds the picture, and never as `.row-user`. A picture the human sends, with words or without, keeps its
own `.row-user` bubble and its `.user-images` strip; a legacy log row that holds only the marker right after a
`view_image` receipt is served under the same kind, and the same sentence is put beside it on the wire.

A document always fills the panel's own width (`width: 100%`), so its own breakpoints decide the layout: a phone-width panel gets the phone-width page at the page's own type size, and the panel never widens the frame to the content's drawn width, shrinks it to fit, or scales it. Content wider than the frame stays inside the frame's own viewport rather than pushing the frame past the panel; the wrapper stays `.html-embed`, `position: relative; overflow: auto`. The panel re-measures when its own width or height moves by more than 40px. The fit is never animated. The panel fetches `GET /api/preview?path=<name>`, reading
`<data root>/preview/<name>` (default `~/.ctrl/preview/<name>`): relative paths only, `.html` / `.htm` only, 1MB ceiling, a `realpath`
under the root, `GET` only, `no-store`, §10.2's CSP as a header with `sandbox allow-scripts` ahead of
it. The client sends the basename of
the path in the fence and nothing else.

## 12. The focus lines the agent reads

1. One line per item carries id, key, state, text, age and evidence; a blocked row's why is clipped to 40 characters (`BLOCKED_WHY_LINE_MAX`). A new field is added only when it replaces one, or when the block keeps the same row count.
2. `focus_list` sits in every turn's request (~1000 characters, ~250 tokens). The persona names it as the answer to one question — "is this work already open?" — and a `focus_set` that repeats a key answers it for free.
3. `recall` stays at or under 600 characters of description and 900 of parameter schema, and `tests/unit/recall.test.ts` fails when either budget is crossed.

## 13. Charts

1. Length is the encoding, so hue is spent only when length runs out: one hue at two levels (`--chart-bar`, `--chart-bar-strong`) for a single series; `--series-1` … `--series-6` when two or more series share one frame. A threshold is a reference, not a class: it stays the accent, drawn dashed and named 阈值 with its own value.
2. The axis carries the unit and has no title: a tick reads `120 次`, and no rotated `次数` stands over the bars. A property of the scale stays in the title, in words (`… · 对数刻度`).
3. The legend carries the values and sits under the plot: a swatch, a name and the number that row stands for. Pointing at a row quiets every other series.
4. A share of three or more parts is a 100% stacked bar. A ring is allowed only for exactly two parts when the ratio itself is the message (`neverSpec`). A pie is never built.

## 14. What a block says

1. Standing text is a label, a value and at most one short qualifier: a label ≤8 characters, a qualifier ≤10, everything else folded.
2. The fold is a native `<details>`, one per block, with the browser's own triangle and the word 说明 — no icon.
3. Nothing is hover-only: a `title` may never be the only way to reach a value, and a hint may only repeat what is already readable, inside the one hover block §6.2 allows.
4. A term keeps its name, Chinese first: 唤醒 wake, 回合 turn, 子任务 worker, 做梦 dream (historical rows still carry that kind), and `Token` untranslated.
5. A real identifier is not translated: `memory.db`, `events.jsonl` and `store.sqlite` stay as written, in `--font-mono`.
