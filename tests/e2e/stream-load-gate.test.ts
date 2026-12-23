import assert from "node:assert/strict"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { closeChrome, connect, freePort, sleep, spawnChrome, waitForSocket, type Devtools } from "../support/cdp-page.ts"
import { rmTree } from "../support/scratch.ts"

const FONT_DELAY_MS = 3_500

interface ProbeState {
  loadAt: number
  bootAt: number
  sources: Array<{ url: string; at: number; readyState: string }>
}

async function evaluate<T>(devtools: Devtools, sessionId: string, expression: string): Promise<T> {
  const reply = await devtools.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId)
  if (reply.exceptionDetails !== undefined) throw new Error(`page evaluation failed: ${expression}`)
  return (reply.result as { value?: T } | undefined)?.value as T
}

function activeStreams(running: RunningServer): number {
  const streams = running.ctx.streams as { stats?: () => { active?: number } } | undefined
  return streams?.stats?.().active ?? 0
}

test("the SSE stream opens only after window load so WebKit main-frame progress can finish", { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ctrl-load-gate-root-"))
  const workspace = await mkdtemp(path.join(tmpdir(), "ctrl-load-gate-work-"))
  const profile = await mkdtemp(path.join(tmpdir(), "ctrl-load-gate-chrome-"))
  let chrome: ReturnType<typeof spawnChrome> | null = null
  let running: RunningServer | null = null
  let devtools: Devtools | null = null
  try {
    running = await startServer({
      root,
      agent: "load-gate-e2e",
      workspace,
      port: 0,
      host: "127.0.0.1",
      dream: false,
      scheduler: { enabled: false },
    })
    const cdpPort = await freePort()
    chrome = spawnChrome(profile, cdpPort)
    devtools = await connect(await waitForSocket(cdpPort))
    const created = await devtools.send("Target.createTarget", { url: "about:blank" })
    const targetId = String(created.targetId ?? "")
    const attached = await devtools.send("Target.attachToTarget", { targetId, flatten: true })
    const sessionId = String(attached.sessionId ?? "")
    await devtools.send("Runtime.enable", {}, sessionId)
    await devtools.send("Page.enable", {}, sessionId)
    const probe = `(() => {
      const state = window.__loadGateProbe = { loadAt: 0, bootAt: 0, sources: [] }
      const Native = window.EventSource
      function WrappedEventSource(url) {
        const source = new Native(url)
        state.sources.push({ url: String(url), at: performance.now(), readyState: document.readyState })
        return source
      }
      WrappedEventSource.prototype = Native.prototype
      window.EventSource = WrappedEventSource
      window.addEventListener("load", () => { state.loadAt = performance.now() })
      setInterval(() => {
        const timeline = document.getElementById("timeline")
        if (state.bootAt === 0 && timeline && !timeline.classList.contains("is-booting")) state.bootAt = performance.now()
      }, 25)
    })()`
    await devtools.send("Page.addScriptToEvaluateOnNewDocument", { source: probe }, sessionId)
    await devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*geist-sans-400.woff2*", requestStage: "Request" }] }, sessionId)
    devtools.on("Fetch.requestPaused", (params, eventSessionId) => {
      if (eventSessionId !== sessionId) return
      const requestId = String(params.requestId ?? "")
      setTimeout(() => void devtools?.send("Fetch.continueRequest", { requestId }, sessionId).catch(() => undefined), FONT_DELAY_MS)
    })
    await devtools.send("Page.navigate", { url: `http://127.0.0.1:${running.port}/` }, sessionId)
    const deadline = Date.now() + 25_000
    let state: ProbeState = { loadAt: 0, bootAt: 0, sources: [] }
    while (Date.now() < deadline) {
      try {
        state = await evaluate<ProbeState>(devtools, sessionId, "window.__loadGateProbe")
      } catch {}
      if (state.loadAt > 0 && state.sources.length > 0) break
      await sleep(100)
    }
    assert.equal(state.loadAt > 0, true, "window load completes after the delayed font")
    assert.equal(state.bootAt > 0, true, "the app boots while the load event is still pending")
    assert.equal(state.bootAt + 2_500 < state.loadAt, true, `the slow load outlasts the first poll schedule (boot ${state.bootAt.toFixed(1)}, load ${state.loadAt.toFixed(1)})`)
    const first = state.sources.find((entry) => entry.url.includes("/api/v1/stream"))
    assert.ok(first, "the main SSE stream opens after load")
    assert.equal(first.at >= state.loadAt, true, `the stream opens after load (${first.at.toFixed(1)} >= ${state.loadAt.toFixed(1)})`)
    assert.equal(first.readyState, "complete", "the stream is requested only after the document is complete")
    const streamDeadline = Date.now() + 8_000
    while (Date.now() < streamDeadline && activeStreams(running) < 1) await sleep(50)
    assert.equal(activeStreams(running) >= 1, true, "the live stream reaches the server after load")
  } finally {
    if (devtools) devtools.close()
    if (chrome) await closeChrome(chrome)
    if (running) await running.close()
    await rmTree(root)
    await rmTree(workspace)
    await rmTree(profile)
  }
})
