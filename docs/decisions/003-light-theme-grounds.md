# 003 — A light theme has no third surface

Rules: §2.4 and §2.7.

A dark theme stacks three grounds: `--bg` below `--surface`/`--panel` below `--panel-2`. A light
theme's page is already near white, so `--surface` and `--panel` alias `--bg` and the only step that
exists is `--surface-soft` / `--panel-2` below the page.

The trap is that `background: var(--panel)` on a hover or a selected state changes nothing there: the
state reads as absent while the rule looks correct. So a state that paints a ground must paint
`--surface-soft`, `--panel-2` or `--bg-soft`, or carry a border, and `tests/unit/state-grounds.test.ts`
fails a rule that reaches for the page's own tokens.

The step itself is a measurement, not a taste: the rail must stay tellable from the page in every
colour system, by ≥1.5% of relative luminance and inside a contrast band, so a tinted rail cannot
dissolve into a tinted page while both pass a ratio.
