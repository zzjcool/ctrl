import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp, reply, requests, resetRequests, respondWith, tick } from "./app-module.ts"
import type { FakeElement } from "./app-module.ts"

const app = await loadApp()
const refresh = (await import(new URL("../../src/web/public/observe-refresh.js", import.meta.url).href)) as Record<string, any>
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
const storage = (globalThis as unknown as { localStorage: { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void; removeItem: (key: string) => void } }).localStorage

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve()
}

function click(button: FakeElement): void {
  for (const handler of (button.handlers.get("click") ?? []) as Array<(event: unknown) => void>) handler({ target: button })
}

function change(input: FakeElement, value: string): void {
  input.value = value
  for (const handler of (input.handlers.get("change") ?? []) as Array<(event: unknown) => void>) handler({ target: input })
}

function resetRefresh(seconds?: number): void {
  storage.removeItem(refresh.OBSERVE_REFRESH_STORAGE)
  if (seconds !== undefined) storage.setItem(refresh.OBSERVE_REFRESH_STORAGE, String(seconds))
  refresh.loadObserveRefresh()
}

test("the observe top keeps one range group and adds refresh presets before the host card", () => {
  resetRefresh()
  const stack = html.indexOf('<div class="observe-stack">')
  const rangeAt = html.indexOf('id="observe-range"')
  const refreshAt = html.indexOf('id="observe-refresh"')
  const hostCard = html.indexOf('<section class="ui-card observe-host-card">')
  assert.ok(stack > 0 && rangeAt > stack && refreshAt > rangeAt && refreshAt < hostCard, "refresh sits in the same top block right after the range selector")
  assert.equal((html.match(/id="observe-refresh"/g) ?? []).length, 1, "index.html declares the refresh container once")
  assert.match(readFileSync(path.join(repoRoot, "src/web/public/store.js"), "utf8"), /observeRefresh: document\.getElementById\("observe-refresh"\)/)
  const host = node("observe-refresh")
  const buttons = host.querySelectorAll(".observe-range-btn") as FakeElement[]
  assert.deepEqual(buttons.map((button) => button.textContent), ["1 秒", "3 秒", "5 秒", "自定义"])
  assert.equal(host.querySelectorAll(".observe-refresh-label")[0]?.textContent, "刷新")
  assert.equal(refresh.observeRefreshOptions().map((entry: any) => entry.label).join(","), "1 秒,3 秒,5 秒,自定义")
  assert.equal(refresh.observeRefreshSeconds(), 1, "no stored value opens on one second")
  assert.equal(refresh.observeRefreshMs(), 1_000)
  assert.equal(refresh.observeRefreshLabel(), "每 1 秒")
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["true", "false", "false", "false"], "one second is pressed by default")
})

test("picking 3 seconds applies at once, renews the timer, persists and updates the stamp", async () => {
  resetRefresh()
  respondWith((call) => {
    if (call.path === "/api/v1/host") {
      return reply({
        generatedAt: "2026-05-01T06:30:00.000Z",
        sample: {
          at: "2026-05-01T06:30:00.000Z",
          cpu: { percent: 12.5, cores: 8 },
          memory: { usedBytes: 2_147_483_648, totalBytes: 8_589_934_592, percent: 25 },
          network: { rxBytesPerSec: 2_048, txBytesPerSec: 1_024 },
        },
        today: { focus: { done: 7, dropped: 2, active: 3 }, workers: { total: 12, running: 2, succeeded: 9, failed: 1, timeout: 0, killed: 0 } },
      })
    }
    if (call.path.startsWith("/api/v1/metrics/series")) {
      return reply({
        generatedAt: "2026-05-01T06:30:00.000Z",
        range: "today",
        timeZone: "Asia/Shanghai",
        bucket: "5m",
        bucketMs: 300_000,
        from: "2026-04-30T16:00:00.000Z",
        to: "2026-05-01T16:00:00.000Z",
        window: { from: "2026-04-30T16:00:00.000Z", to: "2026-05-01T16:00:00.000Z" },
        buckets: [{ ts: 1777516800000, at: "2026-04-30T16:00:00.000Z", label: "00:00" }],
        series: [],
        counts: { focus: { done: 1, dropped: 0, active: 1 }, workers: { total: 2, running: 0, succeeded: 2, failed: 0, timeout: 0, killed: 0 } },
      })
    }
    return reply({}, 500)
  })
  resetRequests()
  app.startHostLive()
  await settle()
  assert.match(String(node("observe-host-stamp").textContent), /^每 1 秒 · /, "the default stamp names one second")
  const seen: number[] = []
  const off = refresh.onObserveRefreshChange((seconds: number) => seen.push(seconds))
  const buttons = node("observe-refresh").querySelectorAll(".observe-range-btn") as FakeElement[]
  click(buttons[1] as FakeElement)
  await settle()
  assert.equal(refresh.observeRefreshSeconds(), 3)
  assert.equal(refresh.observeRefreshMs(), 3_000)
  assert.equal(refresh.observeRefreshLabel(), "每 3 秒")
  assert.equal(storage.getItem(refresh.OBSERVE_REFRESH_STORAGE), "3", "the choice is stored for the next visit")
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "true", "false", "false"], "three seconds is the only pressed preset")
  assert.deepEqual(seen, [3], "changing the interval notifies the live timers at once")
  assert.match(String(node("observe-host-stamp").textContent), /^每 3 秒 · /, "the stamp says three seconds")
  const afterSwitch = requests.filter((call) => call.path === "/api/v1/host").length
  assert.ok(afterSwitch >= 2, "switching refreshes the live card immediately")
  tick(1_000)
  await settle()
  assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, afterSwitch, "a one second tick no longer fires the host poll")
  tick(2_000)
  await settle()
  assert.equal(requests.filter((call) => call.path === "/api/v1/host").length, afterSwitch + 1, "the timer fires on the new three second cadence")
  off()
  app.stopHostLive()
  resetRefresh()
})

test("custom seconds validate one to sixty, show a prompt and only take effect when valid", () => {
  resetRefresh()
  const seen: number[] = []
  const off = refresh.onObserveRefreshChange((seconds: number) => seen.push(seconds))
  const buttons = node("observe-refresh").querySelectorAll(".observe-range-btn") as FakeElement[]
  click(buttons[3] as FakeElement)
  assert.equal(buttons[3]?.getAttribute("aria-pressed"), "true", "custom is selected")
  const input = node("observe-refresh").querySelector(".observe-refresh-input") as FakeElement
  const error = node("observe-refresh").querySelector(".observe-refresh-error") as FakeElement
  assert.equal(input.getAttribute("min"), "1")
  assert.equal(input.getAttribute("max"), "60")
  assert.equal(node("observe-refresh").querySelectorAll(".observe-refresh-custom")[0]?.hidden, false)
  change(input, "0")
  assert.equal(refresh.observeRefreshSeconds(), 1, "zero is rejected")
  assert.equal(input.value, "0", "the rejected entry stays visible beside its prompt")
  assert.equal(input.getAttribute("aria-invalid"), "true")
  assert.match(String(error.textContent), /1–60/)
  assert.equal(error.hidden, false)
  change(input, "61")
  assert.equal(refresh.observeRefreshSeconds(), 1, "sixty one is rejected")
  change(input, "2.5")
  assert.equal(refresh.observeRefreshSeconds(), 1, "a fraction is rejected")
  assert.equal(storage.getItem(refresh.OBSERVE_REFRESH_STORAGE), null, "invalid input never gets stored")
  assert.deepEqual(seen, [], "invalid input never resets timers")
  change(input, "7")
  assert.equal(refresh.observeRefreshSeconds(), 7, "seven seconds is accepted")
  assert.equal(refresh.observeRefreshMs(), 7_000)
  assert.equal(refresh.observeRefreshLabel(), "每 7 秒")
  assert.equal(storage.getItem(refresh.OBSERVE_REFRESH_STORAGE), "7")
  assert.equal(error.hidden, true, "the prompt clears once the value is valid")
  assert.deepEqual(seen, [7])
  input.value = "9"
  for (const handler of (input.handlers.get("keydown") ?? []) as Array<(event: unknown) => void>) handler({ key: "Enter", preventDefault: () => undefined })
  assert.equal(refresh.observeRefreshSeconds(), 9, "Enter applies the typed custom seconds")
  assert.deepEqual(seen, [7, 9])
  off()
  resetRefresh()
})

test("stored seconds survive reloads, unknown or broken storage falls back to one second", () => {
  resetRefresh(5)
  assert.equal(refresh.loadObserveRefresh(), 5, "a stored five comes back")
  assert.equal(refresh.observeRefreshSeconds(), 5)
  const buttons = node("observe-refresh").querySelectorAll(".observe-range-btn") as FakeElement[]
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "false", "true", "false"], "the preset is restored")
  resetRefresh(12)
  assert.equal(refresh.loadObserveRefresh(), 12)
  assert.equal(refresh.observeRefreshLabel(), "每 12 秒")
  assert.deepEqual(buttons.map((button) => button.getAttribute("aria-pressed")), ["false", "false", "false", "true"], "a stored custom value restores the custom choice")
  assert.equal(node("observe-refresh").querySelectorAll(".observe-refresh-custom")[0]?.hidden, false, "and reveals its input")
  storage.setItem(refresh.OBSERVE_REFRESH_STORAGE, "nope")
  assert.equal(refresh.loadObserveRefresh(), 1, "unreadable storage lands on the default")
  storage.setItem(refresh.OBSERVE_REFRESH_STORAGE, "999")
  assert.equal(refresh.loadObserveRefresh(), 1, "out of range storage lands on the default")
  resetRefresh()
})
