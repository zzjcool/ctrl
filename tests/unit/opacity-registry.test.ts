import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const webDir = path.join(repoRoot, "src/web/public")
const read = (name: string): string =>
  readFileSync(path.join(webDir, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")

const SHEETS = ["ui.css", "work.css", "styles.css", "memory.css", "composer.css"] as const

type Site = { sheet: string; selector: string; value: string; line: number }

type Block = { prelude: string; body: string; bodyAt: number }

function blocksOf(source: string, from: number, to: number): Block[] {
  const found: Block[] = []
  let depth = 0
  let preludeStart = from
  let open = -1
  for (let index = from; index < to; index += 1) {
    const character = source[index]
    if (character === "{") {
      if (depth === 0) open = index
      depth += 1
    } else if (character === "}") {
      depth -= 1
      if (depth === 0 && open >= 0) {
        found.push({ prelude: source.slice(preludeStart, open).replace(/\s+/g, " ").trim(), body: source.slice(open + 1, index), bodyAt: open + 1 })
        preludeStart = index + 1
        open = -1
      }
    }
  }
  return found
}

const OPACITY = /(?:^|;)\s*opacity\s*:\s*([^;}]+)/g

function sitesIn(sheet: string, source: string): Site[] {
  const found: Site[] = []
  const visit = (from: number, to: number, chain: string[]): void => {
    for (const block of blocksOf(source, from, to)) {
      if (block.body.includes("{")) {
        visit(block.bodyAt, block.bodyAt + block.body.length, [...chain, block.prelude])
        continue
      }
      const selector = [...chain, block.prelude].join(" ")
      for (const match of block.body.matchAll(OPACITY)) {
        const line = source.slice(0, block.bodyAt + (match.index ?? 0)).split("\n").length
        found.push({ sheet, selector, value: (match[1] ?? "").trim(), line })
      }
    }
  }
  visit(0, source.length, [])
  return found
}

const sites = SHEETS.flatMap((sheet) => sitesIn(sheet, read(sheet)))

const KINDS = ["skeleton", "mask", "decoration", "disabled", "motion", "hidden"] as const

type Kind = (typeof KINDS)[number]

type Row = { sheet: string; selector: string; value: string; kind: Kind; why: string }

type Debt = { sheet: string; selector: string; value: string; why: string }

const REGISTRY: Row[] = [
  {
    sheet: "ui.css",
    selector: ".ui-dot",
    value: "0.45",
    kind: "decoration",
    why: "the level dot repeats a word printed beside it, so a quieter disc hides no meaning",
  },
  {
    sheet: "ui.css",
    selector: '.ui-dot[data-level="warn"]',
    value: "0.7",
    kind: "decoration",
    why: "the warning disc is a second hue of that same repeated word, one step louder",
  },
  {
    sheet: "ui.css",
    selector: '.ui-dot[data-level="fail"]',
    value: "1",
    kind: "decoration",
    why: "a breach is drawn at full weight, which is the word beside it spoken once more",
  },
  {
    sheet: "ui.css",
    selector: '.ui-dot[data-level="none"]',
    value: "1",
    kind: "decoration",
    why: "an absent level is a neutral disc at full weight, and its word is the dash",
  },
  {
    sheet: "ui.css",
    selector: "button.is-busy:disabled",
    value: "0.5",
    kind: "disabled",
    why: "a control waiting on its own request refuses a second click, and half weight plus the progress cursor is the whole of what it can say without resizing",
  },
  {
    sheet: "styles.css",
    selector: ".fence-html .html-frame",
    value: "0",
    kind: "hidden",
    why: "an unmeasured frame is not shown, because a guessed height would flash the wrong box",
  },
  {
    sheet: "styles.css",
    selector: '.fence-html .html-frame[data-html-measured="true"]',
    value: "1",
    kind: "hidden",
    why: "the measured frame arrives at full weight, so the pair is one appearance and not a fade",
  },
  {
    sheet: "styles.css",
    selector: ".err-mark",
    value: "0.8",
    kind: "decoration",
    why: "the mark is one exclamation glyph, and the error line after it carries the words",
  },
  {
    sheet: "styles.css",
    selector: ".system-mark",
    value: "0.6",
    kind: "decoration",
    why: "a six pixel accent square marks the paragraph, and the paragraph is the content",
  },
  {
    sheet: "styles.css",
    selector: '.row-optimistic[data-unconfirmed="true"]',
    value: "0.55",
    kind: "decoration",
    why: "a sent row the server has not confirmed yet dims until its copy lands or it is dropped, so a stall is visible at a glance instead of only in a hover title",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes job-pulse 0%, 100%",
    value: "0.2",
    kind: "motion",
    why: "the badge pulses between two weights, and nobody reads the faint half of a pulse",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes job-pulse 50%",
    value: "1",
    kind: "motion",
    why: "the loud half of the same pulse, so the two frames are one animation and not two weights",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes skeleton-pulse 0%, 100%",
    value: "1",
    kind: "skeleton",
    why: "the opaque phase of a placeholder is its resting state, which is what a reader sees",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes skeleton-pulse 50%",
    value: "0.4",
    kind: "skeleton",
    why: "a skeleton line has no content until the row arrives, so its dim phase hides nothing",
  },
  {
    sheet: "styles.css",
    selector: ".btn-send:disabled",
    value: "0.28",
    kind: "disabled",
    why: "an unusable control's arrow: nothing can be clicked, and the arrow is the whole glyph",
  },
  {
    sheet: "composer.css",
    selector: ".toast",
    value: "0",
    kind: "hidden",
    why: "a toast is absent until it carries a line, so the fade is how it arrives",
  },
  {
    sheet: "composer.css",
    selector: ".toast.show",
    value: "1",
    kind: "hidden",
    why: "the shown half of that arrival, so the two rules are one appearance",
  },
  {
    sheet: "composer.css",
    selector: ".toast-entry",
    value: "0",
    kind: "hidden",
    why: "an entry holds nothing until it carries a message, so the fade is how each chip arrives",
  },
  {
    sheet: "composer.css",
    selector: ".toast-entry.show",
    value: "1",
    kind: "hidden",
    why: "the shown half of that same arrival, so a chip is read at full weight and never mid-fade",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes prose-in from",
    value: "0",
    kind: "motion",
    why: "a paragraph arrives as a block, and the fade is the arrival, not a weight held at rest",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes prose-in to",
    value: "1",
    kind: "motion",
    why: "the resting end of the same arrival, where every word is read at full weight",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes card-in from",
    value: "0",
    kind: "motion",
    why: "a fence card lands with the same arrival, and its body is read after it settles",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes card-in to",
    value: "1",
    kind: "motion",
    why: "the resting end of the card arrival, which is the only state a card is read in",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes row-in from",
    value: "0",
    kind: "motion",
    why: "a rail row slides in over 220ms, so no label is read during the fade",
  },
  {
    sheet: "styles.css",
    selector: "@keyframes row-in to",
    value: "1",
    kind: "motion",
    why: "the resting end of that slide, where the row is read at full weight and nothing is faded",
  },
  {
    sheet: "styles.css",
    selector: '@media (hover: hover) .worker-stop, .focus-jobs-count',
    value: "0",
    kind: "hidden",
    why: "a secondary action waits for a real pointer and is also revealed by focus, never by text",
  },
  {
    sheet: "memory.css",
    selector: '@media (hover: hover) .memory-del',
    value: "0",
    kind: "hidden",
    why: "the delete action on a memory row waits for a real pointer and is also revealed by focus, never by text",
  },
  {
    sheet: "styles.css",
    selector:
      '@media (hover: hover) .worker-item:hover .worker-stop, .worker-item:focus-within .worker-stop, .focus-item:hover .focus-jobs-count, .focus-item:focus-within .focus-jobs-count, .focus-jobs-count.is-empty',
    value: "1",
    kind: "hidden",
    why: "the revealed half of those actions, which is the state a button is read and pressed in",
  },
  {
    sheet: "memory.css",
    selector: '@media (hover: hover) .memory-item:hover .memory-del, .memory-item:focus-within .memory-del',
    value: "1",
    kind: "hidden",
    why: "the revealed half of the memory row delete, which is the state that button is read and pressed in",
  },
  {
    sheet: "styles.css",
    selector: '@media (hover: hover) .btn-setting-reset.is-idle',
    value: "0",
    kind: "hidden",
    why: "a reset with nothing to reset waits for the pointer on a row edited back to its default",
  },
  {
    sheet: "styles.css",
    selector:
      '@media (hover: hover) .setting-row:hover .btn-setting-reset.is-idle, .setting-row:focus-within .btn-setting-reset.is-idle',
    value: "1",
    kind: "hidden",
    why: "the revealed half of that reset, so a keyboard reader reaches the same button",
  },
  {
    sheet: "composer.css",
    selector: ".expand-mark",
    value: "0",
    kind: "hidden",
    why: "the mark waiting offstage is not drawn at all: the other mark carries the state, and the button names it once in aria-expanded",
  },
  {
    sheet: "composer.css",
    selector:
      '.btn-expand:not([aria-expanded="true"]) .expand-mark-narrow, .btn-expand[aria-expanded="true"] .expand-mark-wide',
    value: "1",
    kind: "hidden",
    why: "the drawn half of that pair arrives at full weight, so the dissolve is one mark leaving and one arriving and never a grey halfway state",
  },
  {
    sheet: "ui.css",
    selector: ".tool-out > .disclosure-track > .disclosure-clip",
    value: "0",
    kind: "motion",
    why: "the folded tool output sits clipped to nothing inside its grid track, so the fade starts at zero while the row height grows",
  },
  {
    sheet: "ui.css",
    selector: '.tool-out[data-disclosure-open="true"] > .disclosure-track > .disclosure-clip',
    value: "1",
    kind: "motion",
    why: "the opened half of that same fade lands at full weight as the grid track finishes opening, so the output is read at full contrast",
  },
  {
    sheet: "ui.css",
    selector: '.tool-args-wrap[data-disclosure-open="true"] > .tool-args-collapse > .disclosure-clip',
    value: "0",
    kind: "motion",
    why: "the collapsed argument preview folds its own row away while the full arguments grow, and the fade ends at zero instead of wrapping mid-way",
  },
  {
    sheet: "ui.css",
    selector: ".tool-args-wrap .disclosure-track > .disclosure-clip",
    value: "0",
    kind: "motion",
    why: "the full argument list starts clipped at zero height and zero weight, so the open transition begins without painting the hidden fields twice",
  },
  {
    sheet: "ui.css",
    selector: '.tool-args-wrap[data-disclosure-open="true"] .disclosure-track > .disclosure-clip',
    value: "1",
    kind: "motion",
    why: "the expanded argument list rises to full weight as its track opens, so every field is read at full contrast when the toggle settles",
  },
  {
    sheet: "work.css",
    selector: ".work-skeleton.is-leaving",
    value: "0",
    kind: "hidden",
    why: "the work skeleton is only a placeholder and fades to nothing as the real page lands, so no content is ever read at zero weight",
  },
]

const TEXT_DEBT: Debt[] = []

const keyOf = (entry: { sheet: string; selector: string; value: string }): string =>
  `${entry.sheet} ${entry.selector} { opacity: ${entry.value} }`

test("the registry places every opacity a stylesheet declares", () => {
  const declared = sites.map((site) => `${keyOf(site)} — line ${site.line}`)
  const noted = sites.map(keyOf)
  const registered = [...REGISTRY, ...TEXT_DEBT].map((entry) => keyOf(entry))
  const unregistered = declared.filter((_text, index) => !registered.includes(noted[index] as string))
  assert.deepEqual(
    unregistered,
    [],
    `an opacity with no registration has no argument behind it:\n${unregistered.sort().join("\n")}`,
  )
})

test("the registry carries no row for an opacity the sheets no longer declare", () => {
  const noted = sites.map(keyOf)
  const stale = [...REGISTRY, ...TEXT_DEBT].map(keyOf).filter((key) => !noted.includes(key))
  assert.deepEqual(stale, [], `a registered opacity is gone from its sheet, so the row now argues for nothing:\n${stale.join("\n")}`)
})

test("every registration names one of the fade kinds a reader never has to read through", () => {
  for (const kind of KINDS) {
    assert.notEqual(kind, "text", "a word is read, so no fade kind may be named after one")
  }
  for (const row of REGISTRY) {
    assert.ok((KINDS as readonly string[]).includes(row.kind), `${keyOf(row)} claims ${row.kind}, which is not a declared kind`)
  }
  const argued = REGISTRY.map(keyOf)
  const both = TEXT_DEBT.map(keyOf).filter((key) => argued.includes(key))
  assert.deepEqual(both, [], "a row is either argued for or carried as debt, never both")
  const thin = REGISTRY.filter((row) => row.why.trim().length < 60)
  assert.deepEqual(thin.map(keyOf), [], "a registration is an argument, and a phrase shorter than a reason is not one")
})

test("no stylesheet carries text debt at all", () => {
  assert.deepEqual(
    TEXT_DEBT.map(keyOf),
    [],
    "every sheet now de-emphasises text with an ink rung, so no opacity may stand in for one",
  )
})

test("a de-emphasised tile steps down an ink rung, and never past the faint floor", () => {
  const uiCss = read("ui.css")
  const workCss = read("work.css")
  const muted = [...uiCss.matchAll(/\.ui-tile\[data-muted="true"\]\s*\{[^}]*\}/g)].map((match) => match[0])
  const zero = [...workCss.matchAll(/\.observe-dist-item\[data-zero="true"\]\s*\{[^}]*\}/g)].map((match) => match[0])
  assert.deepEqual(muted, [], "the muted tile fades no box of its own; it steps its ink down instead")
  assert.deepEqual(zero, [], "a zero distribution item fades no box of its own; it steps its ink down instead")
  const RUNGS = ["--fg", "--fg-body", "--fg-dim", "--fg-muted", "--fg-faint"]
  const colorOf = (source: string, selector: string): string => {
    const rule = new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(source)
    assert.ok(rule, `${selector} is not in its sheet, so the de-emphasis says nothing`)
    const ink = /color:\s*var\((--[a-z0-9-]+)\)/.exec(rule[1] as string)
    assert.ok(ink, `${selector} carries no ink, so the step down is not a step at all`)
    return ink[1] as string
  }
  const pairs: Array<[string, string, string]> = [
    ["ui.css", '.ui-tile[data-muted="true"] .ui-tile-value', "--fg-dim"],
    ["ui.css", '.ui-tile[data-muted="true"] .ui-tile-label', "--fg-faint"],
    ["work.css", '.observe-dist-item[data-zero="true"] .observe-dist-key', "--fg-faint"],
    ["work.css", '.observe-dist-item[data-zero="true"] .observe-dist-count', "--fg-dim"],
  ]
  for (const [sheet, selector, rung] of pairs) {
    const ink = colorOf(read(sheet), selector)
    assert.equal(ink, rung, `${selector} must step to ${rung}, not ${ink}`)
    assert.ok(RUNGS.includes(ink), `${selector} reads ${ink}, which is not one of the rungs ink-grounds measures`)
    assert.ok(
      RUNGS.indexOf(ink) <= RUNGS.indexOf("--fg-faint"),
      `${selector} reads ${ink}, which is below --fg-faint — the ladder has no rung past that one`,
    )
  }
})
