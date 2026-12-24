import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer } from "../../src/server/server.ts"
import { seedFakePiAuth } from "../support/fake-pi-auth.ts"
import { rmTree } from "../support/scratch.ts"
import { startFakeLlm } from "../support/fake-gateway.ts"
import { closeChrome, connect, freePort, openPage, sleep, spawnChrome, waitForSocket } from "../support/cdp-page.ts"

const SNAP = `(() => {
  const rows = Array.from(document.querySelectorAll('#rows .row'))
  return rows.map((row) => ({
    cls: row.className,
    type: row.dataset.type || '',
    seq: row.dataset.seq || '',
    text: (row.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
  }))
})()`

const persisted = (rows: any[]) => rows.filter((row) => row.seq !== "").map((row) => `${row.type}:${row.seq}`)
const seqs = (rows: any[]) => rows.filter((row) => row.seq !== "").map((row) => Number(row.seq))

const send = async (page: any, text: string) => {
  await page.evaluate(`(() => {
    const input = document.getElementById('input')
    input.value = ${JSON.stringify(text)}
    input.dispatchEvent(new InputEvent('input', { bubbles: true }))
    document.getElementById('composer').requestSubmit()
    return true
  })()`)
}

const settled = (page: any): Promise<any[]> => page.evaluate(SNAP)

test("an aborted thinking turn cannot reorder the next live exchange", { timeout: 120_000 }, async () => {
  const llm = await startFakeLlm()
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-order-abort-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-order-abort-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-order-abort-chrome-"))
  const running = await startServer({ root, agent: "tools", workspace, port: 0, host: "127.0.0.1", dream: false, scheduler: { enabled: false }, env: { ...process.env, PI_DURABLE_API_KEY: "test-key", PI_DURABLE_BASE_URL: llm.url, PI_DURABLE_MODEL: "fake-model" } })
  seedFakePiAuth(running.ctx.root, llm.url)
  const port = await freePort()
  const chrome = spawnChrome(profile, port)
  const devtools = await connect(await waitForSocket(port))
  try {
    const page = await openPage(devtools, running.url, { width: 390, height: 844, mobile: true }, "light")
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input'))`, 15_000)
    const deadline = Date.now() + 12_000
    while ((running.ctx.streams?.stats()?.active ?? 0) < 1) {
      if (Date.now() > deadline) throw new Error("no SSE")
      await sleep(50)
    }

    llm.push({ stream: true, reasoning: Array.from({ length: 120 }, (_, index) => `thought${index}`).join(" "), content: "第一轮回答", delayMs: 40 })
    await send(page, "第一条会被中断的消息")
    await page.waitFor(`document.querySelector('.row-thinking') !== null`, 10_000)
    await sleep(1200)
    await fetch(`${running.url}/api/v1/agent/abort`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
    await page.waitFor(`document.getElementById('run-panel').hidden === true && document.querySelector('.row-error') !== null`, 10_000)
    await sleep(400)
    const aborted = await settled(page)
    assert.deepEqual(persisted(aborted), ["user_message:2", "error:3"])
    assert.deepEqual(seqs(aborted), [...seqs(aborted)].sort((left, right) => left - right), "the aborted turn still ends ordered by seq")

    llm.push({ stream: true, reasoning: "第二轮先想想", content: "第二轮回复，用来验证顺序。", delayMs: 60 })
    await send(page, "第二条消息")
    await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('第二轮回复'))`, 25_000)
    await sleep(600)
    const second = await settled(page)
    assert.deepEqual(persisted(second), ["user_message:2", "error:3", "user_message:5", "assistant_message:6"], "the late user line must sit above the reply that followed it")
    assert.deepEqual(seqs(second), [...seqs(second)].sort((left, right) => left - right), "every persisted row is ordered by its event seq")
    assert.ok(second.some((row: any) => row.type === "user_message" && row.seq === "5" && row.text.includes("第二条消息")), "the second user line stays traceable")

    await send(page, "第三条消息")
    await page.waitFor(`document.getElementById('run-panel').hidden === true && Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('(no further script)'))`, 25_000)
    await sleep(600)
    const live = await settled(page)
    assert.deepEqual(persisted(live), ["user_message:2", "error:3", "user_message:5", "assistant_message:6", "user_message:8", "assistant_message:9"])
    assert.deepEqual(seqs(live), [...seqs(live)].sort((left, right) => left - right), "new optimistic sends and replies stay in seq order")

    await page.evaluate(`location.reload()`)
    await page.waitFor(`Boolean(document.getElementById('composer') && document.getElementById('input')) && !document.getElementById('timeline').classList.contains('is-booting')`, 20_000)
    await page.waitFor(`Array.from(document.querySelectorAll('.row-agent:not(.row-partial)')).some((row) => row.textContent.includes('第二轮回复'))`, 15_000)
    await sleep(600)
    const reload = await settled(page)
    assert.deepEqual(persisted(reload), persisted(live), "reload and live stream agree row for row")
    assert.deepEqual(seqs(reload), [...seqs(reload)].sort((left, right) => left - right))
    assert.deepEqual(
      reload.filter((row: any) => row.type !== "").map((row: any) => [row.type, row.seq]),
      [
        ["user_message", "2"],
        ["error", "3"],
        ["user_message", "5"],
        ["assistant_message", "6"],
        ["user_message", "8"],
        ["assistant_message", "9"],
      ],
    )
    await page.close()
  } finally {
    devtools.close()
    await closeChrome(chrome)
    await llm.close()
    await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
