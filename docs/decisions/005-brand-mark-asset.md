# 005 — The brand mark is an asset, not a layer

Rule: §2.11.

The ctrl artwork keeps the colours it was drawn with in every theme and palette: the plate, the
near-white ink of its face, the amber cursor. Those values live in the SVG and PNG files, not in
`styles.css` or `palettes.css`, and no palette repaints it — a mark the product's own theme editor
can recolour is a theme, not a mark.

This bends §2.2's one accent by exactly one exception: the cursor is the mark's own amber, not
`--accent`; no other element may sample a colour out of an asset; and the mark's ink never becomes
text, a border or a state. The rail still speaks in neutral plus the accent everywhere the logo is
not.

`design-guard.test.ts` reads stylesheets and cannot see these files, so
`tests/unit/public-brand-assets.test.ts` holds the pair: both lockups exist and differ only by the
wordmark's ink, every asset answers before login, and exactly one lockup paints per theme.
