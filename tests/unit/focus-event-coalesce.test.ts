import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openMemoryDb } from "../../src/memory/db.ts"
import { FakeFocusActorRuntime } from "../../src/ports/fake-focus-actor.ts"
import { EventBus } from "../../src/server/event-bus.ts"
import { FOCUS_EVENT_COALESCE_MS, createServerFocusActors } from "../../src/server/focus-runtime-wiring.ts"
import { rmTreeSync } from "../support/scratch.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("focus actor tool deltas coalesce into a handful of SSE frames and never trigger focus.update", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-focus-coalesce-"))
  const db = openMemoryDb(":memory:")
  const runtime = new FakeFocusActorRuntime()
  const bus = new EventBus()
  const frames: Array<{ topic: string; data: unknown }> = []
  bus.subscribe((frame) => frames.push({ topic: frame.topic, data: frame.data }))
  const service = createServerFocusActors({ db, agentHome: home, workspace: home, runtime, eventBus: bus })
  try {
    const focus = await service.openFocus({ title: "coalesce", goal: "burst", stages: ["计划", "实现"] })
    runtime.setScript(focus.id, async (_focusId, _message, emit) => {
      emit("progress", { phase: "step_start" })
      for (let index = 0; index < 200; index += 1) emit("tool_delta", { delta: `chunk-${index}` })
      for (let index = 0; index < 50; index += 1) emit("text", { delta: "字" })
    })
    const sent = await service.sendMessage({ focusId: focus.id, sender: "main", text: "go" })
    assert.equal(sent.ok, true)
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !frames.some((frame) => frame.topic === "focus.actor.event" && (frame.data as { kind?: string }).kind === "turn_end")) {
      await sleep(20)
    }
    await sleep(FOCUS_EVENT_COALESCE_MS + 80)
    const actorFrames = frames.filter((frame) => frame.topic === "focus.actor.event")
    assert.ok(actorFrames.length > 0, "actor events still reach detail streams")
    assert.ok(actorFrames.length <= 8, `250 actor events must coalesce into a few frames, got ${actorFrames.length}`)
    const updates = frames.filter((frame) => frame.topic === "focus.update")
    assert.equal(updates.some((frame) => (frame.data as { actorEvent?: string }).actorEvent === "tool_delta"), false)
    assert.equal(updates.some((frame) => (frame.data as { actorEvent?: string }).actorEvent === "text"), false)
    assert.ok(updates.some((frame) => (frame.data as { actorEvent?: string }).actorEvent === "turn_end"), "a real focus field change publishes focus.update once")
    assert.ok(updates.length <= 4, `focus.update stays rare, got ${updates.length}`)
  } finally {
    db.close()
    rmTreeSync(home)
  }
})
