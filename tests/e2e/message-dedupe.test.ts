import assert from "node:assert/strict"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import type { ChildProcess } from "node:child_process"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
import { startFakeLlm, type FakeLlm } from "../support/fake-gateway.ts"
import { closeChrome, connect, consoleErrors, freePort, noOverflow, openPage, sleep, spawnChrome, waitForSocket, type Devtools, type PageContext } from "../support/cdp-page.ts"

const SHOTS = "/tmp/ctrl-dup-message-shots"

const CODE = [
  "/**",
  " * Synthetic failover replica estimate from SKU proxyCount.",
  " */",
  "static int estimate(ServiceConf serviceConf) {",
  "    if (serviceConf == null) {",
  "        return 1;",
  "    }",
  "    return Math.max(1, serviceConf.getProxyCount());",
  "}",
].join("\n")

interface Config {
  locale: "zh-CN" | "en-US"
  scheme: "light" | "dark"
  width: number
  height: number
  mobile: boolean
  dpr: number
  label: string
}

const CONFIGS: Config[] = []
for (const locale of ["zh-CN", "en-US"] as const) {
  for (const scheme of ["light", "dark"] as const) {
    for (const viewport of [
      { width: 1280, height: 900, mobile: false, dpr: 1, name: "desktop" },
      { width: 390, height: 844, mobile: true, dpr: 3, name: "mobile" },
    ]) CONFIGS.push({ locale, scheme, ...viewport, label: `${viewport.name}-${scheme}-${locale}` })
  }
}

let llm: FakeLlm
let running: RunningServer
let devtools: Devtools
let chrome: ChildProcess
let root: string
let workspace: string
let profile: string
const allFacts: Record<string, any> = {}

before(async () => {
  llm = await startFakeLlm()
  root = await mkdtemp(path.join(tmpdir(), "ctrl-dup-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-dup-work-"))
  profile = await mkdtemp(path.join(tmpdir(), "ctrl-dup-chrome-"))
  running = await startServer({ root, agent: "dup-e2e", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false }, env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" } })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  chrome = spawnChrome(profile, port)
  devtools = await connect(await waitForSocket(port))
})

after(async () => {
  await writeFile(path.join(SHOTS, "facts.json"), JSON.stringify(allFacts, null, 2))
  devtools.close()
  await closeChrome(chrome)
  await llm.close()
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
  await rmTree(profile)
})

async function setLocale(page: PageContext, locale: string): Promise<void> {
  const reply = await fetch(`${running.url}/api/v1/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values: { language: locale } }) })
  assert.equal(reply.status, 200, `language setting ${locale} saved`)
  await page.evaluate(`(() => { localStorage.setItem("ctrl-locale", ${JSON.stringify(locale)}); location.reload(); return true })()`)
  await page.waitFor(`Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting')) && document.documentElement.lang === ${JSON.stringify(locale)}`, 25_000)
}

async function pasteAndSend(page: PageContext, code: string, suffix: string): Promise<number> {
  return await page.evaluate<number>(`(() => {
    const input = document.getElementById('input')
    input.focus()
    const data = new DataTransfer()
    data.setData('text/plain', ${JSON.stringify(`\n${code}\n`)})
    input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }))
    input.value = ${JSON.stringify(suffix)}
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    const chips = document.querySelectorAll('#composer-attach .composer-chip-paste').length
    document.getElementById('composer').requestSubmit()
    return chips
  })()`)
}

async function sendPlain(page: PageContext, text: string): Promise<void> {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    document.getElementById('composer').requestSubmit()
    return true
  })()`)
}

async function waitSettled(page: PageContext, marker: string, reply: string): Promise<void> {
  await page.waitFor(`document.getElementById('run-panel')?.hidden === true && Array.from(document.querySelectorAll('#rows .row-user')).some((node) => (node.textContent || '').includes(${JSON.stringify(marker)})) && Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).some((node) => (node.textContent || '').includes(${JSON.stringify(reply)}))`, 25_000)
  await sleep(250)
}

async function facts(page: PageContext, markers: string[]): Promise<Record<string, any>> {
  return await page.evaluate<Record<string, any>>(`(() => {
    const markers = ${JSON.stringify(markers)}
    const rows = Array.from(document.querySelectorAll('#rows .row'))
    const userRows = rows.filter((node) => node.classList.contains('row-user'))
    const agentRows = rows.filter((node) => node.classList.contains('row-agent') && !node.classList.contains('row-partial'))
    const count = (list, marker) => list.filter((node) => (node.textContent || '').includes(marker)).length
    return {
      lang: document.documentElement.lang,
      optimistic: document.querySelectorAll('#rows .row-optimistic').length,
      userCounts: Object.fromEntries(markers.map((marker) => [marker, count(userRows, marker)])),
      agentCounts: Object.fromEntries(markers.map((marker) => [marker, count(agentRows, marker)])),
      userRows: userRows.map((node) => ({
        seq: node.dataset.seq || '',
        clientMessageId: node.dataset.clientMessageId || '',
        hasTime: Boolean(node.querySelector('time.row-time')?.textContent),
        hasQuote: Boolean(node.querySelector('.row-quote-btn')),
        textStart: (node.querySelector('.user-text')?.textContent || '').slice(0, 40),
        text: node.textContent || '',
      })),
      agentRows: agentRows.map((node) => ({ seq: node.dataset.seq || '', text: (node.textContent || '').slice(0, 120) })),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      bodyOverflow: document.body.scrollWidth - document.body.clientWidth,
      runPanelHidden: document.getElementById('run-panel')?.hidden === true,
    }
  })()`)
}

async function reloadReady(page: PageContext, locale: string | null): Promise<void> {
  await page.evaluate(`location.reload(); true`)
  const lang = locale === null ? "" : ` && document.documentElement.lang === ${JSON.stringify(locale)}`
  await page.waitFor(`Boolean(document.getElementById('timeline') && !document.getElementById('timeline').classList.contains('is-booting'))${lang}`, 25_000)
}

test("paste sends stay single across desktop and mobile, light and dark, Chinese and English", { timeout: 240_000 }, async () => {
  for (const config of CONFIGS) {
    const page = await openPage(devtools, running.url, { width: config.width, height: config.height, mobile: config.mobile, dpr: config.dpr }, config.scheme)
    const from = devtools.events.length
    await setLocale(page, config.locale)
    const suffix = `那么这一块是干嘛的 ${config.label}`
    const reply = `reply ${config.label}`
    llm.push({ content: reply })
    const chips = await pasteAndSend(page, CODE, suffix)
    assert.equal(chips, 1, `${config.label}: the long paste collapsed into one paste block`)
    await waitSettled(page, suffix, reply)
    const before = await facts(page, [suffix, reply])
    const row = before.userRows.find((entry: any) => entry.text.includes(suffix))
    assert.equal(before.userCounts[suffix], 1, `${config.label}: one user row after send`)
    assert.equal(before.agentCounts[reply], 1, `${config.label}: one assistant reply`)
    assert.equal(before.optimistic, 0, `${config.label}: no optimistic row is left behind`)
    assert.equal(row?.hasTime, true, `${config.label}: row keeps its clock`)
    assert.equal(row?.hasQuote, true, `${config.label}: row keeps its quote control`)
    assert.ok(String(row?.textStart ?? "").startsWith("›/**"), `${config.label}: the confirmed row starts with the trimmed text`)
    assert.equal(before.docOverflow <= 0 && before.bodyOverflow <= 0, true, `${config.label}: no horizontal overflow`)
    assert.equal(await noOverflow(page), true, `${config.label}: page has no horizontal overflow`)
    assert.deepEqual(consoleErrors(devtools.events, from), [], `${config.label}: no console errors`)
    await page.screenshot(path.join(SHOTS, `${config.label}.png`))
    await reloadReady(page, config.locale)
    await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).some((node) => (node.textContent || '').includes(${JSON.stringify(reply)}))`, 15_000)
    await sleep(250)
    const after = await facts(page, [suffix, reply])
    assert.equal(after.userCounts[suffix], 1, `${config.label}: reload keeps one user row`)
    assert.equal(after.agentCounts[reply], 1, `${config.label}: reload keeps one assistant reply`)
    assert.equal(after.optimistic, 0, `${config.label}: reload has no optimistic row`)
    allFacts[config.label] = { before, after }
    await page.close()
  }
})

test("a retry after a dropped send response stays one user row and one turn", { timeout: 90_000 }, async () => {
  const page = await openPage(devtools, running.url, { width: 1280, height: 900, mobile: false, dpr: 1 }, "light")
  await setLocale(page, "zh-CN")
  const marker = "retry marker"
  const reply = "retry reply"
  llm.push({ content: reply })
  await page.evaluate(`(() => {
    const nativeFetch = window.fetch.bind(window)
    let dropped = false
    window.fetch = async (...args) => {
      const response = await nativeFetch(...args)
      const url = String(args[0] || '')
      const method = String((args[1] && args[1].method) || 'GET').toUpperCase()
      if (!dropped && method === 'POST' && url.includes('/messages')) {
        dropped = true
        throw new TypeError('simulated connection reset after send')
      }
      return response
    }
    return true
  })()`)
  await sendPlain(page, marker)
  await page.waitFor(`document.getElementById('input').value === ${JSON.stringify(marker)} && document.getElementById('send')?.disabled !== true`, 15_000)
  await sleep(120)
  await page.evaluate(`(() => { document.getElementById('composer').requestSubmit(); return true })()`)
  await waitSettled(page, marker, reply)
  await sleep(500)
  const retried = await facts(page, [marker, reply])
  assert.equal(retried.userCounts[marker], 1, "a retry after a dropped POST response renders one user row")
  assert.equal(retried.agentCounts[reply], 1, "a retry never starts a second turn")
  assert.equal(retried.optimistic, 0, "the retry leaves no optimistic row")
  const raw = await fetch(`${running.url}/api/v1/agent/events?since=0&view=conversation`).then((response) => response.json() as Promise<any>)
  const userEvents = raw.events.filter((event: any) => event.type === "user_message" && event.data.text === marker)
  const assistantEvents = raw.events.filter((event: any) => event.type === "assistant_message" && String(event.data.text || "").includes(reply))
  assert.equal(userEvents.length, 1, "the server log holds one user message after the retry")
  assert.equal(assistantEvents.length, 1, "the server log holds one assistant reply after the retry")
  assert.match(String(userEvents[0].data.clientMessageId || ""), /^web-/u, "the confirmed user row carries its client message id")
  await page.screenshot(path.join(SHOTS, "retry-zh-desktop-light.png"))
  await page.close()
})

test("two deliberately identical messages stay two rows after reload", { timeout: 90_000 }, async () => {
  const page = await openPage(devtools, running.url, { width: 390, height: 844, mobile: true, dpr: 3 }, "dark")
  await setLocale(page, "en-US")
  const same = "same on purpose"
  llm.push({ content: "same answer one" })
  await sendPlain(page, same)
  await waitSettled(page, same, "same answer one")
  llm.push({ content: "same answer two" })
  await sendPlain(page, same)
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).some((node) => (node.textContent || '').includes('same answer two'))`, 25_000)
  await sleep(400)
  const once = await facts(page, [same, "same answer one", "same answer two"])
  assert.equal(once.userCounts[same], 2, "two deliberate identical messages render two user rows")
  assert.equal(once.agentCounts["same answer one"], 1)
  assert.equal(once.agentCounts["same answer two"], 1)
  await reloadReady(page, "en-US")
  await page.waitFor(`Array.from(document.querySelectorAll('#rows .row-agent:not(.row-partial)')).some((node) => (node.textContent || '').includes('same answer two'))`, 15_000)
  await sleep(300)
  const twice = await facts(page, [same, "same answer one", "same answer two"])
  assert.equal(twice.userCounts[same], 2, "reload keeps both deliberate identical rows")
  await page.screenshot(path.join(SHOTS, "identical-mobile-dark-en.png"))
  await page.close()
})

test("an offline reconnect and reload replay keeps one row", { timeout: 90_000 }, async () => {
  const page = await openPage(devtools, running.url, { width: 1280, height: 900, mobile: false, dpr: 1 }, "dark")
  await setLocale(page, "en-US")
  const marker = "reconnect marker"
  const reply = "reconnect reply"
  llm.push({ content: reply })
  await sendPlain(page, marker)
  await waitSettled(page, marker, reply)
  await devtools.send("Network.enable", {}, page.sessionId)
  await devtools.send("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 }, page.sessionId)
  await sleep(700)
  await devtools.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, page.sessionId)
  await sleep(1500)
  const reconnected = await facts(page, [marker, reply])
  assert.equal(reconnected.userCounts[marker], 1, "an offline reconnect replay keeps one user row")
  assert.equal(reconnected.agentCounts[reply], 1, "an offline reconnect replay keeps one assistant reply")
  await reloadReady(page, null)
  await sleep(400)
  const reloaded = await facts(page, [marker, reply])
  assert.equal(reloaded.userCounts[marker], 1, "reload after reconnect still shows one user row")
  await page.screenshot(path.join(SHOTS, "reconnect-desktop-dark-en.png"))
  await page.close()
})

