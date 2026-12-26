import assert from "node:assert/strict"
import { test } from "node:test"

const g = globalThis as any
g.document = { getElementById: () => null, hidden: false }
g.window = { setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms), clearTimeout: (id: any) => clearTimeout(id) }
const store = (await import(new URL("../../src/web/public/store.js", import.meta.url).href)) as Record<string, any>
const progress = (await import(new URL("../../src/web/public/reading-progress.js", import.meta.url).href)) as Record<string, any>

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function node(seq: number, top: number, height: number, kind = "row-agent") {
  const classes = ["row", kind]
  return {
    dataset: { seq: String(seq), type: "user_message" },
    isConnected: true,
    classList: { contains: (name: string) => classes.includes(name) },
    textContent: `row ${seq}`,
    getBoundingClientRect: () => ({ top, bottom: top + height, height }),
  }
}

function optimistic(top: number) {
  const classes = ["row", "row-user", "row-optimistic"]
  return {
    dataset: {},
    isConnected: true,
    classList: { contains: (name: string) => classes.includes(name) },
    getBoundingClientRect: () => ({ top, bottom: top + 40, height: 40 }),
  }
}

function install(rows: any[], box = { top: 0, bottom: 500 }) {
  const timeline = {
    scrollTop: 100,
    getBoundingClientRect: () => box,
  }
  const rowsEl = {
    children: rows,
    querySelectorAll: (selector: string) => {
      if (selector === ".row") return rows
      if (selector === ".row-optimistic") return rows.filter((row) => row.classList.contains("row-optimistic"))
      return []
    },
  }
  store.els.timeline = timeline
  store.els.rows = rowsEl
  store.els.jumpPill = null
  store.state.auth = { locked: false }
  store.state.stickToBottom = false
  store.state.pendingNewCount = 0
  store.state.since = 0
  return { timeline, rowsEl }
}

function setup(rows: any[], seen = 10) {
  install(rows)
  const advances: number[] = []
  progress.resetReadingProgress(seen)
  progress.configureReadingProgress({ canRead: () => true, onAdvance: (seq: number) => advances.push(seq) })
  return advances
}

test("reading progress needs half-row visibility, dwell and contiguous order", async () => {
  const rows = [
    node(11, 350, 100),
    node(12, 455, 100),
    node(13, 600, 100),
  ]
  rows[0]!.getBoundingClientRect = () => ({ top: 380, bottom: 480, height: 100 })
  rows[1]!.getBoundingClientRect = () => ({ top: 455, bottom: 555, height: 100 })
  const advances = setup(rows)
  store.state.since = 14
  progress.evaluateReadingProgress()
  assert.equal(store.state.pendingNewCount, 3, "refresh counts all rendered rows beyond seen")
  await sleep(190)
  assert.deepEqual(advances, [11], "a readable next row advances after dwell")
  assert.equal(store.state.pendingNewCount, 2, "count drops by one row")
  assert.equal(progress.readingProgressSeen(), 11)
  progress.evaluateReadingProgress()
  await sleep(190)
  assert.deepEqual(advances, [11], "45% visible row 12 is below the 50% threshold")
  rows[1]!.getBoundingClientRect = () => ({ top: 390, bottom: 490, height: 100 })
  progress.evaluateReadingProgress()
  await sleep(190)
  assert.deepEqual(advances, [11, 12], "row 12 advances once it is readable and dwelled")
  assert.equal(store.state.pendingNewCount, 1)
  rows[2]!.getBoundingClientRect = () => ({ top: 400, bottom: 500, height: 100 })
  progress.evaluateReadingProgress()
  await sleep(190)
  assert.deepEqual(advances, [11, 12, 13], "each row advances in sequence")
  assert.equal(store.state.pendingNewCount, 0)
  progress.pauseReadingProgress()
})

test("fast movement, hidden/offline gating and later holes never confirm unread rows", async () => {
  const rows = [
    node(11, 380, 100),
    node(12, 480, 20),
    node(13, 510, 100),
  ]
  rows[0]!.getBoundingClientRect = () => ({ top: 300, bottom: 400, height: 100 })
  rows[1]!.getBoundingClientRect = () => ({ top: 300, bottom: 320, height: 20 })
  const advances = setup(rows, 10)
  store.state.since = 14
  progress.evaluateReadingProgress()
  store.state.since = 14
  const timeline = store.els.timeline
  timeline.scrollTop = 460
  rows[0]!.getBoundingClientRect = () => ({ top: 120, bottom: 220, height: 100 })
  timeline.scrollTop = 760
  progress.evaluateReadingProgress()
  await sleep(190)
  assert.deepEqual(advances, [], "fast scroll resets the dwell candidate")
  const blocked = setup([node(11, 380, 100), node(12, 440, 100), node(13, 400, 100)], 10)
  const gated = install([node(11, 380, 100), node(12, 440, 100), node(13, 400, 100)])
  progress.resetReadingProgress(10)
  let allowed = false
  const seenAdvances: number[] = []
  progress.configureReadingProgress({ canRead: () => allowed, onAdvance: (seq: number) => seenAdvances.push(seq) })
  store.state.since = 14
  progress.evaluateReadingProgress()
  await sleep(190)
  assert.deepEqual(seenAdvances, [], "canRead false freezes progress")
  allowed = true
  progress.evaluateReadingProgress()
  await sleep(190)
  assert.deepEqual(seenAdvances, [11], "only the next contiguous row advances even when row 13 is also visible")
  assert.equal(store.state.pendingNewCount, 2)
  progress.pauseReadingProgress()
  assert.ok(gated && blocked)
})

test("last rendered row covers merged trailing event seq and optimistic rows add one", async () => {
  const rows = [node(11, 380, 100), node(12, 390, 100)]
  const advances = setup(rows, 10)
  store.state.since = 13
  const fakeOptimistic = optimistic(420)
  store.els.rows.querySelectorAll = (selector: string) => selector === ".row-optimistic" ? [fakeOptimistic] : rows
  progress.refreshReadingUnreadCount()
  assert.equal(store.state.pendingNewCount, 3, "two persisted plus one optimistic pending placeholder")
  rows.pop()
  rows.pop()
  rows.push(node(11, 380, 100))
  store.els.rows.children = rows
  progress.evaluateReadingProgress()
  await sleep(190)
  assert.deepEqual(advances, [12], "reading the final merged card advances through its trailing event seq")
  assert.equal(progress.readingProgressSeen(), 12)
  assert.equal(store.state.pendingNewCount, 1, "only the optimistic placeholder remains unread")
  progress.pauseReadingProgress()
})
