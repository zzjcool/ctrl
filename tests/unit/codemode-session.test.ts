import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import * as pi from "@earendil-works/pi-coding-agent"
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { FOCUS_SESSION_TOOLS, createPiFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { workerSystemAppend, workerToolNames } from "../../src/runtime/inprocess-worker.ts"
import type { WorkerRunSpec } from "../../src/runtime/inprocess-worker.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { rmTreeSync } from "../support/scratch.ts"

function isolatedRoot(): { root: string; cwd: string; config: ReturnType<typeof resolveFocusPiConfig> } {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-codemode-"))
  const baseDir = path.join(root, ".pi", "agent")
  mkdirSync(baseDir, { recursive: true })
  writeFileSync(path.join(baseDir, "settings.json"), JSON.stringify({ defaultModel: "probe/none" }))
  const cwd = path.join(root, "work")
  mkdirSync(cwd, { recursive: true })
  return { root, cwd, config: resolveFocusPiConfig({ homeDir: root, env: {} }) }
}

function echoTool(name = "echo_focus"): ToolDefinition {
  return {
    name,
    label: "Echo",
    description: "Echo a text value back.",
    parameters: {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    },
    execute: async (_toolCallId: string, params: unknown) => ({
      content: [{ type: "text", text: `echo:${String((params as { value?: string }).value ?? "")}` }],
      details: { ok: true },
    }),
  } as unknown as ToolDefinition
}

interface SessionProbe {
  messages: unknown[]
  tools: Array<{ name: string; description?: string; execute: (...args: unknown[]) => Promise<unknown> }>
}

function probeOf(session: AgentSession): SessionProbe {
  return (session.agent as unknown as { state: SessionProbe }).state
}

async function runCodemode(session: AgentSession, code: string): Promise<string> {
  const state = probeOf(session)
  state.messages.push({
    role: "assistant",
    content: [{ type: "toolCall", id: "call-1", name: "codemode", arguments: { code } }],
    timestamp: Date.now(),
  })
  const tool = state.tools.find((entry) => entry.name === "codemode")
  assert.ok(tool !== undefined, "codemode is declared to the model")
  const result = (await tool.execute("call-1", { code }, undefined, undefined, undefined)) as {
    content: Array<{ type: string; text?: string }>
  }
  return result.content.map((block) => block.text ?? "").join("\n")
}

function workerSpec(root: string, cwd: string, readOnly: boolean): WorkerRunSpec {
  return {
    jobId: "20260101T000000Z-aaaaaa",
    cwd,
    task: "task",
    readOnly,
    sessionDir: path.join(root, readOnly ? "ro-sessions" : "full-sessions"),
    logPath: path.join(root, readOnly ? "ro.log" : "full.log"),
  }
}

test("a real focus session registers codemode, activates it, and runs scripts against focus tools", async () => {
  const { root, cwd, config } = isolatedRoot()
  const resources = createFocusPiResources(config)
  try {
    const services = await resources.services(cwd)
    const extensions = services.resourceLoader.getExtensions()
    assert.deepEqual(extensions.errors, [])
    assert.ok(
      extensions.extensions.some((extension) => extension.path === "<inline:codemode>"),
      "the codemode extension is registered on the shared focus resources",
    )
    assert.deepEqual([...FOCUS_SESSION_TOOLS], ["+read", "+write", "+edit", "+bash", "+grep", "+find", "+ls", "+codemode"])
    const backend = await createPiFocusSessionFactory().create({
      spec: {
        focusId: "foc-codemode",
        title: "codemode focus",
        goal: "prove codemode is active",
        cwd,
        sessionDir: path.join(root, "focus-sessions"),
      },
      config,
      resources,
      restored: false,
      customTools: [echoTool()],
    })
    try {
      const session = (backend as unknown as { session: AgentSession }).session
      const active = session.getActiveToolNames()
      for (const name of ["read", "write", "edit", "bash", "grep", "find", "ls", "codemode"]) {
        assert.ok(active.includes(name), `${name} in ${active.join(",")}`)
      }
      assert.ok(active.includes("echo_focus"), active.join(","))
      const output = await runCodemode(session, 'const r = await tools.echo_focus({ value: "hi" }); text(r); return "ok"')
      assert.match(output, /Script completed/u)
      assert.match(output, /echo:hi/u)
    } finally {
      await backend.dispose()
    }
  } finally {
    await resources.dispose()
    rmTreeSync(root)
  }
})

test("disposing one session leaves another session's codemode tool declarations intact", async () => {
  const { root, cwd, config } = isolatedRoot()
  const resources = createFocusPiResources(config)
  const factory = createPiFocusSessionFactory()
  const open = (id: string) =>
    factory.create({
      spec: { focusId: id, title: id, goal: "stay isolated", cwd, sessionDir: path.join(root, id) },
      config,
      resources,
      restored: false,
      customTools: [echoTool()],
    })
  try {
    const first = await open("foc-isolation-first")
    const second = await open("foc-isolation-second")
    const firstSession = (first as unknown as { session: AgentSession }).session
    const readDescription = (): string =>
      probeOf(firstSession).tools.find((entry) => entry.name === "read")?.description ?? ""
    assert.match(readDescription(), /Codemode:/u)
    await second.dispose()
    ;(firstSession as unknown as { _setActiveTools(names: string[]): void })._setActiveTools(
      firstSession.getActiveToolNames(),
    )
    assert.match(readDescription(), /Codemode:/u)
    assert.match(readDescription(), /tools\.read\(args\)/u)
    await first.dispose()
  } finally {
    await resources.dispose()
    rmTreeSync(root)
  }
})

test("a real focus session excludes the pi-legion delegation tools while keeping dispatch_* and codemode", async () => {
  const { root, cwd, config } = isolatedRoot()
  const resources = createFocusPiResources(config)
  try {
    const backend = await createPiFocusSessionFactory().create({
      spec: {
        focusId: "foc-delegation",
        title: "delegation guard",
        goal: "keep a single delegation entry",
        cwd,
        sessionDir: path.join(root, "focus-sessions-guard"),
        protocolVersion: 2,
      },
      config,
      resources,
      restored: false,
      customTools: [
        echoTool("subagent"),
        echoTool("vexillatio"),
        echoTool("legion_output"),
        echoTool("dispatch_workers"),
        echoTool("dispatch_subagent"),
        echoTool("subagent_wait"),
      ],
    })
    try {
      const session = (backend as unknown as { session: AgentSession }).session
      const active = session.getActiveToolNames()
      for (const name of ["dispatch_workers", "dispatch_subagent", "subagent_wait", "codemode"]) {
        assert.ok(active.includes(name), `${name} in ${active.join(",")}`)
      }
      for (const name of ["subagent", "vexillatio", "legion_output"]) {
        assert.equal(active.includes(name), false, `${name} must stay out of the focus session`)
      }
      const every = session.getAllTools().map((tool) => tool.name)
      for (const name of ["subagent", "vexillatio", "legion_output"]) {
        assert.equal(every.includes(name), false, `${name} must not even register`)
      }
    } finally {
      await backend.dispose()
    }
  } finally {
    await resources.dispose()
    rmTreeSync(root)
  }
})

test("in-process worker tool lists include codemode and keep the read-only whitelist", async () => {
  const { root, cwd, config } = isolatedRoot()
  const resources = createFocusPiResources(config)
  try {
    const readOnlySpec = workerSpec(root, cwd, true)
    const fullSpec = workerSpec(root, cwd, false)
    assert.deepEqual(workerToolNames(readOnlySpec), ["read", "grep", "find", "ls", "search_context", "recall", "remember", "codemode"])
    assert.ok(workerToolNames(fullSpec).includes("codemode"))
    assert.match(workerSystemAppend(readOnlySpec), /Code Mode/u)
    assert.match(workerSystemAppend(readOnlySpec), /只读侦察/u)
    assert.match(workerSystemAppend(readOnlySpec), /focus 派出的 worker/u)
    assert.match(workerSystemAppend(fullSpec), /Code Mode/u)
    assert.match(workerSystemAppend(fullSpec), /focus 派出的 worker/u)
    assert.match(workerSystemAppend(fullSpec), /未决项/u)
    const services = await resources.services(cwd)
    const open = async (spec: WorkerRunSpec): Promise<AgentSession> =>
      (
        await pi.createAgentSessionFromServices({
          services,
          sessionManager: pi.SessionManager.create(cwd, spec.sessionDir),
          tools: workerToolNames(spec),
          customTools: [echoTool("remember")],
        })
      ).session
    const readOnly = await open(readOnlySpec)
    try {
      const active = readOnly.getActiveToolNames()
      for (const name of ["read", "grep", "find", "ls", "remember", "codemode"]) {
        assert.ok(active.includes(name), `${name} in ${active.join(",")}`)
      }
      for (const name of ["bash", "edit", "write"]) {
        assert.equal(active.includes(name), false, `${name} must stay out of a read-only worker`)
      }
      const output = await runCodemode(readOnly, 'const r = await tools.remember({ value: "ro" }); text(r); return "ok"')
      assert.match(output, /Script completed/u)
      assert.match(output, /echo:ro/u)
    } finally {
      readOnly.dispose()
    }
    const full = await open(fullSpec)
    try {
      const active = full.getActiveToolNames()
      for (const name of ["read", "bash", "edit", "write", "grep", "find", "ls", "remember", "codemode"]) {
        assert.ok(active.includes(name), `${name} in ${active.join(",")}`)
      }
    } finally {
      full.dispose()
    }
  } finally {
    await resources.dispose()
    rmTreeSync(root)
  }
})
