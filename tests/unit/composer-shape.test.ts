import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { composerExpanded, createComposerShape, mountComposerShape } from "../../src/web/public/composer-shape.js"

const repoRoot = path.resolve(import.meta.dirname, "../..")
const read = (file: string): string => readFileSync(path.join(repoRoot, file), "utf8")

function splitMedia(source: string): { base: string; media: Array<{ query: string; body: string }> } {
  const media: Array<{ query: string; body: string }> = []
  let base = ""
  let cursor = 0
  const opener = /@media\s*([^{]+)\{/g
  for (let match = opener.exec(source); match; match = opener.exec(source)) {
    const open = source.indexOf("{", match.index)
    let depth = 0
    let index = open
    for (; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1
      if (source[index] === "}") depth -= 1
      if (depth === 0) break
    }
    base += source.slice(cursor, match.index)
    media.push({ query: (match[1] ?? "").replace(/\s+/g, " ").trim(), body: source.slice(open + 1, index) })
    cursor = index + 1
    opener.lastIndex = cursor
  }
  return { base: base + source.slice(cursor), media }
}

interface Flight {
  keyframes: Array<Record<string, string>>
  options: { duration: number; easing: string; delay?: number; fill?: string }
  cancelled: number
}

interface FakeNode {
  readonly offsetHeight: number
  heightOf: (expanded: boolean) => number
  boxOf: (expanded: boolean) => { left: number; top: number }
  expanded: () => boolean
  flights: Flight[]
  getBoundingClientRect: () => { left: number; top: number }
  animate: (keyframes: Array<Record<string, string>>, options: { duration: number; easing: string }) => { finished: Promise<unknown>; cancel: () => void; playState: string; effect: { setKeyframes: (next: Array<Record<string, string>>) => void } }
}

function node(): FakeNode {
  const fake = {
    heightOf: () => 0,
    boxOf: () => ({ left: 0, top: 0 }),
    expanded: () => false,
    flights: [] as Flight[],
    getBoundingClientRect: () => fake.boxOf(fake.expanded()),
    animate: (keyframes: Array<Record<string, string>>, options: { duration: number; easing: string }) => {
      const flight: Flight = { keyframes, options, cancelled: 0 }
      fake.flights.push(flight)
      return {
        finished: Promise.resolve(),
        playState: "running",
        effect: {
          setKeyframes: (next: Array<Record<string, string>>) => {
            flight.keyframes = next
          },
        },
        cancel: () => {
          flight.cancelled += 1
        },
      }
    },
  } as unknown as FakeNode
  Object.defineProperty(fake, "offsetHeight", {
    get: () => fake.heightOf(fake.expanded()),
  })
  return fake
}

const MORPH = {
  desk: { box: 140, travel: 256, name: 244 },
  phone: { box: 180, travel: 260 },
}

function harness(options: { desktop?: boolean; reduced?: boolean } = {}) {
  const form = {
    classes: new Set<string>(),
    classList: {
      contains: (name: string) => form.classes.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) form.classes.add(name)
        else form.classes.delete(name)
      },
    },
  }
  const input = { value: "" }
  const expanded = () => form.classes.has("is-expanded")
  const box = node()
  const line = node()
  const attach = node()
  const expand = node()
  const send = node()
  const panelState = { height: 0 }
  const panel = {
    get offsetHeight(): number {
      return panelState.height
    },
  }
  const rows = node() as FakeNode & { style: { paddingBottom: string }; writes: string[] }
  let rowPad = "56px"
  const rowWrites: string[] = []
  Object.defineProperty(rows, "style", {
    value: {
      get paddingBottom() {
        return rowPad
      },
      set paddingBottom(value: string) {
        rowPad = value
        rowWrites.push(value)
      },
    },
  })
  rows.writes = rowWrites
  for (const target of [box, line, attach, expand, send]) target.expanded = expanded
  box.heightOf = (open) => (open ? 98 : 64)
  line.heightOf = (open) => (open ? 84 : 50)
  attach.boxOf = (open) => (open ? { left: 12, top: 50 } : { left: 460, top: 12 })
  expand.boxOf = (open) => (open ? { left: 60, top: 50 } : { left: 508, top: 12 })
  send.boxOf = (open) => (open ? { left: 492, top: 50 } : { left: 508, top: 12 })
  let watcher: (() => void) | null = null
  const toggles: boolean[] = []
  const shape = createComposerShape({
    form,
    box,
    line,
    attach,
    expand,
    send,
    rows,
    panel,
    input,
    desktop: () => options.desktop !== false,
    reducedMotion: () => options.reduced === true,
    motionMs: () => 220,
    morphMs: (kind: string) => {
      const table: Record<string, number> = options.desktop === false ? MORPH.phone : MORPH.desk
      const token = table[kind]
      return token === undefined ? Number.NaN : token
    },
    watch: (run) => {
      watcher = run
    },
    onToggle: (next) => toggles.push(next),
  })
  return { form, input, box, line, attach, expand, send, rows, panel: panelState, shape, toggles, watcher: () => watcher }
}

test("the composer is expanded by focus, text, a drag or an upload, and folds when all are gone", () => {
  assert.equal(composerExpanded({ value: "" }, false, false), false)
  assert.equal(composerExpanded({ value: "" }, false, false, false, false, true), true, "focus expands even an empty field")
  assert.equal(composerExpanded({ value: "" }, false, false, false, false, false), false, "blurring an empty field folds it")
  assert.equal(composerExpanded({ value: "" }, true, false), true, "dragging expands even an empty field")
  assert.equal(composerExpanded({ value: "" }, false, true), true, "so does an upload in flight")
  assert.equal(composerExpanded({ value: " " }, false, false), true, "a space is text")
  assert.equal(composerExpanded({ value: " " }, false, false, false, false, false), true, "text keeps it open after blur")
  assert.equal(composerExpanded({ value: "[image:/tmp/a.png]" }, false, false), true, "a pasted image is text to the field")
})

test("the focused class unfolds the empty box and losing it folds it back, while text holds it", () => {
  const ui = harness()
  ui.shape.sync()
  ui.form.classes.add("is-focused")
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  assert.deepEqual(ui.box.flights[0]?.keyframes, [{ height: "64px" }, { height: "98px" }])
  ui.form.classes.delete("is-focused")
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), false)
  ui.input.value = "你"
  ui.shape.sync()
  ui.form.classes.add("is-focused")
  ui.shape.sync()
  ui.form.classes.delete("is-focused")
  assert.equal(ui.shape.sync(), false, "text keeps the box open when focus leaves")
  assert.equal(ui.form.classList.contains("is-expanded"), true)
})

test("the first sync names the resting state and flies nothing", () => {
  const ui = harness()
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), false)
  assert.deepEqual(ui.box.flights, [])
  assert.deepEqual(ui.toggles, [false])
  assert.equal(ui.shape.sync(), false, "nothing to do when nothing changed")
})

test("text arriving grows the box from its measured height and lets the controls travel from where they were", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  assert.deepEqual(ui.box.flights[0]?.keyframes, [{ height: "64px" }, { height: "98px" }])
  assert.deepEqual(ui.box.flights[0]?.options, { duration: 140, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "the first segment (the box's own height) runs on --composer-morph-desk-box and starts at once — --ease-soft, not the native ease")
  assert.deepEqual(ui.attach.flights[0]?.keyframes, [{ transform: "translate(448px, -38px)" }, { transform: "none" }], "the image control starts where the line kept it")
  assert.deepEqual(ui.send.flights[0]?.keyframes, [{ transform: "translate(16px, -38px)" }, { transform: "none" }], "the send control moves down and a little left; its width is the stylesheet's business")
  assert.deepEqual(ui.toggles, [false, true])
})

test("the expand control travels on the image control's own flight, so it cannot jump while the row is still moving", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  assert.deepEqual(ui.expand.flights[0]?.keyframes, [{ transform: "translate(448px, -38px)" }, { transform: "none" }], "it takes off from the row's resting spot, the same shift the image control takes")
  assert.deepEqual(ui.expand.flights[0]?.keyframes, ui.attach.flights[0]?.keyframes, "one start and one end for the two controls, not two journeys")
  assert.equal(ui.expand.flights[0]?.options, ui.attach.flights[0]?.options, "and the very same flight object: one curve, one delay, one duration")
  ui.input.value = ""
  ui.shape.sync()
  assert.deepEqual(ui.expand.flights[1]?.keyframes, [{ transform: "translate(-448px, 38px)" }, { transform: "none" }], "folding back sends it home on the mirrored shift")
  assert.equal(ui.expand.flights[1]?.options, ui.attach.flights[1]?.options, "on the image control's flight again, so the row moves as one")
})

test("a surface with no expand control folds with the controls it does have", () => {
  const classes = new Set<string>()
  const form = {
    classList: {
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) classes.add(name)
        else classes.delete(name)
      },
    },
  }
  const input = { value: "" }
  const attach = node()
  attach.boxOf = (open) => (open ? { left: 12, top: 50 } : { left: 460, top: 12 })
  const shape = createComposerShape({ form, box: node(), line: node(), attach, send: node(), input, desktop: () => true, reducedMotion: () => false })
  shape.sync()
  assert.equal(shape.snapshot().expand, null, "no control is measured where the page drew none")
  input.value = "你"
  assert.equal(shape.sync(), true, "and the fold still runs")
  assert.equal(attach.flights.length, 1, "the image control travels; nothing waits on a missing button")
  shape.release()
})

test("deleting the text folds the box back the same way", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.input.value = ""
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.form.classList.contains("is-expanded"), false)
  assert.deepEqual(ui.box.flights[1]?.keyframes, [{ height: "98px" }, { height: "64px" }])
  assert.deepEqual(ui.attach.flights[1]?.keyframes, [{ transform: "translate(-448px, 38px)" }, { transform: "none" }])
  assert.equal(ui.attach.flights[0]?.cancelled, 1, "a flight still in the air is cancelled before the next one takes off")
})

test("a change that lands while the previous one is still flying measures the shape it is flying into, not the pinned one", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  assert.equal(ui.box.flights.length, 1)
  ui.input.value = ""
  assert.equal(ui.shape.sync(), true)
  assert.equal(ui.box.flights.length, 2)
  assert.deepEqual(ui.box.flights[1]?.keyframes, [{ height: "98px" }, { height: "64px" }], "the target is the natural folded height")
})

test("release cancels every flight in the air", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.shape.release()
  assert.equal(ui.box.flights[0]?.cancelled, 1)
  assert.equal(ui.attach.flights[0]?.cancelled, 1)
  assert.equal(ui.expand.flights[0]?.cancelled, 1)
  assert.equal(ui.send.flights[0]?.cancelled, 1)
})

test("unfolding starts the box at once and holds the controls until it has made room", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  assert.deepEqual(ui.box.flights[0]?.options, { duration: 140, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "the box grows on its own segment before anything moves — --ease-soft, not the native ease")
  assert.deepEqual(ui.attach.flights[0]?.options, { duration: 256, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 140, fill: "backwards" }, "the travel segment starts where the box segment stops — --ease-soft, not the native ease")
  assert.deepEqual(ui.expand.flights[0]?.options, ui.attach.flights[0]?.options, "the expand control rides the travel segment too, not its own clock")
  assert.deepEqual(ui.send.flights[0]?.options, { duration: 256, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 140, fill: "backwards" }, "the send control travels on the same segment as the image control — --ease-soft, not the native ease")
})

test("folding back sends the controls home first and closes the box last", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.input.value = ""
  ui.shape.sync()
  assert.deepEqual(ui.attach.flights[1]?.options, { duration: 256, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "the line's own room is already there, so the controls move at once — --ease-soft, not the native ease")
  assert.deepEqual(ui.send.flights[1]?.options, { duration: 256, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "--ease-soft, not the native ease")
  assert.deepEqual(ui.box.flights[1]?.options, { duration: 140, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 500, fill: "backwards" }, "the label clears first: 256 of travel plus 244 of naming before the box closes — --ease-soft, not the native ease")
})

test("folding back closes the field band on the box's own segment, so the panel above it has no slack", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.input.value = ""
  ui.shape.sync()
  const band = ui.line.flights[0]?.options
  assert.ok(band !== undefined, "the band flies back with the box")
  assert.equal(band.delay, MORPH.desk.travel + MORPH.desk.name, "the band waits out the same 256 of travel and 244 of naming the box waits out")
  assert.equal(band.duration, MORPH.desk.box, "and closes on the box's own 140ms, not before it and not after it")
  assert.deepEqual(band, ui.box.flights[1]?.options, "the two are one segment: a band on its own clock would be a second shape inside the first")
})

test("the band gives up exactly the height the box gives up, and only on the way back", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  assert.equal(ui.line.flights.length, 0, "growing is the box's first segment: the band is not pinned on the way out")
  ui.input.value = ""
  ui.shape.sync()
  assert.deepEqual(ui.line.flights[0]?.keyframes, [{ height: "84px" }, { height: "50px" }], "folding back starts from the height the band was resting at and gives back the pixels the box gives back")
})

test("the rows above the band keep their height, so pinning the band pins the box's own content", () => {
  const ui = harness()
  ui.shape.sync()
  const folded = ui.shape.snapshot()
  ui.input.value = "你"
  ui.shape.sync()
  const open = ui.shape.snapshot()
  assert.notEqual(open.line, folded.line, "the band is what changes height, so pinning it is the whole job")
  assert.equal(open.height - open.line, folded.height - folded.line, "the quiet rows above it are constant, which is why the band's flight and the box's flight are the same difference")
})

test("the band holds its first frame while it waits, like the box it sits in", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.input.value = ""
  ui.shape.sync()
  assert.equal(ui.line.flights[0]?.options.fill, "backwards", "folding back keeps the unfolded band for the whole 500ms wait, so align-content: end has no free space to stack above the panel")
})

test("the phone closes the band on its own 180ms, after its 260 of travel", () => {
  const ui = harness({ desktop: false })
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.input.value = ""
  ui.shape.sync()
  const band = ui.line.flights[0]?.options
  assert.ok(band !== undefined)
  assert.equal(band.delay, MORPH.phone.travel, "the phone has no label segment, so the band waits out the 260 of travel and no more")
  assert.equal(band.duration, MORPH.phone.box, "and closes on the phone's 180, with the box")
  assert.deepEqual(band, ui.box.flights[1]?.options)
})

test("a reader who asked for less motion gets the band in one step as well", () => {
  const ui = harness({ reduced: true })
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  ui.input.value = ""
  ui.shape.sync()
  assert.deepEqual(ui.line.flights, [])
})

test("the band the shape measures is the one the page draws and the store hands over", () => {
  const html = read("src/web/public/index.html")
  const store = read("src/web/public/store.js")
  const shape = read("src/web/public/composer-shape.js")
  assert.match(html, /<div class="composer-line" id="composer-line">/, "index.html puts the id on the field band itself, not on a wrapper")
  assert.match(store, /composerLine: document\.getElementById\("composer-line"\)/, "store.js resolves that band")
  assert.match(shape, /line: els\.composerLine,/, "and the mount hands it to the shape")
  assert.match(shape, /const line = deps\.line\.offsetHeight/, "which measures it beside the box it sits in")
  assert.match(shape, /if \(!expandedNow\) fly\(deps\.line, heights\(before\.line, after\.line\), boxFlight\)/, "and pins it for the fold's wait only, on the segment the box closes on")
})

test("the box holds the frame it flies from while it waits out the segments ahead of it", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  assert.equal(ui.box.flights[0]?.options.fill, "backwards", "the box paints its first frame, so the height it is flying into cannot land before it takes off")
  assert.equal(ui.attach.flights[0]?.options.fill, "backwards", "a control that waits out the box segment holds its old frame instead of taking the new one before it travels")
  assert.equal(ui.send.flights[0]?.options.fill, "backwards")
  ui.input.value = ""
  ui.shape.sync()
  assert.equal(ui.box.flights[1]?.options.fill, "backwards", "folding back holds the unfolded height for the travel and the naming instead of snapping to the CSS shape")
  assert.equal(ui.attach.flights[1]?.options.fill, "backwards", "the controls hold the folded frame they are travelling back to until their turn")
})

test("holding its frame does not move the box's slot in the score at either width", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  const opening = ui.box.flights[0]?.options
  assert.ok(opening?.delay !== undefined)
  assert.equal(opening.delay, 0, "unfolding still starts the box first")
  assert.equal(opening.duration + opening.delay, MORPH.desk.box, "the box's own segment still runs on its own token")
  ui.input.value = ""
  ui.shape.sync()
  const closing = ui.box.flights[1]?.options
  assert.ok(closing?.delay !== undefined)
  assert.equal(closing.delay, MORPH.desk.travel + MORPH.desk.name, "the box still waits out 256 of travel and 244 of naming before it closes")
  assert.equal(closing.fill, "backwards", "and it is that wait that the held frame covers")
  const phone = harness({ desktop: false })
  phone.shape.sync()
  phone.input.value = "你"
  phone.shape.sync()
  phone.input.value = ""
  phone.shape.sync()
  const folded = phone.box.flights[1]?.options
  assert.ok(folded?.delay !== undefined)
  assert.equal(folded.delay, MORPH.phone.travel, "the phone still closes after its 260 of travel, with no label segment to wait for")
  assert.equal(folded.fill, "backwards")
})

test("both travel flights hold the frame they fly from, so neither control takes the unfolded spot before its turn, at either width", () => {
  for (const desktop of [true, false]) {
    const width = desktop ? "desktop" : "phone"
    const ui = harness({ desktop })
    ui.shape.sync()
    ui.input.value = "你"
    ui.shape.sync()
    for (const [name, control] of [
      ["the image control", ui.attach],
      ["the expand control", ui.expand],
      ["the send control", ui.send],
    ] as const) {
      const opening = control.flights[0]?.options
      assert.equal(opening?.fill, "backwards", `${name} paints the spot it rested in on the ${width} while the box grows under it`)
      assert.ok(opening?.delay !== undefined && opening.delay > 0, "and the box segment is a real delay: the travel has not started")
    }
    ui.input.value = ""
    ui.shape.sync()
    for (const control of [ui.attach, ui.expand, ui.send]) {
      assert.equal(control.flights[1]?.options.fill, "backwards", `folding back holds the unfolded frame on the ${width} while the controls travel home`)
    }
  }
})

test("the flight starts from the rectangle the controls were resting in, not from the one autosize has already moved them to", () => {
  const ui = harness()
  ui.shape.sync()
  const resting = ui.shape.snapshot()
  ui.box.heightOf = (open) => (open ? 98 : 84)
  ui.attach.boxOf = (open) => (open ? { left: 12, top: 50 } : { left: 460, top: 2 })
  ui.send.boxOf = (open) => (open ? { left: 492, top: 50 } : { left: 508, top: 2 })
  ui.input.value = "你"
  assert.equal(ui.shape.sync(resting), true)
  assert.deepEqual(ui.box.flights[0]?.keyframes, [{ height: "64px" }, { height: "98px" }], "the box grows from the height it was resting at, not from the taller one the field has already taken")
  assert.deepEqual(ui.attach.flights[0]?.keyframes, [{ transform: "translate(448px, -38px)" }, { transform: "none" }], "and the image control takes off from its resting spot, not from the one the grown field has pushed it to")
  assert.deepEqual(ui.send.flights[0]?.keyframes, [{ transform: "translate(16px, -38px)" }, { transform: "none" }])
})

test("a rectangle measured before the field grew is spent by the one flight it was taken for", () => {
  const ui = harness()
  ui.shape.sync()
  const resting = ui.shape.snapshot()
  ui.attach.boxOf = (open) => (open ? { left: 12, top: 50 } : { left: 460, top: 2 })
  ui.input.value = "你"
  ui.shape.sync(resting)
  ui.input.value = ""
  ui.shape.sync()
  assert.deepEqual(ui.attach.flights[1]?.keyframes, [{ transform: "translate(-448px, 48px)" }, { transform: "none" }], "folding back measures again, so a held rectangle cannot outlive the fold it was taken for")
})

test("the rows counter-pad every box height flight so the timeline scroll height holds still", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  const rowFlight = ui.rows.flights[0]
  assert.deepEqual(rowFlight?.keyframes, [{ paddingBottom: "56px" }, { paddingBottom: "22px" }], "the rows give back exactly the 42px the box gains, on the same keyframes as the box")
  assert.deepEqual(rowFlight?.options, ui.box.flights[0]?.options, "the padding rides the box's own segment and easing, never a second clock")
  assert.equal(ui.rows.style.paddingBottom, "22px", "the resting inline value is the compensated one, so cancellation cannot snap back to the old gap")
  assert.deepEqual(ui.rows.writes, ["376px", "22px"], "a tall guard padding is written before layout is measured, so the browser cannot clamp scrollTop during the un-compensated frame")
})

test("a run panel change refits the rows padding instantly and guards layout before measuring the new box", () => {
  const ui = harness()
  ui.shape.sync()
  const before = ui.shape.snapshot()
  const seen: string[] = []
  ui.box.heightOf = () => {
    seen.push(ui.rows.style.paddingBottom)
    return 34
  }
  assert.equal(ui.shape.refit(before), true)
  assert.deepEqual(ui.box.flights, [], "a panel toggle does not take over the composer box's own shape flight")
  assert.deepEqual(ui.rows.flights, [], "the rows counter-pad in one step, so no fresh animation overlaps a pending stream settle")
  assert.equal(ui.rows.style.paddingBottom, "86px")
  assert.deepEqual(seen, ["376px"], "the new box height is measured only while the guard padding is still holding, never after the clamp-prone resting value")
  assert.equal(ui.rows.writes[0], "376px")
  assert.equal(ui.rows.writes.at(-1), "86px")
})

test("a panel refit during a live shape flight leaves that flight and its rows target untouched", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  const before = ui.shape.snapshot()
  const flightsBefore = ui.box.flights.length
  assert.equal(ui.shape.refit(before), false)
  assert.equal(ui.box.flights.length, flightsBefore)
  assert.ok(ui.box.flights.every((flight) => flight.cancelled === 0), "the closing shape flight is not cancelled by a run panel toggle")
  assert.equal(ui.rows.style.paddingBottom, "22px", "the rows keep the target written by the shape flight")
})

test("a run panel appearing during a live shape flight retargets the box and rows keyframes", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  ui.input.value = ""
  assert.equal(ui.shape.sync(), true)
  const before = ui.shape.snapshot()
  assert.deepEqual(ui.box.flights.at(-1)?.keyframes, [{ height: "98px" }, { height: "64px" }])
  assert.deepEqual(ui.rows.flights.at(-1)?.keyframes, [{ paddingBottom: "22px" }, { paddingBottom: "56px" }])
  ui.panel.height = 28
  assert.equal(ui.shape.refit(before), true)
  assert.deepEqual(ui.box.flights.at(-1)?.keyframes, [{ height: "98px" }, { height: "92px" }], "the box flight ends at the folded height plus the 28px run panel instead of jumping when the flight completes")
  assert.deepEqual(ui.rows.flights.at(-1)?.keyframes, [{ paddingBottom: "22px" }, { paddingBottom: "28px" }], "the rows give back the panel height on the same flight")
  assert.equal(ui.rows.style.paddingBottom, "28px")
  assert.equal(ui.box.flights.at(-1)?.cancelled, 0, "the active box flight keeps running, so the composer transition never restarts")
  assert.equal(ui.rows.flights.at(-1)?.cancelled, 0)
})

test("reduced motion refits the rows padding in one step and flies nothing", () => {
  const ui = harness({ reduced: true })
  ui.shape.sync()
  const before = ui.shape.snapshot()
  ui.box.heightOf = () => 34
  assert.equal(ui.shape.refit(before), true)
  assert.deepEqual(ui.box.flights, [])
  assert.deepEqual(ui.rows.flights, [])
  assert.equal(ui.rows.style.paddingBottom, "86px")
  assert.equal(ui.rows.writes[0], "376px")
})

test("the desktop score runs 140 + 256 + 244 = 640ms in one order", () => {
  const ui = harness()
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  const box = ui.box.flights[0]?.options
  const travel = ui.attach.flights[0]?.options
  assert.ok(box !== undefined && travel !== undefined, "both segments take off")
  assert.equal(box.delay, 0, "the box goes first")
  assert.equal(travel.delay, box.duration, "the controls start exactly where the box stopped")
  assert.equal(box.duration + travel.duration + MORPH.desk.name, 640, "three ordered segments total 640ms")
  ui.input.value = ""
  ui.shape.sync()
  const back = ui.box.flights[1]?.options
  assert.ok(back !== undefined)
  assert.equal(back.delay, MORPH.desk.travel + MORPH.desk.name, "the box waits out the label segment and the travel segment")
  assert.equal(Number(back.delay) + back.duration, 640, "winding back is the same 640ms, in reverse: 244 + 256 + 140")
})

test("a reader who asked for less motion gets the new shape in one step", () => {
  const ui = harness({ reduced: true })
  ui.shape.sync()
  ui.input.value = "你"
  ui.shape.sync()
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  assert.deepEqual(ui.box.flights, [])
  assert.deepEqual(ui.attach.flights, [])
  assert.deepEqual(ui.expand.flights, [], "the expand control does not travel either: it is simply laid out where the row puts it")
})

test("a phone under the desktop breakpoint flies the two segments it has, on the phone tokens", () => {
  const ui = harness({ desktop: false })
  ui.shape.sync()
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  assert.deepEqual(ui.form.classList.contains("is-expanded"), true)
  assert.deepEqual(ui.box.flights[0]?.options, { duration: 180, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "the phone's box token is 180, not the desktop's 140 — --ease-soft, not the native ease")
  assert.deepEqual(ui.attach.flights[0]?.options, { duration: 260, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 180, fill: "backwards" }, "the controls travel on the phone's 260 once the box has made room — --ease-soft, not the native ease")
  assert.deepEqual(ui.send.flights[0]?.options, { duration: 260, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 180, fill: "backwards" }, "--ease-soft, not the native ease")
  const opening = ui.attach.flights[0]?.options
  assert.ok(opening?.delay !== undefined)
  assert.equal(opening.delay + opening.duration, 440, "the phone's two segments total 440ms, with no label segment to wait for")
  ui.input.value = ""
  assert.equal(ui.shape.sync(), true)
  assert.deepEqual(ui.attach.flights[1]?.options, { duration: 260, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "--ease-soft, not the native ease")
  assert.deepEqual(ui.box.flights[1]?.options, { duration: 180, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 260, fill: "backwards" }, "the phone has no label segment, so the box closes at 260 and the score ends at 440 — --ease-soft, not the native ease")
  const closing = ui.box.flights[1]?.options
  assert.ok(closing?.delay !== undefined)
  assert.equal(closing.delay + closing.duration, 440, "winding back is the same 440ms")
})

test("a motion token that cannot be read falls back to a plain duration", () => {
  const form = { classes: new Set<string>(), classList: { contains: () => false, toggle: () => {} } }
  const box = node()
  const input = { value: "" }
  const shape = createComposerShape({ form, box, line: node(), attach: node(), send: node(), input, desktop: () => true, reducedMotion: () => false })
  shape.sync()
  input.value = "你"
  shape.sync()
  assert.deepEqual(box.flights[0]?.options, { duration: 400, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "--ease-soft, not the native ease")
  shape.release()
})

test("an image dragged over the empty field unfolds it too, through the class watcher, and an upload keeps it open", () => {
  const ui = harness()
  ui.shape.sync()
  assert.equal(typeof ui.watcher(), "function")
  ui.form.classList.toggle("is-dragging", true)
  ui.watcher()?.()
  assert.equal(ui.form.classList.contains("is-expanded"), true)
  ui.form.classList.toggle("is-dragging", false)
  ui.form.classList.toggle("is-attaching", true)
  ui.watcher()?.()
  assert.equal(ui.form.classList.contains("is-expanded"), true, "the drop itself does not fold the box")
  ui.form.classList.toggle("is-attached", true)
  ui.form.classList.toggle("is-attaching", false)
  ui.watcher()?.()
  assert.equal(ui.form.classList.contains("is-expanded"), true, "and the chip the upload left keeps it open, with the field still empty")
  ui.form.classList.toggle("is-attached", false)
  ui.shape.sync()
  assert.equal(ui.form.classList.contains("is-expanded"), false, "with nothing held it folds")
})

test("the app feeds the shape from autosize, which every keystroke and every programmatic edit goes through", () => {
  const app = read("src/web/public/app.js")
  const composer = read("src/web/public/composer.js")
  const autosize = composer.slice(composer.indexOf("function autosize() {"), composer.indexOf("function updateComposer() {"))
  assert.match(autosize, /composerShape\.sync\(resting\)/)
  assert.match(autosize, /const resting = composerShape\.snapshot\(\)\s*\n\s*if \(typeof composerShape\.guard === "function"\) composerShape\.guard\(resting, true\)\s*\n\s*input\.style\.overflowY = "hidden"\s*\n\s*input\.style\.height = "auto"/, "the resting rectangle is taken before the guard holds the rows, clears any stale scrollbar, and resizes the field")
  assert.match(app, /const composerShape = mountComposerShape\(els, revealReducedMotion, \{\s*onToggle: scheduleStickToBottom,\s*onResize: \(\) => restickWhileBoxMoves\(state\.stickToBottom === true\)\s*\}\)/, "the timeline re-sticks to the bottom when the composer changes height")
  const attach = composer.slice(composer.indexOf("async function attachFiles(list) {"), composer.indexOf("function pastedImages"))
  assert.match(attach, /classList\.add\("is-attaching"\)/)
  assert.match(attach, /classList\.remove\("is-attaching"\)/, "released after the last upload, failed or not")
})

test("the field unfolds on pointerdown and focus and folds on blur when empty", () => {
  const composer = read("src/web/public/composer.js")
  const shape = read("src/web/public/composer-shape.js")
  const wiring = composer.slice(composer.indexOf("function wireComposerFocus()"), composer.indexOf("function composerKey("))
  assert.match(wiring, /els\.input\.addEventListener\("pointerdown", \(event\) => \{\s*if \(event\.pointerType === "touch"\) return\s*els\.input\.focus\(\)\s*setComposerFocus\(true\)\s*\}\)/, "a pointer press focuses the field and unfolds before any keyboard input, while a touch waits out the tap before the box moves under the finger")
  assert.match(wiring, /els\.input\.addEventListener\("focus", \(\) => setComposerFocus\(true\)\)/, "the touch tap reaches the same unfold on focus")
  assert.match(wiring, /els\.input\.addEventListener\("focus", \(\) => setComposerFocus\(true\)\)/, "keyboard focus unfolds it too")
  assert.match(wiring, /els\.composer\.addEventListener\("focusin", \(\) => setComposerFocus\(true\)\)/, "focus moving to another composer control keeps it open")
  assert.match(wiring, /els\.composer\.addEventListener\("focusout", \(event\) => \{\s*if \(composerHasFocus\(event && event\.relatedTarget\)\) return\s*if \(stopHold\) return\s*setComposerFocus\(false\)\s*\}\)/, "an active stop press keeps the composer open when the field blurs")
  assert.match(composer, /function wireStopHold\(\) \{\s*if \(!els\.stopButton/, "stop presses use an explicit hold instead of stealing keyboard focus")
  assert.match(composer, /els\.stopButton\.addEventListener\("pointerdown", \(\) => \{\s*if \(!\(state\.turn && state\.turn\.running\)\) return\s*if \(!els\.composer\.classList\.contains\("is-focused"\)\) return\s*stopHold = true/, "the hold only arms while an expanded composer is running")
  assert.doesNotMatch(wiring, /els\.stopButton\.focus\(/, "a pointer press does not move keyboard focus onto stop")
  assert.match(composer, /wireComposerFocus\(\)\n\}/, "mounting wires the focus listeners")
  const fn = composer.slice(composer.indexOf("function setComposerFocus("), composer.indexOf("function wireComposerFocus("))
  assert.match(fn, /const resting = composerShape\.snapshot\(\)/, "the resting shape is measured before the class lands")
  assert.match(fn, /classList\.toggle\("is-focused", next\)/, "one class carries the focus state")
  assert.match(fn, /composerShape\.sync\(resting\)/, "the shape flies from the shape it was resting in")
  assert.match(shape, /const COMPOSER_FOCUS_CLASS = "is-focused"/, "the shape reads the same class name")
  assert.match(shape, /deps\.form\.classList\.contains\(COMPOSER_FOCUS_CLASS\)/, "the focus flag joins the unfold inputs")
})

test("mounting wires the browser pieces and reports every toggle to the app", () => {
  const calls: boolean[] = []
  const watchers: Array<() => void> = []
  const classes = new Set<string>()
  const form = {
    classList: {
      contains: (name: string) => classes.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) classes.add(name)
        else classes.delete(name)
      },
      add: (name: string) => classes.add(name),
      remove: (name: string) => classes.delete(name),
    },
  }
  const input = { value: "" }
  const flights: Flight[] = []
  const fake = (height: number) => ({
    offsetHeight: height,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    animate: (keyframes: Array<Record<string, string>>, options: { duration: number; easing: string }) => {
      flights.push({ keyframes, options, cancelled: 0 })
      return { finished: Promise.resolve(), cancel: () => {} }
    },
  })
  const els = { composer: form, composerBox: fake(64), composerLine: fake(40), attach: fake(40), expand: fake(40), send: fake(40), input }
  const globe = globalThis as { window?: unknown; getComputedStyle?: unknown; MutationObserver?: unknown }
  const before = { window: globe.window, getComputedStyle: globe.getComputedStyle, MutationObserver: globe.MutationObserver }
  globe.window = { matchMedia: () => ({ matches: true }) }
  const tokens: Record<string, string> = {
    "--motion-base": "220ms",
    "--composer-morph-desk-box": "140ms",
    "--composer-morph-desk-travel": "256ms",
    "--composer-morph-desk-name": "244ms",
  }
  globe.getComputedStyle = () => ({ getPropertyValue: (name: string) => tokens[name] ?? "" })
  globe.MutationObserver = class {
    run: () => void
    constructor(run: () => void) {
      this.run = run
    }
    observe() {
      watchers.push(this.run)
    }
  }
  try {
    const shape = mountComposerShape(els, () => false, { onToggle: (next) => calls.push(next) })
    assert.deepEqual([...classes], [], "nothing is expanded on mount")
    input.value = "你"
    assert.equal(shape.sync(), true)
    assert.deepEqual(calls, [false, true])
    assert.equal(flights.length, 4, "the mount's desktop gate is the 901px media query, and it is open here")
    assert.deepEqual(flights[0]?.options, { duration: 140, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 0, fill: "backwards" }, "each segment reads its own --composer-morph-* token off the box, not --motion-base — --ease-soft, not the native ease")
    assert.deepEqual(flights[1]?.options, { duration: 256, easing: "cubic-bezier(0.33, 1, 0.68, 1)", delay: 140, fill: "backwards" }, "the travel segment is the desk travel token and waits out the box segment — --ease-soft, not the native ease")
    assert.equal(watchers.length, 1, "the class watcher is installed")
    form.classList.remove("is-dragging")
    input.value = ""
    shape.sync()
    assert.equal(classes.has("is-expanded"), false, "with nothing held and nothing dragged the mount folds it again")
    assert.equal(flights.length, 9, "folding back adds the box, the three travelling controls and the band")
    assert.deepEqual(flights[8]?.keyframes, [{ height: "40px" }, { height: "40px" }], "the mount measures the band it was handed, not a second box")
    assert.deepEqual(flights[8]?.options, flights[4]?.options, "and the band rides the box's segment, so the two close together")
    assert.deepEqual(calls, [false, true, false], "every toggle is reported")
    shape.release()
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete (globe as Record<string, unknown>)[key]
      else (globe as Record<string, unknown>)[key] = value
    }
  }
})

test("the expand control the page draws is the one the shape measures and flies", () => {
  const html = read("src/web/public/index.html")
  const store = read("src/web/public/store.js")
  const shape = read("src/web/public/composer-shape.js")
  assert.match(html, /class="icon-btn btn-expand"\s+id="expand"/, "index.html puts #expand inside the toolbar row the attach control lives in")
  assert.match(store, /expand: document\.getElementById\("expand"\)/, "store.js resolves that button")
  assert.match(shape, /expand: els\.expand,/, "and the mount hands it to the shape beside the attach control")
  assert.match(shape, /expand: deps\.expand \? rect\(deps\.expand\) : null/, "which measures it with the rest of the row")
  assert.match(shape, /if \(deps\.expand && before\.expand && after\.expand\) flights\.push\(\[deps\.expand, before\.expand, after\.expand\]\)/, "and puts it on the same travel list, so it cannot be left out of the flight")
})

test("the compact rules live beside styles.css, linked after it and served without a login", () => {
  const html = read("src/web/public/index.html")
  const styles = html.indexOf('href="/styles.css"')
  const compact = html.indexOf('href="/composer.css"')
  assert.ok(styles >= 0 && compact > styles, "composer.css overrides, so it loads after styles.css")
  assert.match(read("src/server/auth.ts"), /"\/composer\.css",/, "the pairing page must be able to load it")
})

test("the compact state is one line with the toolbar beside the field at every width", () => {
  const css = read("src/web/public/composer.css")
  const { base, media } = splitMedia(css)
  assert.match(base, /\.composer:not\(\.is-expanded\) \.composer-line \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\) auto;\s*align-items: center;/, "the resting band is a grid declared outside every media query, so a 390px page folds on the same rule as the desktop")
  assert.match(base, /\.composer:not\(\.is-expanded\) \.composer-row \{\s*grid-column: 2;\s*grid-row: 1;\s*min-height: 0;/, "the toolbar rides the field's own band at every width")
  assert.doesNotMatch(base, /\.composer:not\(\.is-expanded\) \.btn-send/, "the resting square is the width's own control, so no base rule may size it")
  for (const block of media) {
    assert.doesNotMatch(block.body, /\.composer:not\(\.is-expanded\) \.composer-(?:line|row)/, `@media ${block.query} restacks the resting composer instead of leaving the base rule alone`)
  }
  const wide = media.find((block) => block.query === "(min-width: 621px)")
  assert.ok(wide !== undefined, "composer.css names the desktop register once")
  assert.match(wide.body, /\.composer:not\(\.is-expanded\) \.btn-send \{\s*min-width: 40px;\s*max-width: 40px;/, "the send control rests as the desktop image control's square; the phone keeps the 44px one it already takes")
  assert.match(wide.body, /\.composer \.btn-send \{[^}]*overflow: hidden;[^}]*transition:\s*min-width var\(--composer-morph-desk-name\) var\(--ease-soft\) var\(--composer-morph-none\),[^}]*max-width var\(--composer-morph-desk-name\) var\(--ease-soft\) var\(--composer-morph-none\),[^}]*padding var\(--composer-morph-desk-name\) var\(--ease-soft\) var\(--composer-morph-none\)/, "the label is clipped by the control and the width interpolates on the naming segment of the morph register")
  assert.match(wide.body, /\.composer\.is-expanded \.btn-send \{[^}]*min-width var\(--composer-morph-desk-name\) var\(--ease-soft\) calc\(var\(--composer-morph-desk-box\) \+ var\(--composer-morph-desk-travel\)\)/, "unfolding makes room and travels first, and only then does the label widen")
  assert.doesNotMatch(wide.body, /--motion-base/, "the width is no longer interpolated on the structural register")
  assert.match(read("src/web/public/styles.css"), /@media \(max-width: 620px\) \{[\s\S]*?\.btn-send \{\s*flex-shrink: 0;\s*white-space: nowrap;\s*width: 44px;\s*min-width: 44px;\s*height: 44px;/, "the phone's resting send is the 44px square its own block declares")
  assert.doesNotMatch(css, /\.btn-send-label[^{]*\{[^}]*display: none/, "the label stays in the control and is clipped, never removed")
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.composer \.btn-send \{\s*transition: background var\(--motion-fast\) ease, transform var\(--motion-fast\) ease;/, "below the desktop the control keeps only its hover fade")
  assert.doesNotMatch(css, /\b\d*\.?\d+(?:ms|s)\b/, "every duration is a motion token")
  assert.doesNotMatch(read("src/web/public/styles.css"), /is-expanded/, "the resting shape is a state on top of the base rules, not a rewrite of them")
})

test("the morph's width and padding segments wear --ease-soft, never the native ease", () => {
  const css = read("src/web/public/composer.css")
  const { media } = splitMedia(css)
  const wide = media.find((block) => block.query === "(min-width: 621px)")
  assert.ok(wide !== undefined, "composer.css names the desktop register once")
  assert.doesNotMatch(wide.body, /--composer-morph-desk-name\) ease /, "no width or padding segment runs on the native ease any more")
  assert.match(wide.body, /transition:\s*min-width var\(--composer-morph-desk-name\) var\(--ease-soft\) var\(--composer-morph-none\),/, "the resting control's min-width interpolates on --ease-soft")
  assert.match(wide.body, /min-width var\(--composer-morph-desk-name\) var\(--ease-soft\) calc\(var\(--composer-morph-desk-box\) \+ var\(--composer-morph-desk-travel\)\)/, "the unfolding control waits its turn on the same curve")
  assert.equal(wide.body.match(/var\(--ease-soft\)/g)?.length, 6, "three width-and-padding segments on each of the two send rules")
  const declared = read("src/web/public/styles.css").match(/:root \{[^}]*\}/)?.[0] ?? ""
  assert.match(declared, /(?:^|\s)--ease-soft: cubic-bezier\(0\.33, 1, 0\.68, 1\);/, "the curve is a :root token, so the sheet and the WAAPI flights name one value")
})

test("the hover feedback around the morph keeps the native ease it had", () => {
  const css = read("src/web/public/composer.css")
  const { base, media } = splitMedia(css)
  assert.match(base, /\.toast \{[^}]*transition: opacity var\(--motion-fast\) ease;/, "the toast is a --motion-fast fade, not a morph segment")
  assert.match(base, /\.toast-entry \{[^}]*transition: opacity var\(--motion-fast\) ease;/, "so is the toast entry's fade")
  const wide = media.find((block) => block.query === "(min-width: 621px)")
  assert.ok(wide !== undefined, "composer.css names the desktop register once")
  assert.equal(wide.body.match(/background var\(--motion-fast\) ease var\(--composer-morph-none\)/g)?.length, 2, "both send rules keep the native ease on the hover background")
  assert.equal(wide.body.match(/transform var\(--motion-fast\) ease var\(--composer-morph-none\)/g)?.length, 2, "and on the hover transform")
  const phone = media.find((block) => block.query === "(max-width: 900px)")
  assert.ok(phone !== undefined, "composer.css closes with the phone's block")
  assert.match(phone.body, /transition: background var\(--motion-fast\) ease, transform var\(--motion-fast\) ease;/, "the phone's fade keeps the native ease too")
})

test("the field's own height is driven by the shape layer on the composer field token", () => {
  const styles = read("src/web/public/styles.css")
  const field = styles.match(/\.composer-input \{[^}]*\}/)?.[0] ?? ""
  assert.doesNotMatch(field, /transition:\s*height/, "no CSS height transition can race the WAAPI field flight")
  const shape = read("src/web/public/composer-shape.js")
  assert.match(shape, /fieldMs: \(\) => motionTokenMs\(els\.composerBox, "--composer-morph-field"\)/, "the shape layer reads the composer field duration token")
  assert.match(shape, /if \(deps\.reducedMotion\(\)/, "reduced motion is checked before the field flight starts")
  const reduced = splitMedia(styles).media.find((block) => block.query === "(prefers-reduced-motion: reduce)")
  assert.ok(reduced !== undefined, "styles.css carries the motion off switch")
  assert.match(reduced.body, /transition-duration: 0s !important;/, "the off switch still turns CSS transitions off")
})

function fieldNode(): any {
  const fake: any = {
    flights: [] as any[],
    style: {},
    value: "",
    animate(keyframes: Array<Record<string, string>>, options: any) {
      const flight: any = { keyframes, options, cancelled: 0 }
      let reject: (error: unknown) => void = () => {}
      const finished = new Promise((resolve, fail) => {
        reject = fail
        void resolve
      })
      const animation: any = {
        currentTime: 0,
        playState: "running",
        finished,
        effect: {
          setKeyframes(next: Array<Record<string, string>>) {
            flight.keyframes = next
          },
        },
        cancel() {
          flight.cancelled += 1
          animation.playState = "idle"
          try {
            reject(new Error("cancelled"))
          } catch {}
        },
      }
      flight.animation = animation
      fake.flights.push(flight)
      return animation
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }),
  }
  return fake
}

function fieldHarness(options: { reduced?: boolean; maxInput?: string | null } = {}) {
  const form = {
    classes: new Set<string>(),
    classList: {
      contains: (name: string) => form.classes.has(name),
      toggle: (name: string, force: boolean) => {
        if (force) form.classes.add(name)
        else form.classes.delete(name)
      },
    },
  }
  const input = fieldNode()
  input.style.height = "38px"
  const fieldHeight = { value: 38 }
  input.getBoundingClientRect = () => ({ left: 0, top: 0, height: fieldHeight.value })
  const expanded = () => form.classes.has("is-expanded")
  const box = fieldNode()
  Object.defineProperty(box, "offsetHeight", {
    get: () => (expanded() ? 106 : 66) + (fieldHeight.value - 38),
  })
  const line = fieldNode()
  Object.defineProperty(line, "offsetHeight", {
    get: () => (expanded() ? 90 : 50) + (fieldHeight.value - 38),
  })
  const attach = fieldNode()
  const expand = fieldNode()
  const send = fieldNode()
  const rows = fieldNode()
  let rowPad = 56
  Object.defineProperty(rows, "style", {
    value: {
      get paddingBottom() {
        return `${rowPad}px`
      },
      set paddingBottom(value: string) {
        rowPad = Number.parseFloat(value)
      },
    },
  })
  Object.defineProperty(rows, "scrollHeight", { get: () => 1000 })
  const panel = { offsetHeight: 0 }
  const resizes: boolean[] = []
  const toggles: boolean[] = []
  let watcher: (() => void) | null = null
  const shape = createComposerShape({
    form: form as any,
    box,
    line,
    attach,
    expand,
    send,
    rows,
    panel,
    input,
    desktop: () => true,
    reducedMotion: () => options.reduced === true,
    motionMs: () => 220,
    morphMs: (kind: string) => (MORPH.desk as Record<string, number | undefined>)[kind] ?? 0,
    fieldMs: () => 400,
    watch: (run: () => void) => {
      watcher = run
    },
    onToggle: (next: boolean) => toggles.push(next),
    onResize: () => resizes.push(true),
  })
  const resizeField = (nextHeight: number) => {
    const before = shape.snapshot()
    shape.guard(before, true)
    const heldPad = rows.style.paddingBottom
    fieldHeight.value = nextHeight
    input.style.height = `${nextHeight}px`
    const changed = shape.sync(before)
    return { before, changed, heldPad }
  }
  return { form, input, box, line, rows, shape, fieldHeight, resizes, toggles, mutate: resizeField, rowPad: () => rowPad, watcher: () => watcher }
}

test("a field height change runs a linear flight on the field and restores the guarded rows pad", () => {
  const ui = fieldHarness()
  ui.form.classes.add("is-focused")
  ui.shape.sync()
  const { heldPad, changed } = ui.mutate(64.8)
  assert.equal(Number.parseFloat(heldPad) > 100, true, "the guard holds a large pad while the field's inline height is rewritten")
  assert.equal(changed, true)
  assert.equal(ui.rows.style.paddingBottom, "56px", "the guard is released once the field flight owns the layout")
  assert.equal(ui.shape.guardHeld, false)
  assert.equal(ui.resizes.length, 1, "the composer hook runs so the timeline can follow the height change")
  assert.equal(ui.input.flights.length, 1)
  assert.deepEqual(ui.input.flights[0]?.keyframes, [{ height: "38px" }, { height: "64.8px" }])
  assert.deepEqual(ui.input.flights[0]?.options, { duration: 120, easing: "linear", fill: "backwards" })
  assert.equal(ui.shape.sync(), false, "a resting field does not start a second flight")
  assert.equal(ui.input.flights.length, 1)
})

test("a moving box retargets its own flight with the field delta and syncs the field flight", () => {
  const ui = fieldHarness()
  ui.shape.sync()
  ui.form.classes.add("is-focused")
  ui.input.value = "你"
  assert.equal(ui.shape.sync(), true)
  assert.deepEqual(ui.box.flights[0]?.keyframes, [{ height: "66px" }, { height: "106px" }])
  const { changed } = ui.mutate(64.8)
  assert.equal(changed, true)
  assert.deepEqual(ui.box.flights[0]?.keyframes, [{ height: "66px" }, { height: "132.8px" }], "the box's flight target grows with the field while it is still in the air")
  assert.equal(ui.input.flights.length, 1)
  assert.equal(ui.input.flights[0]?.options, ui.box.flights[0]?.options, "the field rides the box's own flight clock instead of a second animation")
  assert.deepEqual(ui.rows.flights[0]?.keyframes, [{ paddingBottom: "56px" }, { paddingBottom: "0px" }], "the rows compensation retargets with the box")
  const before = ui.shape.snapshot()
  ui.shape.guard(before, true)
  assert.equal(ui.input.flights[0]?.cancelled, 1, "a new measurement cancels a field flight that would otherwise poison scrollHeight")
})

test("reduced motion snaps the field height without a flight and releases the guard", () => {
  const ui = fieldHarness({ reduced: true })
  ui.form.classes.add("is-focused")
  ui.shape.sync()
  const { changed } = ui.mutate(64.8)
  assert.equal(changed, true)
  assert.equal(ui.input.flights.length, 0)
  assert.equal(ui.rows.style.paddingBottom, "56px")
  assert.equal(ui.resizes.length, 1)
})

test("a wide field flight clamps to the field token, stays linear, and overrides the resting max-height cap", () => {
  const previous = (globalThis as any).getComputedStyle
  let ui = fieldHarness({ maxInput: "100px" })
  ;(globalThis as any).getComputedStyle = (node: any) => ({
    paddingBottom: node === ui.rows ? `${ui.rowPad()}px` : "0px",
    maxHeight: node === ui.input ? "100px" : "none",
  })
  try {
    ui.form.classes.add("is-focused")
    ui.form.classes.add("is-wide")
    ui.shape.sync()
    const { changed } = ui.mutate(396)
    assert.equal(changed, true)
    const flight = ui.input.flights[0]
    assert.equal(flight?.options.duration, 398, "the 358px jump runs just under the 400ms field token, not a fixed snap")
    assert.equal(flight?.options.easing, "linear")
    assert.deepEqual(flight?.keyframes, [{ height: "38px", maxHeight: "396px" }, { height: "396px", maxHeight: "396px" }], "keyframes lift the cap for the wide field so the animation cannot be clamped mid-flight")
    assert.equal(ui.rows.style.paddingBottom, "56px")
  } finally {
    if (previous === undefined) delete (globalThis as any).getComputedStyle
    else (globalThis as any).getComputedStyle = previous
  }
})
