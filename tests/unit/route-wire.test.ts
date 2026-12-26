import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleSlice, moduleText, webDir } from "./app-source.ts"
import { readFileSync } from "node:fs"
import path from "node:path"

const html = readFileSync(path.join(webDir, "index.html"), "utf8")
const app = moduleText("app.js")
const router = moduleText("router.js")
const work = moduleText("work.js")

function bootBody(): string {
  const start = app.indexOf("async function boot()")
  assert.ok(start > 0, "app.js still boots from one async function")
  const end = app.indexOf("void boot()", start)
  assert.ok(end > start, "boot() is still followed by the one call")
  return app.slice(start, end)
}

test("every move of the navigation writes the address once, from the same state", () => {
  const openWork = moduleSlice("work.js", "export function openWork(", "export function closeWork(")
  const closeWork = moduleSlice("work.js", "export function closeWork(", "export function openFocusRow(")
  const openDetail = moduleSlice("work.js", "export function openDetail(", "export function closeDetail(")
  const closeDetail = moduleSlice("work.js", "export function closeDetail(", "function backOut(")
  for (const [name, body] of [
    ["openWork", openWork],
    ["closeWork", closeWork],
    ["openDetail", openDetail],
    ["closeDetail", closeDetail],
  ] as const) {
    assert.match(body, /settleAddress\(\)/, `${name} reflects the view into the address bar`)
  }
  assert.match(openDetail, /detailKey = /, "the detail's id is what the address carries, not its painted title")
  assert.match(closeDetail, /detailKey = ""/, "leaving a detail drops its id")
})

test("a move inside a move stays one history entry", () => {
  const openWork = moduleSlice("work.js", "export function openWork(", "export function closeWork(")
  const closeWork = moduleSlice("work.js", "export function closeWork(", "export function openFocusRow(")
  const openDetail = moduleSlice("work.js", "export function openDetail(", "export function closeDetail(")
  assert.match(openWork, /whileHeld\(\(\) => closeDetail\(\)\)/, "switching pages closes the old detail without writing it")
  assert.match(closeWork, /whileHeld\(\(\) => closeDetail\(\)\)/, "closing the panel does not write the half-closed state")
  assert.match(openDetail, /whileHeld\(\(\) => closeDetail\(\)\)/, "opening another detail does not write the list first")
})

test("the address is only written when no outer move is still in flight", () => {
  const settle = moduleSlice("work.js", "export function settleAddress(", "export function routeNote(")
  assert.match(settle, /if \(addressHolds > 0\) return/, "a held address waits for the move that holds it")
  assert.match(settle, /history\.replaceState/, "a replay replaces instead of growing the stack")
  assert.match(settle, /history\.pushState/, "a reader's own move pushes one entry")
  const hold = moduleSlice("work.js", "export function holdAddress(", "function addressBase(")
  assert.match(hold, /addressHolds -= 1/, "every release gives the hold back exactly once")
})

test("a deep link only resumes after the gate is open, so unlocking cannot lose the target", () => {
  const boot = bootBody()
  const locked = boot.indexOf("if (state.auth.locked) {")
  const gateReturn = boot.indexOf("renderAuth()\n    return", locked)
  const wire = boot.indexOf("wireAddress()")
  const apply = boot.indexOf("void applyAddress()")
  assert.ok(locked > 0, "boot still branches on the lock")
  assert.ok(gateReturn > locked, "the locked branch leaves boot before any data or address work")
  assert.ok(wire > gateReturn, "the address listeners are installed only on the unlocked path")
  assert.ok(apply > wire, "the first address replay also runs only on the unlocked path")
  assert.match(router, /async function applyAddress\(hash\) \{\n  if \(state\.auth\.locked\) return false/, "a late lock cannot rewrite the address under the gate")
})

test("back and forward drive the same one replay, not a second navigation path", () => {
  assert.match(router, /const replay = \(\) => void applyAddress\(\)/, "one replay handler serves both address events")
  assert.match(router, /addEventListener\("popstate", replay\)/, "popstate stays an address source")
  assert.match(router, /addEventListener\("hashchange", replay\)/, "hashchange stays an address source")
  assert.equal((router.match(/const replay = \(\) => void applyAddress\(\)/g) ?? []).length, 1, "both events share one replay entry")
  assert.match(router, /return parseHash\(typeof location === "undefined" \? "" : location\.hash\)/, "the address is read in one place")
  assert.match(work, /import \{ formatHash \} from "\.\/route\.js"/, "work.js writes what route.js formats")
  assert.match(router, /import \{ legacyHash, parseHash \} from "\.\/route\.js"/, "the router reads what route.js parses and redirects")
  assert.match(app, /import \{ applyAddress, wireAddress \} from "\.\/router\.js"/, "app.js only starts the router")
})

test("a duplicate address event within one window replays once on the same hash and history depth", () => {
  const apply = moduleSlice("router.js", "export async function applyAddress(", "export function wireAddress(")
  assert.match(moduleText("router.js"), /const REPLAY_DEDUPE_MS = 1200/, "the dedupe window is explicit")
  assert.match(moduleText("router.js"), /let lastReplay = \{ key: "", at: 0 \}/, "the last replay is remembered across both listeners")
  assert.match(moduleText("router.js"), /function claimReplay\(key, route, now = Date\.now\(\)\)/, "one gate claims each replay")
  assert.match(moduleText("router.js"), /replayInFlight\.has\(key\)/, "a concurrent replay of the same key returns immediately")
  assert.match(apply, /const depth = adoptHistory\(\)/, "the history depth is adopted before the key is built")
  assert.match(apply, /replaceLegacy\(redirect\)/, "the legacy redirect runs before the replay key is built")
  assert.match(apply, /const replay = replayKey\(target, depth\)/, "the key carries the redirected target hash and the adopted depth")
  assert.match(apply, /if \(!claimReplay\(replay, route\)\) return false/, "the duplicate call exits before opening a detail")
  assert.match(moduleText("router.js"), /export function replayKey\(hash, depth\)/, "the key builder is testable on its own")
})

test("an old worker address redirects in place before the replay reads the route", () => {
  const apply = moduleSlice("router.js", "export async function applyAddress(", "export function wireAddress(")
  assert.match(apply, /const redirect = legacyHash\(wanted\)/, "the router asks route.js what the old name redirects to")
  assert.match(moduleText("router.js"), /function replaceLegacy\(target\)[\s\S]*?location\.replace\(target\)/, "the redirect replaces the entry")
  assert.match(apply, /replaceLegacy\(redirect\)/, "the replay sends the old address through that redirect")
  assert.match(moduleText("route.js"), /const LEGACY_HASH_PAGES = \{ agent: "focus", worker: "focus" \}/, "the old agent and worker page names are legacy aliases")
})

test("a replay of the same address cannot multiply history entries", () => {
  const apply = moduleSlice("router.js", "export async function applyAddress(", "export function wireAddress(")
  assert.match(apply, /settleAddress\(\{ replace: true \}\)/, "every replay normalises instead of pushing")
  assert.doesNotMatch(apply, /pushState/, "the router never pushes on its own")
})

test("an id that no longer exists falls back to its list with one line, never a blank page", () => {
  const apply = moduleSlice("router.js", "export async function applyAddress(", "export function wireAddress(")
  assert.match(apply, /openWork\(route\.page === "job" \? "focus" : route\.page\)/, "the fallback closes the detail and reopens the list")
  assert.match(apply, /routeNote\(route\.page === "job" \? ADDRESS_JOB_GONE : route\.page === "triggers" \? ADDRESS_TRIGGER_GONE : route\.page === "machines" \? ADDRESS_MACHINE_GONE : ADDRESS_FOCUS_GONE\)/, "the fallback says one line about the missing id")
  assert.match(apply, /if \(route\.page === "focus" && state\.focusError\)/, "a fetch failure is not read as a deleted id")
  assert.match(apply, /settleAddress\(\{ replace: true \}\)/, "the fallback normalises the address instead of leaving a dead link")
  const note = moduleSlice("work.js", "export function routeNote(", "function whileHeld(")
  assert.match(note, /node\.hidden = !mine/, "only the page in front shows the line")
  for (const id of ["focus-note"]) {
    assert.match(html, new RegExp(`<p class="panel-note" id="${id}" role="status" hidden></p>`), `#${id} is the one-line slot`)
  }
})

test("a detail reports whether it really opened, so the address can tell the truth", () => {
  const detailSource = moduleText("focus-detail.js")
  const focus = detailSource.slice(detailSource.indexOf("export function openFocusDetail("))
  assert.match(focus, /if \(wanted === ""\) return false/)
  assert.match(focus, /if \(item === null\) return false/, "an id nobody has fetched yet is not reported as opened")
  assert.match(focus, /return opened/)
  assert.doesNotMatch(focus, /acknowledgeOnOpen|ackFocusItem|\/ack/u, "opening a detail never acknowledges the delivery")
  const job = moduleSlice("job-detail.js", "export function openJobDetail(", "const continueSend")
  assert.match(job, /return refreshJobDetail\(\)/, "a job detail hands back its first read")
  assert.match(job, /if \(jobId === ""\) return false/)
})

test("the address never adds a second navigation surface", () => {
  assert.equal((html.match(/role="dialog"/g) ?? []).length, 3, "only the unlock gate, preview and onboarding are dialogs")
  assert.doesNotMatch(moduleText("route.js") + moduleText("router.js") + work, /role="dialog"|createOverlay|aria-modal|z-index/, "routing never mounts a surface of its own")
  assert.doesNotMatch(moduleSlice("router.js", "export async function applyAddress(", "export function wireAddress("), /createOverlay|aria-modal/, "a replay only drives the navigation that already exists")
  const pages = (html.match(/data-work-page="/g) ?? []).length
  const rows = (html.match(/data-work-open="/g) ?? []).length
  assert.equal(pages, 9, "nine pages, one per address")
  assert.equal(rows, 8, "eight nav rows: focus, roles, machines, capabilities, triggers, memory, observe and settings")
})
