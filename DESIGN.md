# DESIGN.md — visual rules for the ctrl web client

This file is the single source of truth for how the web client under `src/web/public/` looks.
It is a rule set, not a suggestion: every change to `index.html`, `styles.css`, `app.js`,
`markdown.js`, `icons.js` is checked against it.

Authority order: this file > existing CSS > habit. If code and this file disagree, the code is
wrong. When a rule here cannot be met, change the rule here first (in the same commit) and say why
in the commit message — do not quietly break it.

## 1. Layout and information

1. No boxes inside boxes. A card that contains a card, a panel that contains an outlined panel, an
   input that sits inside its own bordered block — all forbidden. One container level per region.
2. No decorative dividers. A hairline may separate two data regions; it may not decorate a
   heading, a list item or a footer.
3. No taglines, subtitles, section headers restating content, secondary labels, or explanatory
   copy. Text is either information the user acts on (a value, a name, a state) or it is not
   rendered. An empty state says one short line. When the region is empty only because nothing has
   been created yet, that line may name the single affordance that creates it — for the focus
   panel that is `没有 focus，在上方输入，回车就建一条` — and nothing more: it points at what is
   already on screen, and adds no button, no second entry point, no second sentence. The focus
   line is the whole rule in one 21-character sentence: it names the region, names the field
   (`在上方输入`) and names the key (`回车`), and that is all it does. It is never more than one line
   because a second line would be a second instruction, and it stays on `.panel-empty` — never
   `.panel-note.is-fail` — because an empty list is not a failure. Both facts are what make a
   placeholder, an empty list and an error tellable apart at a glance (§1.3). If the line
   needs two clauses to be understood, the affordance is wrong, not the copy. "Nothing here yet"
   and "this failed" are not the same voice: an empty state carries `.panel-empty` (the faintest
   ink, a looser line, no failure class), while a failure keeps `.panel-note.is-fail`. A
   placeholder, an empty state, a clamp hint and an error must be distinguishable at a glance.
   A counter that has not loaded says `—`, never `0`: `0` is a measurement, `—` is the absence of
   one. A phone that shows `workers 0` while the job list is still in flight tells the user
   something false. The same `—` carries "not known yet" for every counter in the status bar and the
   side panel; only a value the client has actually received may be rendered as a number. The four
   rail counters — focus, worker, 变更 and 记忆 — are one measurement, taken once by one reply
   (`GET /api/counts`), so they arrive together and, when that reply fails, all four say `—` in the
   same frame: numbers that each appear or vanish on their own read as broken things. A
   field the server could not compute is `—` on its own while the others keep their numbers; it
   is never spelled `0`.
   The reply still counts the inbox, because a question is something the server measures for the
   agent; the rail paints four of its five fields, and the questions themselves are on the focus
   panel (§1.8), so a field with no row of its own is never painted as a number nobody placed.
   The focus row and the rail toggle carry one badge, and it is not a counter: an 8px `--fail` dot,
   drawn only while a focus item is `blocked` on an unanswered `user` wait — the ink
   `.focus-item[data-state="blocked"]` already uses for that state — because that is the set that
   cannot move without the reader. `#focus-count` counts every active item and the badge claims a
   subset, so the two may disagree; the badge answers "is anything mine" and the number answers
   "how much is there". A wait on a `signal`, a `job` or a `proposal` clears itself and lights no
   badge: a dot that lights for the world trains the reader to ignore the one that is about them.
   `.aside` hides itself when the rail collapses, so the toggle carries the same badge from the
   same measurement, and its `aria-label` names the count (`导航（2 项待处理）`) because a dot alone
   is colour, and colour alone is not a state.
4. Hierarchy comes from type weight, text color, and space. Not from borders, backgrounds,
   icons, or explanation.
5. Every spacing value is on the 4px grid (§5). Component padding and margins are 1.5x the usual
   density: prefer air over content.
6. One form has one navigation surface, and a phone opens one sheet, never a sheet on a sheet. At or
   below 919px the rail *is* the phone's one overlay: every page lives in it, and a detail — a focus,
   a job, a proposal, the evolution timeline — opens inside the page it belongs to, in that page's
   own scroll, never as a second dialog. That is §1.1 applied to overlays: a drawer inside a drawer
   is a box inside a box. The setting rows are one DOM node, moved between `.aside-scroll` and the
   work page at the breakpoint, never copied into two truths; the dialog role and
   `aria-modal` live on the node only while it really is a modal, so the same content is never
   announced as a dialog while it sits in the page. On a desktop the same page keeps its column and
   its own scroll; inline on a phone the rows have no scroll box of their own and the rail scrolls
   once.
   Tapping 设置 on a phone does not append a block under memory: the sheet changes what it shows.
   The rail takes `data-view="settings"`, the four sections and the four footer rows leave the flow,
   the rows take their place from just under `.side-head` down to the sheet's bottom edge, and 返回 —
   the view's first row, a button carrying `aria-label="返回菜单"` — puts the menu back. Closing the
   sheet does the same, so the next open is the menu, never a settings view the user did not ask for.
   It is still the same single node in the same `.aside-scroll`, and that stays the one scroll
   container: the view is `flex: 1 1 auto` in a rail with `padding: 0`, the rows keep
   `overflow: visible` and no `max-height`, and the sheet's own scroll carries what does not fit.
   Nothing is raised above the sheet (§1.1): one surface, one scroll, no second positioning layer,
   and no `role="dialog"` — a view inside the phone's one overlay is not a second overlay. The
   `N 项 · 显示高级配置` line is that view's tool row, not a card: full width, 44px, left aligned,
   no outline.
   At or below 900px the six block tabs of the settings page are not a left strip: they are one
   bottom bar. Six equal cells sit in a row, each icon over a 12px name, 56px tall as a floor and
   never under 44px wide (a name that wraps to two lines makes the bar taller, never narrower and
   never a scroll box of its own), full bleed to the sheet's edges, `position: sticky` on the bottom of the sheet's one
   scroll area and in the flow, so the rows come to rest above the bar instead of under it. The
   sheet hands its own bottom padding to the bar (`.aside.sheet:has(...)`), so
   `env(safe-area-inset-bottom)` is reserved once and the bar reaches the screen's edge on a phone
   that has no inset at all. The bar shows every block at once: it has no folded 44px state and no
   132px one either, the expander leaves the row, and a phone never opens the layer, so Escape keeps
   one meaning there — it closes the page. Above 900px nothing moves: a 44px strip that opens to
   132px over the rows, folding first on Escape, closing the page only once folded.
7. A desktop is four columns, and the rail is one level. `.page` is
   `grid-template-columns: var(--rail) var(--work) minmax(0, 1fr)`. The 界面 column (`.work`,
   `grid-column: 2`) sits against the rail, between the rail and the conversation; `.stage` is
   `grid-column: 3`, so the preview panel stays that element's own second column (§11) and opening a
   preview never moves the work column. `--work` is `0px` while the page carries no column and
   `440px` under `.page.has-work`; a closed column costs no track, and a zero-width column paints
   nothing and never scrolls the page. While a preview collapses the track the column leaves the
   grid in the same rule, so the hairline it would otherwise paint on the conversation's left edge
   leaves with it.
   Width is exclusive below 1720px: opening the work column closes an open preview first, and the
   two never paint together — four columns are only allowed where the conversation keeps its 400px
   floor (260 rail + 440 work + 400 chat + 560 preview = 1660); the rule keeps the conservative 1720.
   Below that one of the two side
   columns is open at a time; the rule belongs to the conversation, not to either panel.
   Each of the three desktop columns is the user's to size: a 5px `separator` sits on the rail's
   right edge, the 界面 column's right edge and the preview panel's left edge, and a pointer drag
   writes the track as an inline custom property — `--rail` (with `--rail-full`, so the rail element
   is as wide as its track) on `:root`, `--work` on `.page` (the element that carries the `440px`),
   `--pane` on `:root`. Inline outranks both `:root`'s default
   and `.page.has-work`, so the sheet keeps one truth per width. A drag stops at the bound instead
   of passing through it: `--rail` 240–420, `--work` 320–640, `--pane` 360–720. The width survives
   a reload through `ctrl-rail-w` / `ctrl-work-w` / `ctrl-pane-w`, and boot runs the stored number
   through the same clamp before it paints. Each handle is a `[role="separator"]` carrying
   `tabindex="0"`: `ArrowLeft` / `ArrowRight` move it 16px, `Shift` makes that 64px, and a
   double-click forgets the width, so the 260 rail, the 440 work and the 560 preview come back.
   Below 920px nothing is painted: a phone has one column, so there is nothing to drag, and the
   handles leave the tab order with the column. While a preview collapses the work track (below
   1720px) the work width steps aside too, so the two columns keep their exclusive rule and a
   dragged 640px cannot revive a track the layout closed.
   Below 920px there is no work column, and below 900 the rail is the phone's one sheet (§1.6), so
   the pages become views inside it — the same `#work` node moved into the rail's scroll area,
   one page shown at a time, the rail's rows leaving the flow, and 返回 puts the menu back. No second
   sheet is raised above the rail.
   A page that has a second level shows it in place: the row list leaves the flow, the detail takes
   the same column and the same one scroll, and 返回 (`#work-back`) leaves the detail before it
   leaves the page. Escape takes the same order — detail, page, sheet — and there is no third layer
   to take: a detail view is not an overlay, so it carries no `role="dialog"`, no backdrop and no
   z-index of its own.
   The rail is one level of navigation, not a stack of disclosures: a group caption (编排 / 记忆)
   above rows of icon + name, the count after the name where the module has one, and no chevron on
   any row. Every row is a `button` carrying `data-work-open`; a click opens the page that row names
   — focus, worker, 变更 or 记忆 — in the 界面 column, and the row of the open page carries
   `aria-current="page"`. The four pages are siblings in that one column, so switching one for
   another costs a hidden attribute, never a second layer; the rail itself never grows. 收件箱 is
   not one of them: the questions that wait for a human belong to the focus item they block, so
   that page carries them (§1.8).
8. The focus panel opens with 等你处理, and the questions live there. A `blocked` focus whose
   blocker is a person — a `user` ref that carries a question — is listed in that area once, above
   the list, and leaves the list below for as long as it waits: one row, one place, never both. A
   row that moves up takes its child rows with it, flat, so a child is never left indented under
   nothing; the area is never capped, so a question shows whole and the page scrolls for it, and
   neither it nor the list below carries a cap or a scroll of its own: the one scroll the page owns
   is `.work-body`. The row shows the whole question
   in a single paragraph (the full sentence, never a prefix of it), one `button` per option where
   the question offered options, one field with 回答 for a typed answer, and 不答，停掉 for a
   question the human decides not to answer. Those controls act on the question, not on the row: an
   answer is the text of the option or the field, 不答，停掉 withdraws the question with a reason
   that says so and drops the focus that was waiting on it — closing a question stops that work for
   good, it never releases it — and a click inside that answer block never cycles the focus state
   the row owns. The panel re-reads the focus list after either call instead of removing the row on
   its own word, and the controls are disabled while the call is in flight, so a second click cannot
   answer twice. A `decision` focus is the shape this rule makes: the agent asked without naming an
   item, so the question opened one — `blocked` while nobody has answered, `done` once someone has,
   and never `open` again, because nothing left to decide is nothing to dispatch. An open question
   whose focus is gone — none was ever opened, or it settled — gets a fresh `decision` focus on the
   next reconcile, so no question waits where the panel cannot draw it. A `user` ref written before
   questions existed carries no question, so it keeps its 你回答 line and offers no control.

## 2. Color: five jobs, not a taste

A colour token is a job before it is a value. There are five jobs, and each is measured against its
own yardstick — the numbers are §2.9's laws, and the values they measure live in
`src/web/public/styles.css` and `src/web/public/palettes.css` (§7), never in this file:

| Layer | The job | Hue | Measured against |
| --- | --- | --- | --- |
| Surface 表面 | the ground content sits on | none | another ground: the page and the rail must be tellable apart, by ≥1.5% of relative luminance (§2.4) |
| Ink 墨 | text, and nothing but text | none | the ground: strong / body / dim / muted ≥4.5:1, faint ≥3:1 (§2.9) |
| Stroke 描边 | separation, and nothing but separation | none | no floor as a separator; a control's own outline is a 3:1 graphic; never a data value (§2.9) |
| Accent 强调 | the one "look here" | one hue | the ground: ≥4.5:1 (§2.9) |
| Data 数据 | encoding a number | hue is the point | ≥3:1, class pairs ΔE ≥25, sequence levels ΔE ≥25, ΔE ≥25 from Ink (§2.9) |

State is not a sixth layer. Success, failure and warning never take a hue of their own: they are a
weight, an opacity and a shape — a failure is a filled dot, a normal row is a hollow one — so a
reader who cannot tell red from green reads the same state as everyone else. That rule is older
than this table and it does not move; it is why `--fail` is the strongest ink of its theme rather
than a red (§7).

1. 90% of the painted area is neutral: white, black, and grays. At most 10% carries the single
   accent color, and only to mark the primary action or the one number that matters.
2. One accent. There is no second accent, no semantic rainbow, no per-state hue (no red/green/blue
   trio). State is carried by weight, opacity and the accent — not by new hues. One scoped
   exception in data, and this paragraph is the whole of it: the data series of a chart may carry
   categorical hue (`--series-1` … `--series-6`, §7). Everything that is chrome — buttons, state
   marks, emphasis, borders, surfaces, the rail, badges — stays neutral plus the one accent, and
   the exception reaches no chrome rule. The reason it exists: a stacked bar whose three segments
   are three steps of grey is a legend of three grey dots on a 390px phone, and nobody tells
   prompt from cached there. Hue is the encoding a chart spends only when length already carries
   the number — a single-series chart wears one hue at two levels (`--chart-bar` for every bar,
   `--chart-bar-strong` for the one bar that matters), a chart with two or more series in the same
   frame spends the hue budget, and a threshold line is a reference, not a series, so it stays the
   accent. A data mark never wears `--fg`: the bars and the sentence beside them are two different
   things, and a bar drawn in the body colour reads as a wall of text.
   `tests/unit/chart-palette.test.ts` measures the palette instead of trusting it: every series
   colour is at least 3:1 against `--surface` and `--panel`, and the fifteen pairs of a theme are at
   least 25 CIE76 ΔE apart; both bar levels are at least 3:1 against those two cards, at least 25 ΔE
   apart from each other, and at least 25 ΔE away from `--fg`. Six greys pass neither measurement,
   which is the point of writing the numbers down.
   The brand mark is the one colour on the rail that is neither chrome nor data; §2.10 says what
   it may keep and what it may not.
3. No gradients (linear, radial, conic, text, mask). No neon. No saturated fills. Shadows are at
   most one soft ambient layer for real overlays; no layered card shadows.
4. Depth without color: borders are neutral hairlines; surfaces differ by a few percent of
   lightness. There are exactly two base surfaces and they must be tellable apart at a glance:
   the page (content, `--bg`) and the rail (chrome, `--surface-soft`). The rail is a few percent
   away from the page — darker in the light theme, lighter in the dark theme — and its edge
   carries one hairline. Never paint the rail with the page colour: a sidebar that melts into the
   content is a defect, not minimalism. `tests/unit/rail-surface.test.ts` fails if the step
   disappears or grows into a card, in every colour system (§2.6), and a colour system's step must
   also be at least 1.5% of the page's relative luminance: a tinted rail and a tinted page can pass
   a contrast ratio while still reading as one surface.
   **A light theme has no third surface, and that is a constraint rather than an omission.** A dark
   theme stacks three: `--bg` below `--surface`/`--panel` below `--panel-2`. A light theme's page
   is already near white, so there is nothing above it to step to — `--surface` and `--panel` alias
   `--bg` there, and the only step that exists is `--surface-soft` / `--panel-2` below the page.
   The consequence is a trap: `background: var(--panel)` on a hover or a selected state changes
   nothing in a light theme, so the state reads as absent while the rule looks correct. A state that
   paints a ground must therefore paint `--surface-soft`, `--panel-2` or `--bg-soft`, or carry a
   border instead; `tests/unit/state-grounds.test.ts` fails on any state rule that reaches for the
   page's own tokens.
5. Theme is a user choice with a system default, and the choice always wins. Three modes:
   `auto` (follow `prefers-color-scheme`, the default), `light`, `dark`. The choice itself is the
   server setting `theme` (§8.4) — that is the truth, and every client on that root agrees on it.
   The mode is applied to `<html>` as `data-theme-mode`, and pinned as `data-theme="light|dark"`;
   `auto` removes `data-theme` so the media query decides.
   There are two sources and they have a fixed order: `ctrl-theme` in `localStorage` is a
   first-paint cache, the setting is the answer. `theme.js` runs in `<head>` before the stylesheet
   and paints from the cache, so the first frame is already the palette of the last visit and never
   flashes the wrong one; when `/api/settings` lands, the setting's value is applied and written
   back to the cache by the same function that paints it, so the two cannot drift and a stale cache
   is overwritten, never merged. Consequences worth knowing: a cached value the server no longer
   has disappears the moment settings load, a save in the drawer repaints without a reload, and a
   device that has never been here boots on `auto` and flips once — after that the cache matches
   the server and boots are flicker-free. The two dark palettes (the media block and
   `:root[data-theme="dark"]`) must stay byte-identical in their token values;
   `tests/unit/theme-toggle.test.ts` fails when they drift. Never hardcode a palette in JS.
6. Colour system is the second user choice, and it is orthogonal to the first: depth (light/dark)
   decides how bright the interface is, colour system decides the hue of its base and its accent.
   Four systems, named by the `palette` setting (§8.4) and applied to `<html>` as `data-palette`:
   `candy` (the default) is the neutral palette `:root` in `styles.css` already carries, and
   `terracotta`, `forest`, `dusk` are the three warm, cool and violet ones in
   `src/web/public/palettes.css`. `candy` is the absence of the attribute: no block restates it, so
   there is exactly one definition of the default and nothing to drift against. A system restates
   the whole colour layer — every surface, ink, line, accent, chart bar and series colour — because
   a warm page under a neutral gray card is two palettes in one frame. Each system opens the same
   three block shapes §7 lists, one attribute deeper: `:root[data-palette="terracotta"]`, the
   system dark block `:root[data-palette="terracotta"]:not([data-theme="light"])` under
   `prefers-color-scheme`, and the pin `:root[data-palette="terracotta"][data-theme="dark"]`,
   which repeats the system dark block verbatim. The two axes cannot overwrite each other:
   `data-palette="dusk" data-theme="light"` is a light dusk, and `data-palette="dusk"` on a dark
   system is a dark one. The first-paint rule is the same one the mode uses: `ctrl-palette` in
   `localStorage` is a cache painted by `theme.js` before the stylesheet runs, the setting is the
   answer and overwrites it. Every law in §2.2 and §2.4 is measured on all four systems in both
   modes, not just on the default: a colour system does not buy an exemption from the numbers.
   The system cannot ride inside the `theme` setting: that enum is pinned to `auto` / `light` /
   `dark` (§8.4), so a hue stored in it would turn every depth-and-hue pair into a value of one
   list, and a client that only understands depth would have to guess. Two axes are two settings;
   `palette` is the second one — four values, fallback `candy`, and the two axes never overwrite
   each other.
   The chart module re-reads its palette through a `MutationObserver` on `<html>`, and its
   `attributeFilter` must carry `data-palette` beside `data-theme` (and `data-theme-mode`): a canvas
   reads its colours once per draw, so a system switch the filter does not name keeps painting the
   old system's bars until something unrelated repaints the plot.
7. Who may take a colour from which layer. This table is the most useful thing in the section: it
   makes the default right, so nobody has to be told. A `✓` is a layer an element may take its
   colour from; a `—` is a claim it may not make, and a review that sees one is looking at a
   defect, not at a taste.

   | Element | Surface | Ink | Stroke | Accent | Data |
   | --- | --- | --- | --- | --- | --- |
   | page, card and rail ground | ✓ | — | — | — | — |
   | body, title, label, number | — | ✓ | — | — | — |
   | hairline, border, the outline of a control | — | — | ✓ | — | — |
   | primary button, the one number that matters | — | — | — | ✓ | — |
   | one series (bars, a row, a ring) | — | — | — | — | `seq` |
   | two or more series in one frame (stacked, grouped) | — | — | — | — | `cat` |
   | threshold / reference line | — | — | — | ✓ | — |
   | the plot's grid and its axis labels | — | ✓ faint | ✓ | — | — |
   | state: success, failure, warning | — | ✓ weight, opacity, shape | — | — | — |

   Two rows are worth a sentence each, because they are where this went wrong. The grid and the
   axis labels are furniture, not data: the grid is a separator drawn inside the plot and an axis
   label is text, so they wear Stroke and Ink faint — and because those two live in the data family
   (`--chart-grid` and `--chart-axis` today, §2.8), the borrowing is visible instead of being a
   mistake somebody finds later. A state is Ink and never Accent, and never Data: a red dot and a
   green dot are two hues doing a job the shape already does, and the shape survives a reader who
   cannot tell the two hues apart.
8. Name the job, not the look. The names this file inherits describe appearance — `--fg`,
   `--fg-dim`, `--line` — which is why a misuse reads as reasonable:

   | Written today | What it says |
   | --- | --- |
   | `--chart-1: var(--fg);` | the bar is the body colour — and the line reads as fine |
   | `--chart-5: var(--line-strong);` | data is a divider — and the line still reads as fine |

   Named by job, the same two lines are wrong on sight:

   | Written by job | What a review sees |
   | --- | --- |
   | `--data-seq: var(--ink-strong);` | a series in the text colour — wrong at a glance |
   | `--data-cat-5: var(--stroke-strong);` | a category in a divider — the same |

   The target names, family by family:

   | Today | Target | Why the target is the better name |
   | --- | --- | --- |
   | `--fg` / `--fg-body` / `--fg-dim` / `--fg-muted` / `--fg-faint` | `--ink-strong` / `--ink-body` / `--ink-dim` / `--ink-muted` / `--ink-faint` | `fg` does not say it is for text; `ink` says nothing else may wear it, and the five rungs are ordered by strength |
   | `--line` / `--line-strong` | `--stroke` / `--stroke-strong` | `line` collides with a chart's reference line; `stroke` says separation, and never data |
   | `--chart-1` … `--chart-5` | `--data-seq` / `--data-seq-strong` | the ladder was ink pretending to be data, so the name now names the job: one sequence, two levels |
   | `--series-1` … `--series-6` | `--data-cat-1` … `--data-cat-6` | `series` and `seq` both read as "sequence"; `cat` is a class, `seq` is a scale, and the two are not interchangeable |
   | `--chart-accent` / `--chart-grid` / `--chart-axis` | `--data-ref` / `--data-grid` / `--data-axis` | the same split: a reference, a grid and an axis are three jobs |
   | `--bg` / `--surface` / `--panel` / `--panel-2` / `--surface-soft` / `--bg-soft` | `--surface` / `--surface-soft` / `--surface-raised` | six names for three grounds, and six names invite a fourth |

   The disabled ink step (`--fg-mute`) and the control outlines (`--stroke-control`,
   `--stroke-control-disabled`) travel with the family they belong to — they are one more rung of
   Ink and two more Strokes, not names of their own.

   **This round executes no rename.** The four colour families appear 637 times across
   `src/web/public/*.css` (372 of them in `styles.css`) when this paragraph was written, every rule
   that consumes a token is a site that has to move with it, and the guard's rule is that a name's
   declaration and its references move in the same commit (§7). A migration of that size is
   scheduled on its own, with the tests as the net; smuggling it into a palette change would make
   one review out of two. The principle is in force from now on: a new token is named for its job,
   and a rule that borrows across layers is argued for here before it is written.
9. The laws: measure, do not trust. Each of these is a number a test can decide, and together they
   are what "the palette is right" means. The values are not in this file (§7); the thresholds are.

   - **Ink on every ground.** strong / body / dim / muted ≥4.5:1 and faint ≥3:1 — each rung
     measured against **every** ground that carries text: `--surface` (the page), `--surface-soft`
     (the rail) and `--panel-2` (cards and overlays). faint is the only rung allowed below the text
     floor, which is why it carries a hint and never a value (`tests/unit/button-disabled.test.ts`
     measures the disabled rung against the same 4.5:1, and requires faint's contrast to sit under
     that rung's).
     One ground is not enough, and the arithmetic says why — §2.4 turns the same arithmetic into the
     rule for surfaces: the three grounds sit only a few percent of relative luminance apart, and a
     ratio is `(lighter + 0.05) / (darker + 0.05)`, so ink that clears the page at 4.5:1 loses
     roughly those few percent the moment it lands on the rail or a card, and crosses the floor with
     nothing else changed. A rung can therefore read fine on the content and thin in the sidebar,
     which is not a theory: it shipped that way in all three colour systems.
     `tests/unit/ink-grounds.test.ts` measures every rung against all three grounds in all four
     colour systems, both dark blocks included, so a rung that only clears the page fails.
   - **Data on Surface.** Every data-encoding token is ≥3:1 against the surface it is drawn on —
     both `--surface` and `--panel`, because the one chart is drawn on both.
   - **Classified pairs.** The fifteen pairs of `--series-1` … `--series-6` are ≥25 CIE76 ΔE apart
     in each theme, and each carries more than 20 of Lab chroma: a grey is not a hue, and two
     grays are not two classes.
   - **Sequence levels.** `--chart-bar` and `--chart-bar-strong` are ≥25 ΔE apart, and every
     data-encoding token is ≥25 ΔE away from `--fg`: a bar may never wear the colour of the
     sentence beside it.
   - **A stroke is never data.** No data-encoding token may take a `--line*` value, and no chart
     token may be named after a stroke. The two furniture tokens are the written exception, and
     only because of the row they answer in §2.7: `--chart-grid` is `--line` and `--chart-axis` is
     `--fg-faint`. They are never handed to a series.
   - **Both dark blocks are one palette.** The `prefers-color-scheme` block and
     `:root[data-theme="dark"]` carry the same tokens with the same values, token for token
     (§2.5), and every colour system's pin repeats its own media block the same way (§2.6).
   - **The rail steps off the page.** The step is ≥1.5% of the page's relative luminance in every
     colour system (§2.4), and `tests/unit/rail-surface.test.ts` also holds it inside a contrast
     band in both themes, so the seam can neither vanish nor turn the rail into a card.

   **One global 3:1 is the wrong yardstick for the whole page**, and this is the paragraph that
   says why. Surfaces are measured by a share of relative luminance, not by a contrast ratio:
   contrast is `(lighter + 0.05) / (darker + 0.05)`, and the same `0.05` is added to both ends, so
   it dominates near black and disappears near white. Work it out on an example rather than on any
   one palette: two grounds at luminance 0 and 0.007 are 1.14:1 apart and 0.7% apart, while two at
   0.914 and 1.000 are 1.09:1 apart and 8.6% apart — the step twelve times larger is the smaller
   ratio. A floor written as one number would therefore pass a dark rail one twelfth the step of a
   light one it calls equal, which is exactly how a tinted rail dissolves into a tinted page while
   both still read as "a few percent away". Strokes are not measured at all: a hairline separator
   has no floor, and a 1.2:1 line is still a line. The one stroke that is not decoration is the
   boundary of a control, which is a non-text graphic and clears 3:1
   (`tests/unit/button-disabled-contrast.test.ts` fails a disabled outline under it).
   Ink is text and takes the text floor; Data is a graphic and takes the graphic floor. Four jobs,
   four yardsticks — one global number is why the old §2 could not catch the three bugs that put
   this section here: a divider spliced into the data scale, a body ink spent on bars, and a single
   series fixed for its hue while the shape of the problem stayed.

**The brand mark is an asset, not a layer.** The ctrl artwork — `icon.svg`, `logo.svg`,
`logo-dark.svg` and the two PNG icons in `src/web/public/` — keeps the colours it was drawn with in
every theme and every palette: the plate, the near-white ink of its face and its amber cursor.
Those values live in the artwork, not in `styles.css` or `palettes.css`, and no palette repaints
it: a mark the product's own theme editor can recolour is a theme, not a mark. §2.2's one accent
is the rule this bends, and it buys exactly one exception, the mark itself — its cursor is the
mark's own amber and not `--accent`, no other element may sample a colour out of an asset, and the
mark's ink never becomes text, a border or a state, so the rail still speaks in neutral plus the
accent everywhere the logo is not.

`tests/unit/design-guard.test.ts` reads the stylesheets, so it cannot see these five files.
`tests/unit/public-brand-assets.test.ts` holds the pair instead: both lockups exist and are one
drawing that differs by the wordmark's ink alone, every asset on the list answers before login, and
exactly one lockup paints per theme.

## 3. Type

1. Geist everywhere (`--font-sans`). The Geist family's monospace member (`Geist Mono`) is allowed
   for ids, counters, logs and code; that is still Geist.
2. Sizes and weights come from the scale in §7. Titles are 18px at 600–700; body is 16px or 14px
   at 400–500, and reading text is `--text-read`: 16px, 15px below 620px. Nothing else exists.
   One rung sits between title and body: a settings row label is `--text-small` (14px) at
   `--weight-semibold` (600). It is the title of a single row — §3.4 asks the title of a region to
   be heavier and darker than the body beside it, and 18px would shout a label that shares its line
   with a 16px control. The pair is the row-title rung, not a new size.
3. Primary text is `--fg`, secondary text is `--fg-muted` — two tokens that answer the theme, so
   the same rule holds in both (§7; the values live in the stylesheet, never here). Numerals use
   `font-variant-numeric: tabular-nums` so counts do not jitter.
4. Titles are heavier and darker than body. Body is lighter in weight and in color. Never the
   reverse.
5. A text control is `--text-body` (16px) at every width — `input`, `textarea`, `select`,
   `[contenteditable]`, whatever class it carries. iOS Safari zooms the whole viewport when a
   focused control's `font-size` is under 16px, so a 14px field is not a smaller field on a phone:
   it is a page that has to be dragged sideways to see what the user is typing into. That is
   platform behaviour, not a taste, so no palette, breakpoint or tighter fit buys it back. The
   floor is declared once for the bare element; a class may only move away from it upward, and
   never inline — an inline `font-size` outranks the floor and hides from
   `tests/unit/mobile-input-zoom.test.ts`, which fails the build on either.

## 4. Radius

`8 · 12 · 16 · 24 · 40` px, chosen by the size of the thing: controls 8, inputs and rows 12,
panels 16, mobile sheets 20, drawers and dialogs 24, full-page overlays 40. No
half-circle avatars, no `50%` pills, no value outside the scale.

The composer is 24 (`--radius-lg`) above 900px, not 40. It was a 40px capsule while it held one
line of text and a floating pair of buttons; it now holds three stacked bands — the run panel,
the field with its toolbar under it and the queue — and a 40px corner on a box whose first band is
38px tall draws a capsule with a lid, not a field. 24 is the drawer's rung, and the drawer is the
same shape: a surface that arrived over the page and has three things stacked in it. The ring the
spinner draws is `--radius-lg` on a 12px box: radius clamps to half the side, which is how a circle
is stated with a token — a literal `50%` is what this section forbids, and the guard reads the
declaration, not the box.

Below 900px the composer is 16 (`--radius-md`) instead. It still stacks three bands once it holds
text, so it is not a control (8) and not a row (12); it is not 24 either, because the reasoning
above borrows the drawer's rung for a surface that arrived over the page, and the phone composer
never arrives — it is the page (§1). §1.1 already strips its border, its shadow and its blur at
that width; a 24px corner on a fill is the drawer's shape drawn around a box that no longer floats,
and the rung has to move with the material or the corner claims an elevation nothing else in the
rule provides.

The composer rests as one line at every width while it holds nothing. The field and its toolbar
share the field's band — the toolbar beside the field, not under it — and the send control rests as
the image control's own square: 40px above 620px, and on the phone the 44px square it already takes
there, its arrow alone. The label is not removed, it is clipped, so the control still says 发送 to
anything that reads it rather than looks at it. A 390px page still leaves the field 240px of the
band beside those two squares, so the phone folds on the same rule as the desktop instead of resting
two bands tall and reading as a field with a line of nothing under it. The moment the field holds
text, or an attachment stands on the strip, or an image is dragged over the field or is being uploaded
into it, the box unfolds into the three bands: the box grows by the toolbar's height, the image control
travels to the band's left end, and the send control widens to name itself. A change that lands while the previous one is still flying
starts from where the box visibly is and is measured against the shape it is flying into, never
against the height the last flight pinned. That is three moves in an order, not one, so it wears the
morph register (§8.5): the box grows its own height first and stops, the controls then travel by
transform from where the line kept them, and only then does the send control's width and padding
interpolate between its two resting sizes. The three cannot share a frame — the controls would fly
through a box that has not made room for them yet, and a width that changes while the control is
still travelling reads as one shape smearing into another instead of a control that arrived and then
named itself. Above 900px that is 70ms of growth, 128ms of travel and 122ms of naming, 320ms in all.
Folding back runs the same score in reverse: the label clears first (122ms), the controls travel home
while the room they need is already there (128ms), and the box closes last (70ms), so the line never
sits in a box that shrank out from under it. The band the field sits in wears that same frame, read
the other way: it is pinned to its unfolded height for the whole wait, so the 40px it gives up cannot be
spent at the top of a box that is still open. `align-content: end` puts the box's slack above the run
panel, and a band that collapsed on its own would hand it exactly that slack — the panel and the field
would drop 40px under a blank strip and then sit still while the box's top edge crawled down after
them. Held on the box's own segment, the wait moves nothing inside the box, the folded band keeps its
field and its toolbar on its own bottom edge so nothing drifts within it, and the 40px come back on the
same 70ms the box closes on. Growing needs no such hold: it takes the box's first segment with no delay
on it.

The phone plays the same score with the segments it has: 56ms of growth and 102ms of travel, 158ms
in all. At 620px and below the send control is its arrow alone (`styles.css`), so there is no label
to clip and no third segment — that segment does not exist there, it is not skipped. Both widths
animate because this is one component: the phone field is the same box folded, and a flat fill (§1.1)
says the box does not float, never that it does not move. Sequencing is what forced a fourth duration
token instead of `--motion-base`: three ordered segments inside 170ms leaves about 57ms each, too
short to read as an order, which is worse than the simultaneous move it replaces. The resting shape
is a state laid over the base rules (`composer.css`, `.is-expanded`), never a rewrite of them.

20 is the one rung added for the phone's bottom sheet (`--radius-sheet`, §1.6). It is not 16 because the sheet is
full-bleed: two 16px corners on a 390px wide surface read as a slightly dented rectangle rather
than as a page that slid up from off-screen, and the grip that sits 8px under the edge needs the
corner to clear it. It is not 24 either: 24 is the drawer's radius, and a drawer is an overlay that
arrives over the page with its own scrim and its own 24px line on every side. The sheet shares the
page's bottom edge instead of floating inside it, so it owes a corner that says "sheet" and not a
corner that says "dialog". One rung, one shape, declared once as a token — no rule writes 20px.

An inline row action (保存, 恢复默认) is a control, so it takes 8. It used to take 12 on a 24px box:
12 is half of 24, and a box whose radius is half its height *is* the pill this section forbids — the
number was on the scale, the shape was not. A 24px box is what draws; when the pointer target has to
be bigger, the box stays 24 and a pseudo element grows the hit area (§5, §7).

## 5. Spacing grid

Base unit 4px. Every padding, margin, gap, offset and size that is a spacing decision is a
multiple of 4 (`0 4 8 12 16 20 24 32 40 48 64 80 96`). 1px hairlines, 1.5px icon strokes and
optical offsets inside icons are the only exceptions.

The composer's run panel is the one size that is not on that grid and is not a hairline: 38px, a
30px 停止 control held between two 4px bands. It is written here once instead of being argued for in
a rule, so the next person reading `.run-panel` knows the number is deliberate. 40 would leave the
control floating in 5px bands, 36 would crop it, and the height the user signed off against is 38
(§8.5). The control is measured by its band, not by the grid: its `min-height` is the 30px that
makes the panel's arithmetic come out.

The toolbar is the second band that is stated instead of gridded: 42px, the 40px image control and
the 40px send control on one line with 1px of air above and below. 40 would sit the controls flush
against both of the band's edges, and 44 is the phone's number (below 620px the band takes the same
44 its own controls do, and the panel grows to 42 so the field, the toolbar and the 44px controls
agree). The bands carry the inset — the field band is `--space-3` on all four sides, the box itself
writes `padding: 0` — which is why nothing inside the box needs a number that reserves room for
something else. The phone drops the field band to `--space-2`; the field is close enough to the
box's edge there that a 12px inset would read as a second frame.

The send button's 76px is a floor, not a width. Its content is a 24px arrow, one 4px gap and the
word, so 12px padding leaves a 50px content box against the 56px that
排队 needs — which is how the word ended up painted across the button's own padding. So the rule is `min-width`
and the label carries `2.5em` of its own — 35px against the 28px both words take — which makes the
button 89px in either state and 发送 → 排队 not a jump. The floor costs the field nothing: the
toolbar is its own band under the field (§5), so typed text stops where the field's own 4px inset
stops and the send control closes the band's right end with `margin-left: auto`. Under 620px the
label leaves the button, which is what lets the control be the same 44x44 square as the image
control beside it.

The rail's head opens with the ctrl lockup (§2.10): `logo.svg` at 32px tall, `logo-dark.svg` when
the theme is dark — an explicit `data-theme="dark"`, or, with no explicit choice, the reader's own
dark preference. Two `<img>` elements rather than `<picture>`, because the manual toggle pins
`data-theme` and a media attribute cannot read it. The connection line under it stays a 12px
`--text-micro` line.

Vertical rhythm of the sidebar rail: a navigation row is 44px tall (a 20px title line inside 8px
padding, floored at 44px so the row is a real touch target — the same floor the settings drawer's
controls take under 620px), rows stack with a 4px gap, and nothing hangs under the sixth group:
the rail has no footer. The menu's own controls — 记忆, 设置, dev and 自治 — used to sit there, and
that put two entries into 记忆 and two into 设置; 记忆 and 设置 are the navigation rows, and the two
switches moved to the settings page's 系统 block, because a control that changes what the agent may
do by itself belongs beside the things it configures rather than in the menu that opens them.
`自治` is the row under `dev` rather than a chip at the header's right end: on a phone that one 30px
line already carries the connection words, the panel control and `workers N/M`, so a chip beside
them would have to be words the line has no room for. The row is the same 44px target the page's
rows are, its words read `冻结自治` until the freeze is on and `已冻结` after it, and a 6px mark at
that row's right end turns from the faint grey to the neutral warn grey — the state is carried by
the word and the weight, not by a hue of its own (§2.2). The row appears once the server has told
the page what that state is; a page that cannot read it draws no switch rather than a dead one. The
rail fills its own height: the scroll area is the one box that grows, so the six groups end on the
rail's bottom pad (16px) instead of hanging above it on a 390×844 phone, and the groups before it
keep their 4px rhythm rather than being spread down the rail. A rail whose footer follows the last
row, with the slack pooling underneath it, leaves a hole at the bottom of the column; a rail whose
sections are all stretched to fill it reads as three floating islands. The footer carries no hairline
either — a rule in the middle of that step decorates the footer (§1.2). A release is not a rail
concern: the version and its update live in a 关于 block under the settings page's rows, where an
app's own about block belongs, instead of hanging a fifth block over the four footer rows that are
the menu's fixed shape. A navigation row is one line and nothing else: the page it names opens in
the 界面 column, so the rail never grows and never scrolls a module's own content.

At or below 919px the rail is no longer a left column. It is the phone's one bottom sheet, and that
sheet is one shape declared once: `.sheet` (`sheet.css`) pins it to the bottom edge, full width,
tall `--clamp-rail-sheet` (`min(80dvh, 680px)`), with 20px corners on the top two only, a 36×4 grip
centred 8px under the top edge, a 1px `--line-strong` top edge, the bottom padding that clears
`env(safe-area-inset-bottom)`, and a closed state of `translateY(101%)` so the shadow never leaks
into the viewport. Two entry points wear that one class: the rail `.aside` and the preview panel
`.preview-panel` (`preview.css`). Each entry point keeps only its own placement — the rail's
inset and width in the 900px block of `styles.css`, the panel's in the 919px block of `preview.css`
— so the shape itself is written in one place and a change to it lands on both at once. The
rail's break stays 900 and the panel's stays 919 because the 900 block is the one that also carries
the phone's single column and its settings view; above 900 the rail is the left column again.
The rail was a 320px left drawer before, which on a 390px phone left 70px of page
and put the thumb on the wrong edge of the screen: the list, the footer and the focus field all want
the full width, and the bottom edge is the one the thumb reaches without moving the hand. A sheet
also keeps the page readable above it, which the full-height drawer did not. The sheet is the height
it says it is whether its view is short or tall: the menu, the module page it hosts (§1.7), the
preview panel (§11) and a memory list of any length share that one `min(80dvh, 680px)` geometry, so
opening a view never moves the sheet's top edge and a short view is left with air below it rather
than a smaller sheet. `.is-max` grows a sheet to the viewport less its 44px top line by overriding
`max-height` and the corners and nothing else. Everything above 919px is untouched — the rail is
still the left column and the unlock gate is still its 720px centred box. A memory row carries its
two actions at the right edge — 标记 (an importance hint for the compactor, never a promise of
enforcement) and 删除 — as mono chips on the row's own 1px line, and the mark is a state the row
reads back (`已标记` / `标记`) instead of a hover-only affordance (§6.3).

The same breakpoint removes the header. Its job on a phone is carried by one 30px line under the
composer: connection dot and agent name on the left, `workers N/M` on the right. That line's top rule
is `var(--line-strong)`, and centred on the viewport it swells into a 132×28 hump — a cubic up and its
mirror down, filled `var(--bg)`, stroked 1px, holding the panel control's upward chevron — which
reserves its own 28px track instead of covering the composer. Events, last-activity and the secondary
badges do not appear on a phone at all: they are diagnostics, and diagnostics are what the desktop
header is for. Above 900px the hump is gone: the bar is the header again and the toggle keeps its
place, its 44×44 round ghost and its menu icon.

The composer on a phone is a filled field, not an outlined one: `border: 0` and
`color-mix(in srgb, var(--fg) 5%, var(--bg))`, deepening to 7% on `:focus-within`, with the
composer's own `border-top` removed so the field sits on the page. The same rule drops the card
with the corner: no `box-shadow` and no `backdrop-filter`, because the two properties the box's
`border-color`/`box-shadow` transition used to carry are the ones the rule just took away, and the
corner falls to the panel's 16 in that same breath (§4). That transition stays declared with nothing
left to interpolate; the unfold is not a transition at all but the box's own measured flight (§8.5),
so a flat fill is a reason not to float, never a reason to arrive in one step. §1.1 forbids a
container inside a container, and a bordered input inside a bordered composer inside the page is
exactly that; §1.4 says hierarchy does not come from borders or backgrounds. A 5% mix is one soft
step of lightness — it marks where to type without drawing a second box and without spending the
accent on a surface.

An adjustable row in the settings drawer is two bands on a wide screen and three stacked lines on a
narrow host, never five: above 900px the label and its control share one line (a two column grid,
the label sized to its own text and the control taking the rest), and one meta line carries the
bounds, the unit and the state badges, with 保存 · 恢复默认 closing it. Below 900px, and again under
620px, the label owns its own line, the control owns the next one, and the action band keeps the
row's right end. The settings table never had a wide host to spend: above 900px it lives in a
`min(560px, 100%)` drawer box, and below that the sheet is the phone's own width, so a label and its
control were dividing 213px to 526px of line between them at best. The narrow rule is what broke:
it wrote `minmax(0, 1fr) auto`, `auto` takes the widest option of a select (197–300px), the label
track then collapsed to 0px, and a `white-space: nowrap` on the label let it paint straight across
the control — measured at 390, `grid-template-columns: 0px 197.562px` with `turnModel` overlapping
by 54px and `maxWorkers` by 68. One `minmax(0, 1fr)` track below 900px, no nowrap, and the control
starts under its label. The drawer keeps the two tracks: there the label never divides its width
with a select option, because `max-content` sits beside `1fr` in a 560px box. The control still
shows the value, so the row does not print it a second time, and no piece of the row earns a band
of its own.

The notes were the one piece measured in characters instead of lines. `SETTING_NOTES_INLINE_MAX
=
60` printed a note inline only when it was short, and on the real table it never fired: the
shortest
note is 98 characters, so every row folded its notes behind a 详情 word that then held a
24px band of
its own, while `-webkit-line-clamp: 2` sat under a `display: none` and could never run.
A character
count has nothing to do with typesetting, and neither has a rendered line count: 60
characters is
three lines on a 390px row and half a line at 1280, and a two line clamp throws away
the rest of a
paragraph the user opened on purpose. Every row with a note therefore carries one 说明
mark on its
label line — a 24px box inside a 44px press target, an 18px icon as its accessible name,
and
`aria-describedby` pointing into the note it opens — and the note itself is one layer:
`position:
absolute` under the row that owns it, `max-width: min(320px, 100vw - 32px)`, opened by a
press or by
keyboard focus, shut by Escape, by a press outside it, or by a second press on the mark.
The layer
keeps the whole text and scrolls inside itself — `max-height: var(--clamp-help)` with
`overflow-y:
auto` — because a note is a paragraph the row owes the reader, not a preview of one.
`--clamp-help`
is `min(280px, 60dvh)`: 280px is about ten lines at `--text-small`, and 60dvh keeps
the layer's own
scroll port inside a short viewport instead of pushing it off the screen. A row with
nothing in its
meta line and nothing in its notes draws no band at all: the action bar collapses
instead of
reserving 44px for no word and no control.

The label column sized to its own text (`max-content`) is what the drawer still uses, and what the
first layout replaced with `1fr`: the label stretched to whatever the control did not need, and at
1280 the label's right edge sat 163.62px from its control on average and 230px on the worst row — two
columns pulled to the ends of the screen, with the eye travelling a gap that said nothing. `max-content`
answers that by measuring the text instead of the line. It is also what collapses to 0px the moment
a track sized to a select's widest option wants the room, which is why it never sits beside `auto`:
the narrow host takes one `minmax(0, 1fr)` track and stacks, and only the wide drawer pairs
`max-content` with `minmax(0, 1fr)`. Stacking at 390 costs one line per row and buys the thing the
table could not do there: the label never divides its width with anything. The settings box still
stops at 560px, and takes the drawer's own width below that.

设置 is a page of the work column like focus and worker, not a layer of its own: the column is a
44px strip of six icon tabs — 模型与推理, 记忆与召回, 并发与任务, 自动调度, 外观 and 其他 — with the
rows of the picked block beside it. The 系统 block sits under those rows and above 关于: dev and
冻结自治 are state the page reports, not a block the strip's tabs filter, so they stay reachable
whichever block is picked. The strip's expander unfolds it to 132px as an absolutely
positioned layer over the rows, so the content track keeps its width and nothing is squeezed; a
press outside folds it, and Escape folds that layer first, handing the key to the page only once
the strip is folded again. A touch screen opens the layer on the press and never on a hover. The
wide host and the phone share the strip: the phone mounts the same page inside the sheet, so the
tabs stay 44px there and no block is appended under the menu.

Below 900px the control line takes the whole first column; the 44px action band keeps the right end
of the row
(`grid-template-columns: minmax(0, 1fr) auto` on the row, the band in the second column,
and
`align-self: end` so it lines up with the control line instead of the gap above it). The band
is
capped at 240px so a long meta line truncates instead of eating the value beside it, and the
row
keeps one `--space-2` step between the value column and the band: the meta line starts at the
band's
own left edge, so two touching columns printed `6` and `1 – 12 个` as one string. Only a row
that
draws a meta line pays that step — a row with no bounds, no unit and no action still ends
its
control on the row's right edge. On a 1280 desktop the band takes the row's own width under
the
control, and a row measures about 130px. The row is allowed to be tall, it is not allowed to
be
crooked, and it is not allowed to spend a band on nothing. The height is what makes folding
worth
having — a block folds from its title (`收起` / `展开`, remembered per browser,
`ctrl-settings-folds`),
and three folded blocks (并发与任务, 自动调度, 记忆与召回) bring the whole
table down to 9 rows and 2.3 screens.

The row's action band is 44px tall and its boxes draw 24px. The band is the press target, the box
is
the ink: the 44px floor above is what a thumb needs, and this row keeps a 24px line, so `保存`, `
恢复默认`
and the 说明 mark draw a 24px box with a pseudo element that fills the band it sits in
(11px above and
10px below the box under 900px, 12px above and below it above that). A 44px drawn
box would read as
a second control band and would push the row past the height it already pays for
its two lines on a
narrow host. That is
also why the hit areas cannot simply overlap: the mark's pseudo element reaches
20px *down* under
900px and never up across the action band, and the action band keeps a `--space-1`
margin of its
own, so the two presses never share a pixel. Stacking two expanded pseudo elements on
a 0-gap edge
is what once let a tap in the middle of `恢复默认` land on the note mark.

The inline row actions anchor to the row's right edge (`justify-content: flex-end`, the meta line
absorbs the slack), so every 恢复默认 in the table starts at the same x and a 保存 appearing beside
it moves nothing. Same-language buttons are one column, not 19 (§8.1).

## 6. Icons

1. Icons come from Reicon (https://reicon.dev), Outline weight. Path data is vendored in
   `src/web/public/icons.js` so the client has no runtime icon dependency; the generator is
   documented in that file's commit.
2. The icon body is 18x18 inside a transparent 24x24 frame (`span.icon`), stroke weight 1.5,
   `currentColor` only, and never alone as decoration. A short status label may be carried by its
   icon instead of by the word itself. Where a pointer can hover, the icon stands there and the
   word returns as the hover hint. On a touch screen, where no hint can be summoned, the icon still
   stands there alone and the word becomes the icon's accessible name — a label that comes back as
   text on a phone is a defect, because the phone would then draw the icon and the word together.
   The hint lives in one block, `@media (hover: hover) and (pointer: fine)`, so a device that
   cannot summon it never renders its surface. Only a label short enough to be a name may become
   an icon: a long sentence — a message body, a thought, a proposal explanation, an input
   placeholder, the empty-state line — never does.
3. No text glyphs as icons: `☰ ✕ × ＋ ↑ ⊙ ⌄` in markup are a defect, not a shortcut.

## 7. Tokens (the enforced contract)

Declared once per theme in `src/web/public/styles.css`; every other rule consumes them. In that
file only three blocks may declare them: `:root`, the system dark block
(`:root:not([data-theme="light"])` under `prefers-color-scheme`), and the pin
`:root[data-theme="dark"]`, which repeats the system dark palette verbatim. The three non-default
colour systems (§2.6) open the same three shapes in `src/web/public/palettes.css`, one attribute
deeper: `:root[data-palette="terracotta"]`,
`:root[data-palette="terracotta"]:not([data-theme="light"])` under the same media query, and
`:root[data-palette="terracotta"][data-theme="dark"]`. Those shapes are the whole of the second
axis: a `data-palette` value the contract does not name buys no token block, and neither does
`candy`, which is what `:root` already is — a second block restating the default would be a copy
with nothing keeping it true. `palettes.css` is linked after `styles.css`, because a colour system
has to win the cascade against the default colours it replaces. The one typographic width exception
is `--text-read`, redeclared in the `:root` of the `@media (max-width: 620px)` block: reading text
steps down there and nowhere else, and no other `--text-*` token answers a media query. The layout
tokens outside this table (`--rail`, `--content-max`) are not type and may. A guard
test (`tests/unit/design-guard.test.ts`) fails the build when a rule
outside those blocks writes a raw color, an off-scale font size, an off-grid spacing value, an
off-scale radius, a gradient, a duration that is not one of §8.5's motion tokens, or a `max-height`
that is not a `--clamp-*` token or `none`, and it fails when a media query touches a `--text-*` token
other than `--text-read`, or when `--text-body` stops being 16px in any palette.

A `var(--x)` reference is a claim on one of those three blocks, and a claim nobody honours is a
defect: an undeclared custom property makes its declaration invalid at computed-value time, so the
property silently drops to `initial` instead of failing loudly (`--accent` was once consumed by the
composer's send button but never declared, which painted the button transparent and left dark text
on a dark canvas). Every `var()` in `styles.css` and in `palettes.css` must therefore resolve in
all three palettes of its own sheet — light, system dark, and pinned dark — and the guard test
fails on a name that is missing from any one of them. The only exemption is a name the client sets
from JavaScript, and that exemption is a literal name carrying a written reason in the guard's
`RUNTIME_TOKENS` list; a wildcard, a prefix
match or an unnamed allowance is not an exemption. Renaming a variable is a two-sided change: the
reference and the declaration move in the same commit, or the guard is red.

| Token | Value |
| --- | --- |
| `--space-1` … `--space-8` | `4 8 12 16 24 32 48 64` px |
| `--radius-xs` / `--radius-sm` / `--radius-md` / `--radius-lg` / `--radius-xl` | `8 12 16 24 40` px |
| `--text-title/body/small/micro` | `18 16 14 12` px |
| `--text-read` | `16px`, `15px` under `max-width: 620px` |
| `--weight-regular/medium/semibold/bold` | `400 500 600 700` |
| `--motion-fast` / `--motion-base` | `120ms` / `170ms` |
| `--motion-slow` | `240ms` |
| `--composer-morph-desk-box/travel/name` | `70` / `128` / `122` ms, the three segments of the desktop unfold (§8.5) |
| `--composer-morph-phone-box/travel` | `56` / `102` ms, the two the phone has |
| `--composer-morph-none` | `0ms`, the delay a segment starts on when it runs first |
| `--motion-pulse` | `1.5s` |
| `--motion-spin` | `900ms` | the run panel's ring, one turn per second of a turn |
| `--ease-out` | `cubic-bezier(0.2, 0.7, 0.3, 1)` |
| `--ease-soft` | `cubic-bezier(0.33, 1, 0.68, 1)`, the curve every segment of the composer's shape wears: the box's height, the controls' travel, the send control's width and padding, and the field's own height (§8.5) |
| `--font-sans` | `Geist, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` |
| `--font-mono` | `"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace` |
| `--chart-bar` / `--chart-bar-strong` | the two levels of the one hue a single-series chart wears: every ordinary bar, and the bar that matters |
| `--series-1` … `--series-6` | the categorical hues a chart spends only when two series share one frame (§2.2) |

**No colour value is written in this file, on purpose.** Every colour token falls into one of five
families — the surface family (the page ground, the rail ground, the card and overlay ground), the
ink family (five rungs text may wear, plus the disabled rung), the stroke family (the hairline, its
stronger step, the two control outlines), the accent family (`--accent`, `--accent-soft`,
`--on-accent`) and the data family (two sequence levels, six classes, three furniture tokens) — and
every value those families hold is in `src/web/public/styles.css` (the three blocks above) and, for
the three non-default colour systems, in `src/web/public/palettes.css`. A hex copied into a
document is a second source that goes stale the day a palette moves — and a palette is exactly the
file a reader can change by picking another colour system, so the copy would be wrong by design,
not by accident. What this file owns is the structure: which family exists, what job it has (§2.7),
what it is called (§2.8) and the numbers it has to clear (§2.9). The values are read out of the two
stylesheets by `tests/unit/chart-palette.test.ts` and `tests/unit/rail-surface.test.ts`, which is
the only place a value needs to be checked. The names in the table above are the ones the
stylesheets carry today; §2.8 is where they are headed.

The one colour source outside this contract is the supplied brand artwork (§2.10): its colours are
baked into the SVG and PNG files the designer owns, because a logo is an asset and not a palette,
and no token could hold it.

`--fail` is the strongest ink of its theme, not a second hue. §2.2 carries state on weight, so a
failure reads as the darkest mark in the light palette and the brightest in the dark one, while the
accent stays the only colour on the page. `tests/unit/design-guard.test.ts` fails if `--fail` drifts
back onto the accent value or picks up a hue of its own.

`--text-micro` (12px) is for counters, ids and log text only. It is never used for a label or a
sentence. One exception, stated so the pair of rules stops contradicting each other: a 24px inline
control (收起, 恢复默认) may carry its word at micro. The row reserves a 24px line for those
actions (§5), and 14px body text does not fit a 24px box with room to breathe; the box is the
affordance and the word is its name, not a label for data elsewhere on the row. The other is the
composer's run panel and its queue bar: those are machine status lines — a stage name, a duration, a
rate, a queued line — read as one status line rather than as prose, on one 38px row above the
input, and 12px is what keeps them from competing with the message being typed under them. They are
set in `--font-sans` at `--fg-muted`, not in mono at the faintest grey: these words are the interface
telling you what it is doing, and mono at `--fg-faint` reads as a terminal log that leaked into the
composer.

`--text-read` is the size of what the user reads: `.row-body`, which carries the user's own
message, the markdown prose, the lists, the quotes and the tables inside it. It is 16px on a wide
screen, so nothing changes there, and 15px below 620px, which is the only place it is redeclared.
It is not a control size: a text input stays on `--text-body` (16px), because the 16px floor is
what stops iOS Safari from zooming the page on focus (`tests/unit/mobile-input-zoom.test.ts`).
A table inside `.row-body` stacks below 620px — each row a bordered block, each cell led by a
`--text-small` line carrying its column's `data-label` header — and every cell and its inline code
wrap (`overflow-wrap: anywhere`), so a long token can neither widen the table past the phone nor
squeeze a column to one character.

Motion and clamp are not theme decisions, so they are declared once in `:root` and never repeated
in the two dark blocks.

`--clamp-*` is the one ceiling each capped or scrolling box may reach. A `max-height` that is
neither one of these tokens nor `none` fails the guard:

| Token | Value | Box |
| --- | --- | --- |
| `--clamp-media` | `240px` | an image in a reply's prose |
| `--clamp-media-msg` | `420px` | the thumbnail of a message image (§11) |
| `--clamp-tool` | `340px` | tool output |
| `--clamp-thought` | `260px` | the thinking body |
| `--clamp-help` | `min(280px, 60dvh)` | the setting row's note layer (§8) |
| `--clamp-composer` | `2 × 1.65 × 16px + 12px` | the composer field: two lines and their padding (§8.5) |
| `--clamp-drawer` | `min(80vh, 760px)` | the unlock gate's box |
| `--clamp-drawer-mobile` | `80dvh` | the unlock gate on a phone |
| `--clamp-rail-sheet` | `min(80dvh, 680px)` | every bottom sheet on a phone (§1.6) |
| `--clamp-proposal-pre` | `240px` | the raw diff in a proposal |
| `--clamp-diff` | `min(46vh, 520px)` | the parsed diff |
| `--clamp-settings` | `min(86vh, 900px)` | the settings drawer |
| `--clamp-log` | `min(52vh, 460px)` | the job detail's log once the detail scrolls with the sheet |
| `--clamp-lines-2` / `--clamp-lines-3` | `3.2em` / `4.8em` | two and three lines at line-height 1.6 |

The mobile cap is `dvh`, not `vh`, because `vh` is the tall viewport: on a phone whose URL bar is
showing, an 86vh drawer is taller than the visible area and its last row sits under the browser
chrome. `dvh` follows the viewport that actually draws, so the drawer and the rail sheet both stop
where the screen stops. The rail sheet caps at 680px as well so that a tablet-sized viewport does not
hand a 900px-tall sheet to a 700px-tall window.

A single-series chart carries one hue at two levels, and never the ink the page's own text
wears (§2.2). `--chart-bar` is every ordinary bar; `--chart-bar-strong` is the same hue one weight
stronger, and marks the one bar a reader is meant to look at first — today on the daily chart, and
nothing else, because the kind split and the latency percentiles are one series with no member more
important than the rest. Both are real chart colours with at least 3:1 against the card they are
drawn on, at least 25 CIE76 ΔE apart from each other, and at least 25 ΔE away from `--fg`, so a bar
can never be mistaken for a line of text. `--chart-accent` is the accent itself, spent only on a
reference line; `--chart-grid` and `--chart-axis` are the hairline and the muted label of an axis.
They are declared in all three palettes, so a single-series chart follows the theme without a second
table.

The categorical family is the exception §2.2 carves out, and the split between the two families is
the contract: one hue at two levels for one series, six hues for two or more in the same frame.
`--series-1` … `--series-6` are six plain hues, read in the order a chart assigns them; the same
index is the same hue family in both themes with the lightness its own background demands, and no
index is one of the two bar levels. `charts.js` names exactly these six (`CHART_SERIES`) and reads
them through `getComputedStyle`, like every other colour in the client, so a theme switch or a
colour-system switch is a re-read and nothing else — the observer watches `data-palette` beside
`data-theme`, because the canvas reads its colours once per draw and would otherwise keep painting
the old system's bars.

The em pair is the only derived one — `lines × 1.6` against the consuming element's own size, which
is why it is em and not px. The others carry the value they already had; they are written down once
so that a new ceiling has to be argued for instead of typed into a rule.

### 7.1 The breakpoint registry

Every `@media` query in **every** stylesheet under `src/web/public` must appear in this table, and a
query that is not registered fails `tests/unit/styles-single-definition.test.ts`. Adding a
breakpoint is a two-sided change: register it here with its reason, then use it. A row marked `yes`
must also stay present in a stylesheet, so a load-bearing breakpoint cannot disappear silently. How
many times a registered query is used is free — only the set is pinned.

A width query is half of one *axis*, and the axis is what a row's reason names: the axis's `max-width`
side is the narrow half and its `min-width` side is the same split one pixel up, never a second
opinion about where the layout breaks. `tests/unit/styles-single-definition.test.ts` checks that
pairing, so a third phone number cannot arrive unnoticed. The axis table lives beside that test.

Two width axes sit close together on purpose, and both are load-bearing:

- **`rail` (900 / 901)** is the collapse of the left column: at or below 900 the rail is no longer a
  column in the grid, the stage takes the whole width, the settings page trades its 44px tab strip
  for a bottom bar, and the composer drops to its narrow shape. `side-menu.js` (`NARROW_BREAKPOINT_PX`),
  `settings.js` and `composer-shape.js` (`COMPOSER_DESKTOP_QUERY`) read the same number.
- **`phone` (919 / 920)** is the phone's *geometry*: at or below 919 the work column leaves the page,
  the preview panel takes the `.sheet` shape (`sheet.css`), and nothing is left to drag
  (`splitter.js` `PHONE_QUERY`, `work.js`, `widths.js`).

They are two axes, not two spellings of one: a 912px viewport is wide enough for the rail column and
too narrow for a third column beside it, which is exactly what 901–919 paints. What was wrong before
this registry covered them was not the numbers but the prose: §1.7 said the rail *is* the phone's one
sheet below 920px, while the rail only stops being a column below 900. Both numbers now have a row,
and the sentence says which one does what.

`palettes.css` (§2.6) reuses the registered `prefers-color-scheme` query for each colour system's
system dark block, and registers no query of its own.

| query | required | why |
| --- | --- | --- |
| `@media (hover: hover)` | yes | the secondary actions that fade in only for a real pointer |
| `@media (hover: hover) and (pointer: fine)` | yes | the hint block that only a mouse can use |
| `@media (hover: none)` | yes | a finger keeps no hover tint: the settings tab strip's `:hover` stays where the current row already is |
| `@media (max-width: 620px)` | yes | the `reading` axis: reading text steps down here and nowhere else (§3) |
| `@media (min-width: 621px)` | yes | the wide half of the `reading` split, which the composer's send control rests on |
| `@media (max-width: 900px)` | yes | the `rail` axis: the rail leaves the grid, the pages become rail views, the settings tabs become a bottom bar, the composer turns narrow (§1.7) |
| `@media (min-width: 901px)` | yes | the desktop half of the same `rail` split |
| `@media (max-width: 919px)` | yes | the `phone` axis: no work column, and the preview panel takes the bottom-sheet shape (§1.6, §11) |
| `@media (min-width: 920px)` | yes | the wide half of the same `phone` split: the preview panel is the stage's second column again |
| `@media (max-width: 1719px)` | yes | the `columns` axis: below 1720 a preview and the work column never paint together (§1.7), and `splitter.js` keeps its mirror as `(min-width: 1720px)` because the wide side needs no rule |
| `@media (prefers-color-scheme: dark)` | yes | the system dark palette (§2.5) |
| `@media (prefers-reduced-motion: reduce)` | yes | motion is dropped for a reader who asked for less of it (§8.5) |

## 8. Interaction

1. Controls appear by intent, not by default — and intent is read from meaning before it is read
   from the pointer. A row action that only makes sense in one state belongs to that state: 恢复默认
   is on screen exactly when the row's value differs from its default, because on a row that already
   holds the default the action has nothing to do. That is a fact about the value, not a taste about
   the pixels, so no media query decides it and a touch screen (`hover: none`) shows the same table a
   desktop shows. The rule this replaces hid the reset inside `@media (hover: hover)`: on a phone the
   block never matched, all 38 rows carried a reset, and the drawer read as noise. Hover is now only
   ever the complement of that rule — it reveals the reset that survives on a row edited back to its
   default before saving (`.is-idle`), the one case where the value cannot speak.

   The rest of this rule still stands: secondary actions may be hover-revealed, they must stay
   keyboard reachable (`:focus-visible` reveals them), they must never shift layout when they appear
   (reserve the space or overlay it), and a button with the same meaning sits at the same x on every
   row — a table where 恢复默认 starts at 19 different x positions has no right edge to read down.

2. Focus is visible everywhere: a 2px accent ring with a 2px offset. No `outline: none` without a
   replacement.
3. A rail row acts on intent, never on hover. The pointer crossing a row does not open anything: a
   1839px panel that appeared because the cursor slid over the rail pushed 记忆, 设置 and dev out of
   the viewport with no click behind it (§5), and a click that did open a panel was closed again
   400ms after the pointer moved away. So the page follows the row it belongs to:
   - a row opens the page it names in the 界面 column (§1.7), and stays the row of that page while
     the column is open: it carries `aria-current="page"`, and clicking it again leaves the page
     where it is,
   - the column's 返回 leaves a detail first and closes the page second, ✕ closes the page, and
     Escape walks the same ladder,
   - the rail has no disclosure left: no row carries a chevron, a panel, `aria-expanded` or
     `aria-controls`, so a click outside the rail has nothing to close,
   - a phone opens the same page as a view inside its one sheet (§1.6), and that sheet's own ✕
     is the only close there: it drops the page with the rail, so the next open is the menu.
   Nothing schedules a close: an open page stays open until one of those acts. Every row is a real
   `button`, and the only hover left in the rail is the pointer's own fade (§8.1).
4. The appearance switch is two rows in the settings drawer, in the `外观` block: the `theme`
   setting is an enum select of `auto` / `light` / `dark`, and the `palette` setting is an enum
   select of `candy` / `terracotta` / `forest` / `dusk` (§2.6). Two axes, two rows: depth and hue
   are chosen independently instead of walking a list of mode-and-hue combinations. Both have the
   same 保存 and 恢复默认 actions as every other row, so they are changed the way every other setting
   is changed and the server owns them. Saving repaints in place — no reload, no second control. The
   sidebar carries no theme row: a cycle there could only write the local cache, and the next
   settings load would silently revert it.
5. Motion has four registers, and they are not interchangeable. `--motion-fast` (120ms) is a control
   changing its own state — a hover or focus fade, a chevron turning; nothing changes size.
   `--motion-base` (170ms) is a structural move — a drawer sliding, the rail's track collapsing, a
   disclosure growing its row track. `--motion-slow` (240ms) is a block arriving in the transcript —
   the paragraph a reply starts writing, the list it grows into, the card a fence becomes. A block is
   a large thing landing on a page that was still, so it takes its full 240ms and it wears
   `--ease-out`, the curve that decelerates into its resting place; `--motion-fast` and
   `--motion-base` keep the plain `ease` they had. A panel that arrives in 120ms reads as a
   glitch and a hover fade that takes 170ms reads as lag, so choosing the wrong register is a
   defect, not a taste.
   The fourth register is the composer's morph, `--composer-morph-*`, and it is the only one that is
   a sequence rather than a single curve: 320ms above 900px in three ordered segments, 158ms below in
   the two the phone has. It exists because the unfold is three different things that have to happen
   in an order — the box making room, the controls travelling into that room, the send control naming
   itself — and running them together hides all three: a control that widens while it travels reads
   as one shape smearing into another, and a control that flies into a box that has not grown yet
   leaves the frame mid-flight. So each segment has its own token, the delays are those durations
   summed rather than written out, and the widths run the same score backwards. Every segment of
   that score wears `--ease-soft`, not the native `ease`: `ease` spends a slow start built for a
   longer paragraph, so across 70ms or 128ms its first 20ms barely move and the box reads as
   hesitating before it starts, while `cubic-bezier(0.33, 1, 0.68, 1)` leaves at once and eases
   into its resting place — answer immediately, come to rest gently, at that length. 320 is not
   `--motion-base` stretched: three ordered segments inside 170ms leaves about 57ms each, which is
   past the point where an order is visible at all, so the register is a fourth number instead of a
   reuse. It governs one move, so a second surface reaching for `--composer-morph-*` is a defect.
   The two older numbers are the ones the client already used: 120 is the small-change constant
   behind the three hover-revealed control fades (§8.1), and 170 is what the drawer and the rail
   move at. The 140ms and 160ms that sat between them had no basis of their own and were folded
   into the nearer register — the two chevrons and the toast onto fast, the thinking disclosure onto
   base. Every duration outside the `prefers-reduced-motion` block is one of these
   tokens; that block is the off switch, so it is the only place that may write `0s` or `1ms` inside
   a rule, and a bare `120ms` anywhere else inside a rule fails
   `tests/unit/design-guard.test.ts`. A token block may declare `0ms` — `--composer-morph-none` is the
   one that does — because a segment that starts immediately still has to be named where it starts.

   An arrival plays once, on the frame its block is inserted, and never again — a fade that restarts
   on every repaint of the same block is a flicker, not an arrival. So the animation is gated on the
   `data-fresh` attribute the client writes at the moment it appends a new block: a block without
   that attribute matches no rule and therefore cannot replay, and the attribute comes off on the
   block's own `animationend`. A block that is only rewriting its own text — the tail a stream is
   still growing — is not an arrival and carries no mark, or the last paragraph of a reply would
   restart its fade on every chunk. The card register is the one deviation in the parameters: a card
   fades and scales slightly (0.975) at `--motion-slow` while an embedded page (§10) only fades and
   lifts, because a scale puts the frame on a compositing layer its document would repaint behind.
6. `--motion-pulse` (1.5s) is the ambient period: the running job dot, the doing focus dot and a
   loading skeleton breathe at it. It is a period, not a third one-shot register — nothing is
   revealed at that speed.
   The one thing that does not breathe is the run panel's ring. A ring that pulses says "something is
   happening in here" and stops there; a ring that turns says "this is still in flight" for as long
   as the turn lasts, which is what the panel actually knows. So the mark is a spinner, 12px square,
   a 1.5px `--line` ring with one `--fg-muted` arc, turning once every `--motion-spin` (900ms) on a
   linear curve — linear because a rotation that accelerates has a beat in it, and an ambient mark
   with a beat reads as progress toward a known end. It carries no per-phase icon: the words beside
   it are the stage, and a mark that changed with the stage would say the same thing twice.
   The words are that stage, from the server's own `phase` (`waiting`, `thinking`, `writing`, `tool`,
   `compacting`, `retrying`), and they change at `--motion-fast` rather than flashing from one stage
   to the next. Beside them, one `·` and the duration the turn has run (`12s`, `1:05`, `1:01:05`,
   tabular so a rising number does not shake the row), then the token rate when the turn has a
   generating window to measure.
   That line does not live in the transcript. It is the composer's first row, inside the box and
   above the input, sharing the box's own border, radius and shadow, separated from the input by one
   1px hairline, with 停止 as a plain text control at its right end. The row is 38px — a 30px control
   in two 4px bands — and that is the one size in §5 that is not a multiple of 4; rounding it to 40
   would leave the control floating in 5px bands, and the height the user signed off on is 38.
   The price is a shift, and it is paid on purpose. While the panel is hidden the box holds the
   input row alone; the moment a turn starts it shifts the input by one row — 38px down, and 38px
   back when the turn settles, which the CDP measurement reads against the box's own offsetHeight.
   An earlier design put this line in an overlay above the box for exactly that reason, so that the
   input never moved; the fused box gives that up, because a status line that floats over the
   transcript and an input typed at one fixed y read as two unrelated objects, and the jitter the
   overlay was built to avoid was per-wrapped-line — this is once per turn.
   The queue rides under the input, inside the same box, and it is a list, not a slot. Every
   message sent while the turn is running is appended, so a second one never replaces the first;
   the bar names what is waiting (`排队 N 条`) and draws one line per message, each with its own
   remove control, and 取消排队 puts the whole list back in the input in order, under whatever draft
   is already there. A line leaves the list when it is sent, in the order it was typed, at the end
   of each turn: the server owns the turn and refuses a second one while it runs, so the next line
   goes out on the next settle and never overtakes the one before it. A send that is still in
   flight holds back only its own line; the moment it clears, the queue is tried again, so a list
   cannot stall behind a turn that has already ended. It is memory, not storage — a reload drops
   the queue, and the box is the whole of it.
   The field is one line at both widths until it holds more. The textarea starts at one row, grows
   with its content to two, and then scrolls: `--clamp-composer` is those two lines plus the field's
   own padding, written once in `:root` and read by the same rule at every width, so the phone never
   opens on a taller field than the desktop and neither end caps at a different number. That height
   is a structural move (§8.5), so it interpolates at `--motion-base` and settles on
   `--ease-soft`, the curve the box's own morph wears, so the field and the box it sits in keep one
   feel while they run on different registers; the reduced-motion block turns that transition off
   with the rest of them. The box the field sits in
   folds on the morph register instead, and the only thing the width changes there is how long each
   segment runs: three of them above 900px, two on the phone, the same order at both.
   The band above the composer now belongs to the jump pill alone: the panel is inside the box, so
   no rule has to hide it while `回到最新` is up, and that `:has` rule is gone with the overlay.
   A reply in progress carries no clock. Its row is a stage, not a moment: the timestamp belongs to
   the message, so it is drawn once `assistant_message` has landed and the row is settled, and both
   the running panel and the partial bubble draw none. The stream's last frame empties the turn
   before the logged row exists, and the row only arrives with the next poll; the bubble therefore
   holds the answer it had until `appendEvents` replaces it in the same step, and a poll that brings
   no message — a turn that ended in an error or an abort — lets it go, so the answer never leaves
   the screen between the two. The hold belongs to the turn that wrote it: the next turn lets go the
   moment it starts, and a reply that is still streaming keeps its bubble when an earlier step's
   message lands, because that bubble is showing the next step, not the message. The hold is
   `src/web/public/partial-hold.js`; it adds no clock and no timer of its own, because a reply that
   has not landed is still in progress. In a turn that reasons and then calls a tool, a step whose
   message carries no text draws no row while the live thinking block holds its reasoning — a bare
   clock under a tool card is not a row. The thinking block stays where the turn began: step texts
   and tool cards land under it and the answer arrives last, so nothing is ever moved to sit above
   the answer. When reasoning resumes after a fold the block opens again, unless the reader folded
   it; only text the turn is writing now folds it — an answer held over from an earlier step does
   not. A clock that appears under a reply that is
   still growing, and is then replaced by the logged message's own time one line lower, is two
   values for one event. Every row is one track: the body takes the row's whole width, and the clock
   is the message's own last line — under the body, on the body's left edge, one `--space-1` below
   it. A clock column is width charged to every message for a value only some rows carry, and it is
   charged to the text the page exists for; a clock read after the message is also the order it
   happened in. A row that draws no clock is the same single track, not an empty clock column plus a
   body.
7. Loading is a line, not a sentence. A loading state is built from `.skeleton-line` bars: 8px tall,
   `--line-strong`, breathing at `--motion-pulse`. Four rules:
   - The bar stands in the box the real content will occupy, so the swap shifts nothing. A bar that
     replaces a line of text sits inside that line's box and is shorter than its strut, so the
     strut still sets the height; a bar inside a box whose height comes from layout (the job
     job detail's log is `flex: 1`) must not contribute to that height.
   - Under `prefers-reduced-motion: reduce` the bar stops breathing and stands still. A static bar is
     still a loading state; a moving one is not allowed.
   - The sentence a skeleton replaces stays in the DOM for assistive tech in `.skeleton-label`,
     clipped out of view. A bare grey bar tells a screen reader nothing.
   - The first paint has no content to stand in for. That is the one moment every visit waits on, so
     the boot skeleton stands in for the timeline while `is-booting` is on it: a column of rows laid
     out on the timeline row's own track (the body's bars, then the short bar that stands in for the
     clock under them, `--space-2` above and below, `--space-1` between the two), its bars the same
     `.skeleton-line`s, its row count taken from the
     timeline's measured height and capped rather than fixed. It is a sibling of the timeline that
     the stage places over the row the timeline occupies at that breakpoint — row 2 above 900px,
     row 1 below it, where the composer takes row 2 — outside the scroll container, not merely
     out of the flow inside it. A placeholder pinned to a hardcoded row number paints over the
     composer the moment the stage re-orders. That is what makes it safe: it is never part of
     `scrollHeight`, so the pin that runs before the reveal measures the real rows and nothing
     else, and it does not travel with the timeline, so the pin cannot carry it out of view.
     `revealTimeline()` removes it in the same task that clears `is-booting`, so no frame is painted
     with the placeholder and the content at once and `scrollTop` does not move.
   A skeleton never shifts layout: the placeholder is gone before the content it stood in for is
   visible, and it contributes no height to the box it covers. This is §8.1's `must never shift
   layout` carrying over from a hover-revealed control to a list that fills in behind a load.
   There is no spinner standing in for a line: a rotating box is not a line, so a region that is
   waiting draws bars. The one ring on the page is the run panel's (§8.5), which marks a turn in
   flight above the input and never stands in for content that has a shape.
   A counter is a value, not a region: it takes `—`, never a skeleton. A skeleton says the shape of
   a region is known and its content is not, and a counter has no shape to stand in for. An 8px bar
   under a two-digit number would break this item's own `never shifts layout` promise and read as a
   fault instead of as waiting.
8. Time on screen is a display value, not a network value. A running duration ticks locally every
   second from the timestamp the server already sent, while the reconcile poll keeps its own floor;
   the poll's interval is a cost decision and must never be mistaken for the display's precision.
   The running line may also carry the turn's output rate, right after that duration. A phase
   change and a live reading reach the client the moment they happen, as `turn.state` frames — a
   running turn never waits for a poll to update its line, and no frame travels per delta, only per
   change. The client draws the rate only when the server sent both a token count and the window
   those tokens were generated in; with no window, or one of zero, the segment is not drawn at all:
   no `0` and no `—`. While a step is generating, the rate is a running estimate: the characters received so far, converted at
   the chars-per-token ratio the last finished step measured, over that same window. An estimate is
   never drawn bare — it wears `≈`, and it may appear before any step has finished, because that is
   exactly when the model is writing. The moment the step finishes the measured value replaces it
   and the mark comes off: tokens counted, over the window they were generated in. The estimate's
   numerator and denominator grow together, so the number rises with the writing instead of decaying
   as the window lengthens — one that sags while the model is still emitting is a guess, and this
   one says so. A reading belongs to the step that writes it, so it is drawn only while the line
   says thinking or writing: the moment the model stops writing — waiting on the next step, a tool
   call, a compaction, a retry — the segment leaves the line instead of standing still beside a
   duration that keeps ticking. A number that holds while nothing is counted reads as a frozen
   gauge, and a tool call has no output rate to report. It comes back when the next step writes,
   and nothing follows it on the line, so its leaving costs no layout. It takes the duration's own
   grey and `tabular-nums`, so a rising count does not shake the line it stands on.
9. An error is drawn on exactly one channel, and the channel is decided by how long the reader must
   keep it, not by which file raised it. Three channels, and they are not interchangeable:
   - the toast is the momentary one: the result of one act the reader just took and does not have to
     remember — 上传失败, 已回退, 应用失败, `这一轮出错：…` (`polling.js:161`). It states an
     outcome and leaves. It never stands in for state: the row, the field and the counter keep
     whatever the server still holds, and a toast is never the only place a value is written.
   - a panel's own error line is the standing one: a failure bound to one region that lasts until
     that region renders a good result — `#settings-error`, `#auth-error`, `拉不到时间线：…`
     (`app.js:1351`), a preview saying 取不到文件：<status> (§11). It lives in the panel's own
     flow as a `.panel-note.is-fail` line, is hidden in the frame the region succeeds, and a toast
     is never the channel that says it.
   - `#conn-dot`, together with `.is-conn-fail` on the body, is the ambient one: one global fact the
     reader did not cause and cannot fix from the page — whether the client still reaches the
     server. It never carries the result of an act.
   One failure, one channel. A write that fails inside a panel is either that panel's line or a
   toast, never both; a poll failure that has already set `#conn-dot` is not repeated as a toast; an
   error already named in a panel's line is not also announced. Two renderings of one failure read
   as two failures, and the one the reader dismisses is not the one that is still standing.
   Every standing error container carries `role="alert"`, so it is announced when the region paints
   it instead of waiting behind the reads around it. Today only `#settings-error` (`index.html:343`)
   and `#auth-error` (`index.html:656`) do, and every other `.panel-note.is-fail` that stays until
   its region succeeds — the proposal timeline's line and the preview's 取不到文件 line included —
   is a defect until it carries the role. The toast host keeps its polite `role="status"`
   (`index.html:538`): the same failure is already announced assertively by the channel that owns
   it, and an assertive toast would be its second announcement.
10. The toast is a queue, not a slot, and every parameter of that queue is written here so the
    client has one behaviour to implement. The host is one live region (`#toast`, `role="status"`,
    `aria-live="polite"`, `index.html:538`) holding one `.toast-entry` element per message; an entry
    is appended, never written over the host's `textContent`, which is what `api.js:156-166` does
    today and why the poll's 这一轮出错 can be erased unseen behind an upload failure.
    - Three entries are visible at once, the queue holds five more, and eight is the whole of it.
      Three is the smallest count that lets a failure, a success and the next act's failure be told
      apart without stacking a wall over the transcript the reader is reading; with three slots
      turning over together, eight entries bound the worst wait to two dwell windows (7.2s), which
      is the longest a message can sit unseen and still describe what the reader just did.
    - The queue floats above the composer, never in its flow. Its host is `.composer-box`'s last
      child (`index.html:538`) but it is taken out of flow: `position: absolute`, `left: 0`,
      `right: 0`, `bottom: 100%` (`composer.css:1`), measured against a box that is already the
      layer's containing block (`position: relative`, `styles.css:2228`), so the layer's bottom
      edge stands on the composer box's top edge and a message rises off it instead of opening a
      gap in the column. Height is the whole reason. An in-flow host is a row the composer gains
      while entries are visible and gives back when they leave, so every toast moves the transcript
      under the reader's eyes — up to three rows, twice per message, without the reader having
      touched anything. The timeline keeps every row and every pixel of height it had: a box that
      takes no space cannot change another box's measure, which is the one property this rule is
      named for. A `position: static` toast host is therefore a defect, not a variant.
    - It floats; it does not cover. The layer takes the composer box's own width from its two
      insets rather than a width of its own, so there is no gutter to spend twice and no breakpoint
      to re-anchor it, and it is at most three rows — one row per visible entry, each entry one
      line at the copy the client sends today (`--text-micro`, nowrap with an ellipsis and the full
      text in the entry's `title`), so the layer never grows to meet the copy. Entries are chips on
      `var(--panel)` with the jump pill's shadow and `--radius-sm` (`composer.css:26`), not a bare
      block of text, so what they stand over stays legible around them and behind them. The layer
      never becomes a click shield: the host is `pointer-events: none` and only an entry takes the
      click, which is the click that dismisses it — the strip between entries passes every click
      through to the rows underneath. Stacking says the same thing: the host sits at `z-index: 21`,
      above the jump pill's dock (20) and below the unlock gate (80), so a message is never
      hidden behind a control and a message never covers a dialog. The one overlap this accepts is
      the jump pill itself, which anchors to the same strip: while an entry is up it is drawn over
      the pill, because a message nobody can read is the worse of the two failures, and the pill is
      a scroll affordance the reader can press again the moment the entry leaves.
    - This decision is re-opened by a number, not by a mood. Three things are measured: the visible
      count (three), the rows an entry takes, and the length of the text a caller passes. An entry
      that wraps onto a second line, a fourth visible slot, or copy that runs past the ellipsis in
      what the client actually sends today — each one turns three rows into a wall over the
      transcript, and each one is the signal to re-open this bullet rather than to nudge a token.
      The rewrite happens in the commit that changes the number, and the numbers above (three
      visible, five waiting, eight in all, 3600ms) are the ones that have to be argued with first.
      Until one of them changes, a toast row that takes space in the composer's flow is a defect.
    - A ninth arrival drops the oldest waiting entry. An entry already on screen is never dropped to
      make room: that is a message the reader has begun reading. With three slots and an
      eight-entry cap there is always a waiting entry when the cap is reached, so the rule never
      has to invent one.
    - Arrival order is display order: an entry never overtakes one that arrived before it. There is
      no error-over-success priority. Reordering makes the screen claim an order the acts did not
      have, and the cap already bounds an error's wait, so the only thing a priority would buy is a
      lie about sequence.
    - Identical text is one entry. A message whose text equals an entry that is still visible adds
      no slot, and the visible entry keeps its own expiry instead of restarting it, so a failure
      that repeats every poll cannot pin a toast to the screen forever. The comparison is the exact
      text after `String(message)` — no pattern, no case folding, no prefix match.
    - An entry dwells 3600ms from the frame it takes a slot, so a queued entry's clock starts when
      it becomes visible, not when it arrived. That number is a named constant in `api.js`
      (`TOAST_DWELL_MS`, 3600), not a token: §7's `--motion-*` names are the three one-shot CSS
      registers (120/170/240ms) plus `--motion-pulse` (1.5s) and `--motion-spin` (900ms), and the
      guard test only measures durations written in `styles.css`. Stretching one register to 3.6s,
      or minting a sixth motion token for a JavaScript timer, would make §8.5's table stop meaning
      what it says; a JS dwell time has no rendering job and belongs to the queue that schedules it.
    - The entry's own fade in and out is `--motion-fast` (§8.5), and under `prefers-reduced-motion`
      it is the same instant swap the rest of the page uses.
    - A click on an entry removes it and frees its slot immediately; it does not shorten the dwell
      of any other entry. The queue is memory, not storage: a reload drops it.

## 9. Acceptance

1. Real rendering, not computed values. Before claiming a UI change works, run
   `node scripts/experience.mjs --url <running instance> --out <dir> --widths 390,768,1280,1440`
   and look at the screenshots. Check: alignment, wrapping, whitespace rhythm, overlapping, text
   that is cut, icons that are misaligned with their text baseline.
2. The same command's report (`report.json`) must show zero horizontal overflow and no console
   errors.
3. Run `npm run typecheck`, `npm test`, `npm run test:contract`, `npm run test:e2e`.
4. A screenshot in the pull/commit description is the evidence. "It should look right" is not.

## 10. Embedded HTML

A message may carry a fenced `html` block, and that block is the one place the client runs a document
the reader wrote. It is an embedded page, not a card: the fence keeps its own label and the 12px inset
a code fence gives its text (`--space-3`, on the embed box, never on the page), and the page itself
gets no client chrome — no border around the frame, no heading, no second surface. The reader's
markup therefore starts at the first container level inside `.row-body`, so a page that draws its
own boxes does not nest a box in a box (§1.1) — the client has not drawn the outer one. The frame
opens one 64px row tall (`--space-8`), invisible until the document reports a height of its own, and
settles into that height at `--motion-base` while it fades in at `--motion-fast` (§8.5). A full
card is several hundred pixels taller than the opening row and its report lands a few frames after
the frame is created, so writing the number in one assignment dropped the transcript below it by
that distance between two frames. The settling row covers that distance at the structural register
instead, and the frame is never shown holding a document that is still arriving.

The source is the message text and nothing else. There is no route that serves embedded HTML, no
column that stores it, and no second fetch: `markdown.js` recognises a *closed* fence and emits a
host carrying the escaped source, `html.js` turns that host into `iframe.srcdoc`. A `preview` card
(§11) is the one path that does fetch, and it fetches a file from `~/.ctrl/preview/` — never the
message itself. Both steps cache by
source string (200 entries) because a message is re-rendered on every reveal frame (`renderProse`);
parsing in `app.js`'s timeline instead would re-parse and re-create a frame per animation frame, and
an unclosed fence would run half a document that the reader is still typing. An unclosed fence stays
a code block for the same reason. A closed fence inside a row that is still revealing is re-created
as the remaining text arrives — the frame is replaced, not accumulated — and the settled row is the
one that stays.

The sandbox is fixed and the payload cannot reach it:

1. `sandbox="allow-scripts"` exactly. `allow-same-origin` is never emitted, because a frame carrying
   both `allow-scripts` and `allow-same-origin` can reach its own sandbox attribute and remove it —
   the two together are documented as equivalent to no sandbox at all, and the first thing a hostile
   message would do is drop its own fence. `allow-top-navigation`, `allow-popups`, `allow-modals`,
   `allow-forms` and `allow-downloads` stay off for the same reason at a smaller scale: the frame may
   draw and compute, never steer the page around it, raise a dialog over it, or hand the reader a
   file. A message that gets in through the frame is a message that can fake the console.
2. The frame carries its own `meta` CSP: `connect-src 'none'` and `form-action 'none'` stop the page
   from calling the app's own API with the reader's cookies, `base-uri 'none'` stops a `<base>` from
   re-basing relative URLs onto the app's routes, and `script-src` stays inline-only so a message
   cannot turn into a loader for remote code. Images, media and fonts may still come from anywhere,
   because a pixel cannot read the page. The wrapper copies `--panel-2`, `--fg` and `--font-sans` out
   of the live palette onto the page canvas, so an unstyled page sits on the fence's own surface with
   the transcript's ink instead of a white rectangle on the dark theme; a page that paints its own
   background owns it, because the wrapper's style comes first. Values are filtered down to
   `[#A-Za-z0-9(),.% "'+-]` before they touch the string.
3. The height is the document's own: the frame posts its `scrollHeight` to the parent and the parent
   writes it on that one frame, capped at 12000px, and only when the message comes from that frame's
   own `contentWindow` and token. The same report carries the width the document was drawn for: its
   own `innerWidth`, or the widest box in it when the page clips that box inside a scroll container
   of its own (`scrollWidth` at the root would then read the container, not the box). That width is
   measured too, capped at 4096px and at the first 2000 boxes, and a consumer that asked for it (§11)
   uses it to lay the frame out; the fence in a message ignores it. A height that follows content is
   measured, not designed, so it is the one length in the client allowed off the 4px grid (§5). It is
   written on the `iframe` element as an inline property and never becomes a token, a padding or a
   margin. The frame carries `data-html-measured` from the first number onward, and that attribute is
   what ends the invisible opening state above.
4. `srcdoc` is the one markup-string sink in the client, and it is written down as one:
   `tests/unit/design-guard.test.ts` scans `html.js` for `innerHTML`, `outerHTML`,
   `insertAdjacentHTML`, `document.write` and `srcdoc`, and only a literal entry with a written
   reason — `html.js`, one `srcdoc`, this section — passes. The rest of the client still builds nodes;
   an embedded document is a property assigned after the sandbox is in place, not markup glued into
   the page.
5. A payload that cannot be embedded is not rendered and says so: empty, over 64KB, or a frame whose
   sandbox attribute did not survive construction falls back to the source as a code block with one
   line of reason. A half-sandboxed frame and a silent nothing are both worse than the text the reader
   wrote.
6. A link inside the frame never navigates it away on its own: the frame reports the click and the
   parent answers only for `http:`/`https:` URLs, the same `isSafeUrl` the markdown path uses. The
   embedded document inherits the one URL policy the client has instead of growing a second one.

## 11. File reference preview

A message may carry a fenced `preview` block whose body is one machine path per line (blank lines and
lines opening with `#` are not paths); the path may also sit on the fence line itself. Each path
becomes a row card, not a code fence: 44px tall, `--radius-md`, one `--line` edge, no fill and no
shadow (§1.1), an 18x18 `file` icon in its 24x24 frame (§6.2), the basename at 14px in `--fg` with
the whole path in `title`, and the word 预览 with a `chevron-right` on the right. A fence with
several paths is several cards, one per line; a fence with no usable path keeps its source and says
why (§10.5). Cards are painted from their host, and a path list that did not change is not repainted,
so a row that is still streaming does not blink; a host whose cards are gone is painted again, cache or
not.

An image is the same card, never a second surface: a path ending in `.png`, `.jpg`, `.jpeg`, `.webp`
or `.gif` (case-insensitive) draws an 18x18 `image` icon in its 24x24 frame in place of `file`, and
the card still reads the basename, the whole path in `title` and 预览. When every path in the fence is
an image the host carries `data-preview-image="1"`; a fence mixing pictures and documents carries it
not, and its cards preview as documents.

A message carries attachments as one of two markers, and both render the same way in a user's message
and in the assistant's reply: a `[image:<path>]` marker is the transcript thumbnail — one
`GET /media/<name>` per stored media name, capped at `--clamp-media-msg` (§7) and opening the original
in a new window — and a `[file:<path>]` marker is the attachment chip. Both are lifted out of the text
around them, and that text keeps its own presentation (a user line, prose), so a marker never shows up
as characters; the link is named by the file's basename in `aria-label`.

A marker is read in prose, and the composer's field never shows one. What the composer took in is a
`.composer-attach` strip above the field, one `.user-file` chip per attachment, and the marker is
written into the message only at send time, from that strip, ahead of the words; the wire is the
protocol it always was, `[image:<path>]` and `[file:<path>]`, so the transcript lifts the marker out
exactly as before. The chip is a `button`, not a picture of one: its `aria-label` names what it
removes (`移除 notes.md`), so the `x` inside it is the icon set's mark, drawn by `iconMarkup` and
never a character the sheet writes for itself, and one press takes that one attachment off the strip
and nothing else. A marker typed into the field by hand is not lifted there: it stays the characters
the reader typed, because a field that rewrites what was typed under the caret is a second editor.
Inside a fenced code block or a span of inline code both markers stay exactly as written, because
that text is what the reader is reading about: a `[file:...]` example the page shows must not turn
into a chip of the path it names.

The chip reads the basename at `--text-micro` in `--font-mono` inside the dashed `.user-file` box, with
the whole path in `title` and no link. The size rides with the chip only when this session was told it
at upload time (`notes.md · 12 KB`); a size the page does not know is not invented, because the size
lives in the tab that uploaded the file and not in the marker.

A payload that is empty or only dots and ellipses (`[file:...]`, `[image:…]`) names no attachment, so
the page paints the error chip instead of a chip named after it: `附件标记无效` on
`.user-file.is-invalid` in `--fail`, with the marker it could not read in `title`. Any other payload
the media route does not serve, and any picture the browser cannot decode, is the file-name chip rather
than a broken icon; an empty `[image:]` stays the plain text it is, since it never named anything.

Uploading reports itself above the field, never over it: a `.composer-progress` band sits inside the
composer box, above the field, holding a 4px track in `--line` and its `--accent` fill plus the
percentage and the bytes it has sent of the bytes it holds (`42% · 512 KB / 1.2 MB`); the band is
`hidden` again the moment the last file is stored or refused. Bytes are the one progress signal the
browser gives (`XMLHttpRequest.upload`), so the band is a measurement, not an animation, and a refused
type, an over-limit file and a failed request each answer with the toast, never with silence.

The picture is requested as soon as its row is built, never held back until the reader scrolls to
it, and the thumbnail reserves its box before the bytes land, so a settled row does not jump when the
picture arrives. Both phases of one reply paint that thumbnail, the streamed one as well as the
settled row: while the text is still arriving the strip is drawn right after the prose through the
same builder, and it is rebuilt only when the set of paths changes, so a character-by-character
reveal never reloads a picture. A marker whose closing bracket has not arrived yet is plain text for
that frame and becomes the thumbnail on the frame that completes it.

Clicking a card opens the right panel. 面板是舞台的第二列，不是浮层：舞台关闭预览时单列；打开时两列：对话列 `minmax(0, 1fr)`、面板列固定 `min(560px, 100vw - var(--rail) - 360px)`。对话列的内容仍受 `--content-max` 约束并居中，两侧留白随列宽自动收窄，正文不被遮挡。视口宽度 ≤ 919px 时（`@media (max-width: 919px)`），面板改为贴底面板，与侧栏 `.aside` 在窄屏下同一形态：贴屏幕底边、顶部两角圆角、顶部一条 36×4 的把手、底部让开安全区；打开时自底滑入，默认高度为 `--clamp-rail-sheet`（半开），对话在其上方可见；面板标题栏的切换按钮此态显示为「全屏」，按下后面板高度解除上限、自距顶 44px 处占满视口，按钮变为「退出全屏」，再按一次回到半开；关闭时向下滑出。不整屏覆盖、不跳转页面。视口 ≥ 920px 一律分栏。分栏与否只由视口决定，舞台自身被分到多宽都不参与这个判断。开合用 `transform` 滑入滑出，列宽用 `transition` 过渡，不跳变。
The panel is `--surface` with one `--line` edge on the left, a 48px head carrying the back chevron,
the file name at 14px 500 and a refresh icon button, and a body that is the same sandboxed frame
`html.js` builds for an embedded page (§10.3, §10.4): same `sandbox`, same CSP, same height report
and the width that report also carries. The panel draws no gradient and no shadow. One preview at a
time: another card replaces the content. Escape or the back chevron closes it, and focus returns to
the card that opened it. Both closes end the preview the same way — the panel slides out while the
card's `aria-expanded` and the open file are dropped together — so the same card opens it again.
While the file is on its way the body says 加载中 in 14px `--fg-faint`; a failed fetch says
取不到文件：<status> with a 重试 text button. A skeleton belongs to a message card, not to this panel.
The panel's open state is not stored: a reload starts with it closed, and only the per-file
fullscreen choice below survives one.

The panel head carries a 全屏 toggle beside the refresh button. The default is the side-by-side
split; in fullscreen the stage's column template becomes `0 minmax(0, 1fr)`, so the chat column is
0px wide, the panel fills the stage, and the toggle reads 退出全屏. The choice is remembered per
file name under the localStorage key `preview.fullscreen.<basename>`: opening the same file again
uses the mode it was left in, and closing the panel does not clear the key. On a viewport at or
under 919px the panel is the bottom sheet, so the toggle no longer collapses a column: it drives the
panel's own `is-max` class, which `has-preview-max` writes in step with it, and the sheet grows from
`--clamp-rail-sheet` to the viewport less its 44px top line.

An image fence mounts `<img>` elements instead of the frame — one per path, stacked top to bottom in
the fence's own order — and each picture is scaled to the panel's column width (`width: 100%`) at
the ratio it was saved with and never cropped (`object-fit: contain`); it keeps no height of its
own, so a picture taller than the panel scrolls the body instead of shrinking to a ceiling (§7
admits no `max-height` outside `--clamp-*`). This is the second presentation in this section, and it
is the one that does not go through the fit: a picture already has an aspect ratio, so `htmlFit`'s
`transform: scale` is not applied to it. An image path asks `GET /media/<名>`, the route the
transcript's own thumbnails use, and the name it asks for is the basename of the path written in the
fence — only when that name is one the media route serves, so a path that is not a media name says
取不到文件：404 with a 重试 button, and a media image the browser cannot decode says 取不到文件：网络错误
with the same button, because an image request carries no status of its own.

A document wider than the panel is laid out at the width it was drawn for and scaled into the
panel by one factor, and that factor covers the panel rather than just its width. The width factor
is the panel body's content width over the document's own width; the panel then compares the height
the document reported (§10.3) with its own body height and, when the width-scaled height is the
shorter of the two, takes the body height over the document's height instead and uses the larger of
the two factors. A 1440x900 deck in a panel body of 560x700 therefore lands at 700/900 rather than
at 560/1440: it fills the panel's height instead of shrinking to 39% and leaving a band under it.
The check only decides how far a document that had to be shrunk is shrunk — a document that already
fits the panel's width keeps its own scale and is never magnified, so nothing that fits today gains
a sideways scroll.

`transform: scale` on the frame is the mechanism, and its one cost is paid where it is incurred: a
scaled frame keeps its layout size, so the height it reports (§10.3) is the unscaled one, and the
panel writes the wrapper's height as that number times the same factor. The wrapper is `.html-embed`,
`position: relative` and `overflow: auto`, with the frame pinned to its top left at the document's
own width. When the height factor lays the frame out wider than the wrapper the wrapper is what
scrolls sideways, inside the panel: the content never spills out of the panel and a 390-wide phone
reads the same deck the same way, by scrolling it under its own 390px column instead of widening the
page. Nothing is reserved under the frame either way. The panel re-runs the fit and asks the frame
to measure again when its own width or its own height moves by more than 40px, so both numbers
follow the panel rather than the moment the file opened. This scale is a fit written once per report
and is never animated: §8.5's
"an embedded page only fades and lifts" is about an arrival, not about a number that keeps the page
whole. Width stays a length of the panel, not of the type or spacing scales: the 560px panel
baseline and the 360px chat floor are literal, as every other width query in the sheet is, and the
920px break is the same `@media (max-width: 919px)` query the panel fallback answers.

The panel fetches `GET /api/preview?path=<name>`, which reads `~/.ctrl/preview/<name>` and nothing
else: relative paths only, `.html`/`.htm` only, a 1MB ceiling, a `realpath` that must stay under the
root, `GET` only, `no-store`, and §10.2's CSP as a response header. **The mapping is one rule in one
place: the client takes the basename of the path written in the fence and asks for that name.** A
file a message names outside `~/.ctrl/preview/` is the caller's to copy in under a unique name; the
client never sends a directory, a `..` or an absolute path. Until the server is restarted with this
route, opening a card shows the failure line with its status and the 重试 button — never a blank
panel. The panel's own ceiling is that same 1MB: a document the route serves is never refused by the
client, and §10.5's 64KB belongs to an embedded fence, not to this panel.

## 12. The focus lines the agent reads

This section is not CSS: it fixes what the focus list may cost in the prompt of every turn, and it
is checked by `tests/unit/focus-visible.test.ts` and `tests/unit/agents.test.ts`.

1. A visible item is worth more than a longer field. One line per item carries id, key, state, text,
   age and evidence, and a blocked row's why is clipped to 40 characters
   (`BLOCKED_WHY_LINE_MAX`). Adding `key=` and `why=` to the line already costs rows inside the same
   budget: the same 2500 characters hold fewer items than they did before those two fields, because
   every field that rides along on a row is a row the agent cannot see. A new field is therefore
   added only when it replaces one, or when the block still fits the same row count.
2. `focus_list` sits in the request every turn whether it runs or not: its schema and description
   are about a thousand characters (on the order of 250 tokens) of standing context. That cost is
   accepted because the tool is the agent's only way to read the list back, and the persona
   therefore names it as the answer to one question — "is this work already open?" — instead of a
   step to take before every write. A `focus_set` that repeats the same key answers that question
   for free; a `focus_list` before each write would pay that cost twice.
3. `recall` pays that same standing cost and is held to a budget: its description stays at or under
   600 characters and its whole parameter schema at or under 900 — about 1480 together, against the
   2076 (875 + 1201) its first draft cost and the 1026 `focus_list` costs. The tool is worth more
   than a line of prose because it is the only way back into the library, and less than a wall of
   it because the persona already says when to reach for it.
   `tests/unit/recall.test.ts` fails when either budget is crossed, so the price of the tool is
   visible in review rather than only in a bill. The three modes and their parameters are the
   contract in §3 of the memory plan; what may never creep back is prose explaining them twice.

## 13. Charts

A chart is a measurement with furniture around it, not a decoration. Its furniture comes from the
page — the grid is a separator and the axis labels are text (§2.7) — and its colour comes from the
data layer alone (§2.2, §2.9). Four rules, and the first decides the other three:

1. **Length is the encoding, so hue is spent only when length runs out.** A single-series chart
   wears one hue at two levels: `--chart-bar` for every bar, `--chart-bar-strong` for the one bar a
   reader is meant to look at first. A plot whose parts share one frame — stacked, grouped, or a
   split whose parts are the point — spends the classified family (`--series-1` … `--series-6`),
   because there length can only carry the total. A threshold is a reference, not a class, so it
   stays the accent, drawn as a dashed rule and named 阈值 in the legend with its own value. Six
   hues on a plot whose bars are six lengths is decoration; one hue on a stacked bar whose segments
   are three classes is a legend of three grey dots on a 390px phone (§2.2).
2. **The axis carries the unit and has no title.** A tick reads `120 次`, and no rotated `次数`
   stands over the bars: that is a second label for a fact the ticks already say, and it costs the
   plot a band of height at 390px, where the labels are already being thinned. A property of the
   scale is not a unit, so it stays in the title, in words — the latency chart's title is
   `事件循环卡顿分位 vs 阈值 · 对数刻度`. That is not a unit, and it cannot be read off a number:
   a reader who sees `p99 1.2s` cannot tell that the axis is logarithmic, and a row of bars cannot
   say which end is now.
3. **The legend carries the values and sits under the plot.** Each row is a swatch, a name and the
   number that row stands for — a count, a duration, a share — and the legend belongs under the
   canvas it explains instead of in a corner of the page: a legend the eye has to travel to is a
   lookup table, and a legend without numbers is a key to colours nobody asked about. Pointing at a
   row quiets every other series and leaves that one at full colour (`emphasize` in `charts.js`), so
   the row and the mark name each other.
4. **A share of three or more parts is a 100% stacked bar; a pie is never right.** An angle has no
   baseline, so two slices five points apart cannot be compared and a slice under 2% is a sliver
   that cannot be read; a stacked bar puts every segment on one baseline, which is how every other
   chart on this page is read, and it survives a 390px screen — a segment can be 8px wide and still
   visible, where a sector would have to be cut out of the ring. **A ring is the one exception,
   and only for exactly two parts when the ratio itself is the message**: `neverSpec` in
   `charts.js` paints the recalled / never-recalled split as a doughnut with the share in the
   middle, and that is the case a ring wins — there is nothing to compare against a baseline, the
   centre states the number, and a two-segment bar would be a bar that says less. A pie is still
   never built: it has no centre to carry the number. Anything with three or more parts is a
   stacked bar, and nothing new is built as a pie.

## 14. What a block says

The words around a number are part of the design, and the failure is two-sided: after §1.3 removed
the explanatory copy, a block can swing to the other end and become a wall of text that explains
every number at once. Five rules hold both ends.

1. **Standing text is a label, a value and at most one short qualifier.** A label is at most eight
   characters, a qualifier at most ten, and everything else is folded. What a reader acts on is on
   the screen; what a word means is one press away.
2. **The fold is a `<details>`, and there is one per block.** Native `<details>` / `<summary>`
   opens on a tap on a touch screen, sits in the tab order, and needs no JavaScript. It also needs
   no icon: the browser's own triangle plus the word 说明 is the whole affordance, and an icon added
   to say "this opens" says it twice while an icon added to say "information" says nothing (§6.2,
   §6.3). One fold per block, not one per row — a table whose every row carries a triangle is the
   same wall of text with a row of controls in front of it.
3. **Nothing is hover-only.** A touch screen has no hover, so a `title` attribute may never be the
   only way to reach a value; where a pointer does exist a hint may only repeat what is already
   readable, in the one `@media (hover: hover) and (pointer: fine)` block §6.2 allows.
4. **A term keeps its name, and the Chinese name comes first.** 唤醒 wake, 回合 turn, 子任务 worker:
   the Chinese word is what a reader scans, the English one is what the code, the API and the log
   call it, so both are printed and the difference is explained in the fold. 做梦 dream stays on the
   usage chart because historical rows still carry that kind, and the fold says so. `Token` is
   deliberately untranslated — it is the word this field uses, and a translation makes it unfindable
   in a provider's own documentation and in the numbers this page prints.
5. **A real identifier is not translated.** `memory.db`, `events.jsonl` and `store.sqlite` are the
   names of files on disk; a translated one sends the reader looking for a path that does not exist.
   They are painted in `--font-mono` so they read as a name rather than as prose, and the fold says
   what the file is for.
