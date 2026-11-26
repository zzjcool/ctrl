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
   rendered. Empty states may say one short line, never a sentence of instructions.
4. Hierarchy comes from type weight, text color, and space. Not from borders, backgrounds,
   icons, or explanation.
5. Every spacing value is on the 4px grid (§5). Component padding and margins are 1.5x the usual
   density: prefer air over content.

## 2. Color

1. 90% of the painted area is neutral: white, black, and grays. At most 10% carries the single
   accent color, and only to mark the primary action or the one number that matters.
2. One accent. There is no second accent, no semantic rainbow, no per-state hue (no red/green/blue
   trio). State is carried by weight, opacity and the accent — not by new hues.
3. No gradients (linear, radial, conic, text, mask). No neon. No saturated fills. Shadows are at
   most one soft ambient layer for real overlays; no layered card shadows.
4. Depth without color: borders are neutral hairlines; surfaces differ by a few percent of
   lightness. There are exactly two base surfaces and they must be tellable apart at a glance:
   the page (content, `--bg`) and the rail (chrome, `--surface-soft`). The rail is a few percent
   away from the page — darker in the light theme, lighter in the dark theme — and its edge
   carries one hairline. Never paint the rail with the page colour: a sidebar that melts into the
   content is a defect, not minimalism. `tests/unit/rail-surface.test.ts` fails if the step
   disappears or grows into a card.
5. Theme is a user choice with a system default, and the choice always wins. Three modes:
   `auto` (follow `prefers-color-scheme`, the default), `light`, `dark`. The mode is stored under
   `ctrl-theme` in `localStorage`, applied to `<html>` as `data-theme-mode`, and pinned as
   `data-theme="light|dark"`; `auto` removes `data-theme` so the media query decides.
   `theme.js` runs in `<head>` before the stylesheet so the first frame is already correct — no
   flash of the wrong palette. The two dark palettes (the media block and
   `:root[data-theme="dark"]`) must stay byte-identical in their token values;
   `tests/unit/theme-toggle.test.ts` fails when they drift. Never hardcode a palette in JS.

## 3. Type

1. Geist everywhere (`--font-sans`). The Geist family's monospace member (`Geist Mono`) is allowed
   for ids, counters, logs and code; that is still Geist.
2. Sizes and weights come from the scale in §7. Titles are 18px at 600–700; body is 16px or 14px
   at 400–500. Nothing else exists.
3. Primary text `#181818` (light) / `#F5F5F7` (dark); secondary text `#6A6A6A` (light) /
   `#86868B` (dark). Numerals use `font-variant-numeric: tabular-nums` so counts do not jitter.
4. Titles are heavier and darker than body. Body is lighter in weight and in color. Never the
   reverse.

## 4. Radius

`8 · 12 · 16 · 24 · 40` px, chosen by the size of the thing: controls 8, inputs and rows 12,
panels 16, drawers and dialogs 24, the composer and full-page overlays 40. No half-circle
avatars, no `50%` pills, no value outside the scale.

## 5. Spacing grid

Base unit 4px. Every padding, margin, gap, offset and size that is a spacing decision is a
multiple of 4 (`0 4 8 12 16 20 24 32 40 48 64 80 96`). 1px hairlines, 1.5px icon strokes and
optical offsets inside icons are the only exceptions.

Vertical rhythm of the sidebar rail: a collapsed section is 36px tall (8px padding above and below
a 20px title line), sections stack with a 4px gap, and footer rows are 36px. Nothing in the rail
may stretch to fill leftover height — empty space collects at the bottom of the scroll area, not
between the rows. A section that is collapsed shows its title and nothing else; opening it adds its
content below without moving its neighbours' rhythm.

## 6. Icons

1. Icons come from Reicon (https://reicon.dev), Outline weight. Path data is vendored in
   `src/web/public/icons.js` so the client has no runtime icon dependency; the generator is
   documented in that file's commit.
2. The icon body is 18x18 inside a transparent 24x24 frame (`span.icon`), stroke weight 1.5,
   `currentColor` only. An icon never stands in for text, and never appears alone as decoration.
3. No text glyphs as icons: `☰ ✕ × ＋ ↑ ⊙ ⌄` in markup are a defect, not a shortcut.

## 7. Tokens (the enforced contract)

Declared once per theme in `src/web/public/styles.css`; every other rule consumes them. Only
three blocks may declare them: `:root`, the system dark block (`:root:not([data-theme="light"])`
under `prefers-color-scheme`), and the pin `:root[data-theme="dark"]`, which repeats the system
dark palette verbatim. A guard test (`tests/unit/design-guard.test.ts`) fails the build when a rule
outside those blocks writes a raw color, an off-scale font size, an off-grid spacing value, an
off-scale radius, or a gradient.

| Token | Value |
| --- | --- |
| `--space-1` … `--space-8` | `4 8 12 16 24 32 48 64` px |
| `--radius-xs/sm/md/lg/xl` | `8 12 16 24 40` px |
| `--text-title/body/small/micro` | `18 16 14 12` px |
| `--weight-regular/medium/semibold/bold` | `400 500 600 700` |
| `--font-sans` | `Geist, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif` |
| `--font-mono` | `"Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace` |
| light `--bg` / `--fg` / `--fg-muted` | `#FFFFFF` / `#181818` / `#6A6A6A` |
| light `--line` / `--surface-soft` | `#E6E6E6` / `#F5F5F7` |
| light `--accent` | `#0071E3` |
| dark `--bg` / `--fg` / `--fg-muted` | `#000000` / `#F5F5F7` / `#86868B` |
| dark `--line` / `--surface-soft` | `#2A2A2E` / `#141416` |
| dark `--accent` | `#0A84FF` |

`--text-micro` (12px) is for counters, ids and log text only. It is never used for a label or a
sentence.

## 8. Interaction

1. Controls appear by intent, not by default. Secondary actions (row actions, per-item buttons,
   destructive controls) are hidden until the row is hovered, focused, or the region is being
   operated; the primary action is always visible. Hidden controls must stay keyboard reachable
   (`:focus-visible` reveals them) and must never shift layout when they appear (reserve the space
   or overlay it).
2. Focus is visible everywhere: a 2px accent ring with a 2px offset. No `outline: none` without a
   replacement.
3. Desktop multi-level navigation uses a hover menu with all three of:
   - an open delay (about 120ms) so a passing cursor does not open it,
   - a close delay (about 400ms) so leaving the trigger briefly does not close it,
   - a safe triangle: while the cursor travels from the trigger's last hover point into the open
     submenu, keep it open. Implement it as the triangle formed by the trigger's anchor point and
     the submenu's near edge endpoints; while the pointer is inside that triangle the submenu stays
     open and the parent does not switch. Leaving the triangle starts the close delay.
   Keyboard equivalents: arrow keys move through levels, Escape closes the open level.
4. The appearance switch lives in the sidebar footer as one 36px row (`外观` + the current mode).
   Clicking cycles `跟随系统 → 浅色 → 深色`; the row shows the active mode, and a pinned mode is
   marked with the accent so "not following the system" is visible at a glance.

## 9. Acceptance

1. Real rendering, not computed values. Before claiming a UI change works, run
   `node scripts/experience.mjs --url <running instance> --out <dir> --widths 390,768,1280,1440`
   and look at the screenshots. Check: alignment, wrapping, whitespace rhythm, overlapping, text
   that is cut, icons that are misaligned with their text baseline.
2. The same command's report (`report.json`) must show zero horizontal overflow and no console
   errors.
3. Run `npm run typecheck`, `npm test`, `npm run test:contract`, `npm run test:e2e`.
4. A screenshot in the pull/commit description is the evidence. "It should look right" is not.
