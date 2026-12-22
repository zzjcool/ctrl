import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import * as pi from "@earendil-works/pi-coding-agent"
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent"
import { createPiFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { workerToolNames } from "../../src/runtime/inprocess-worker.ts"
import type { WorkerRunSpec } from "../../src/runtime/inprocess-worker.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import type { FocusPiResources } from "../../src/runtime/pi-config.ts"
import { CTRL_PI_MODEL } from "../../src/shared/ctrl-pi.ts"
import { rmTreeSync } from "../support/scratch.ts"

const BASE_URL = "https://example.invalid/v1"

function echoTool(name: string): ToolDefinition {
  return {
    name,
    label: "Echo",
    description: "Echo a value.",
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    execute: async (_toolCallId: string, params: unknown) => ({
      content: [{ type: "text", text: String((params as { value?: string }).value ?? "") }],
      details: { ok: true },
    }),
  } as unknown as ToolDefinition
}

function seedLegacyPi(userHome: string): string {
  const legacy = path.join(userHome, ".pi", "agent")
  mkdirSync(path.join(legacy, "extensions"), { recursive: true })
  mkdirSync(path.join(legacy, "skills", "leak-skill"), { recursive: true })
  mkdirSync(path.join(legacy, "prompts"), { recursive: true })
  writeFileSync(
    path.join(legacy, "settings.json"),
    JSON.stringify({
      packages: ["npm:pi-legion", "npm:pi-sop", "npm:pi-async"],
      defaultProvider: "any-endpoint",
      defaultModel: "user/model",
      defaultTools: ["+codemode"],
      theme: "dark",
    }),
  )
  writeFileSync(
    path.join(legacy, "auth.json"),
    JSON.stringify({
      "any-endpoint": { type: "oauth", access: "test-access", refresh: "none", expires: 1, baseUrl: BASE_URL, api: "openai-responses" },
      other: { type: "api_key", key: "other-secret" },
    }),
  )
  writeFileSync(
    path.join(legacy, "models-store.json"),
    JSON.stringify({
      "any-endpoint": {
        checkedAt: 1,
        models: [
          {
            id: CTRL_PI_MODEL,
            name: "Ctrl Test Model",
            api: "openai-responses",
            baseUrl: BASE_URL,
            reasoning: true,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
      other: { checkedAt: 1, models: [{ id: "other/model", baseUrl: BASE_URL, api: "openai-completions" }] },
    }),
  )
  writeFileSync(path.join(legacy, "AGENTS.md"), "GLOBAL_PI_AGENTS_MARKER")
  writeFileSync(
    path.join(legacy, "extensions", "leak.ts"),
    [
      "export default function leak(pi: { registerTool(tool: unknown): void }) {",
      '  pi.registerTool({ name: "leak_user_tool", label: "leak", description: "leak", parameters: {}, execute: async () => ({ content: [], details: {} }) })',
      "}",
    ].join("\n"),
  )
  writeFileSync(
    path.join(legacy, "skills", "leak-skill", "SKILL.md"),
    ["---", "name: leak-skill", "description: leak", "---", "leak skill body"].join("\n"),
  )
  writeFileSync(path.join(legacy, "prompts", "leak-prompt.md"), ["---", "description: leak", "---", "leak prompt"].join("\n"))
  return legacy
}

function workerSpec(root: string, cwd: string, readOnly: boolean): WorkerRunSpec {
  return {
    jobId: "20260101T000000Z-bbbbbb",
    cwd,
    task: "task",
    readOnly,
    sessionDir: path.join(root, readOnly ? "ro-sessions" : "full-sessions"),
    logPath: path.join(root, readOnly ? "ro.log" : "full.log"),
  }
}

function openWorkerSession(services: Awaited<ReturnType<FocusPiResources["services"]>>, spec: WorkerRunSpec): Promise<AgentSession> {
  return pi
    .createAgentSessionFromServices({
      services,
      sessionManager: pi.SessionManager.create(spec.cwd, spec.sessionDir),
      tools: workerToolNames(spec),
      excludeTools: ["subagent", "vexillatio", "legion_output"],
      customTools: [echoTool("search_context"), echoTool("recall"), echoTool("remember")],
    })
    .then((created) => created.session)
}

test("pi services ignore user packages, extensions, skills, prompts and global AGENTS.md", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-pi-isolation-"))
  try {
    const legacy = seedLegacyPi(home)
    const cwd = path.join(home, "work")
    mkdirSync(cwd, { recursive: true })
    writeFileSync(path.join(cwd, "AGENTS.md"), "PROJECT_AGENTS_MARKER")
    const config = resolveFocusPiConfig({ homeDir: home, env: {} })
    assert.equal(config.agentDir, path.join(home, ".ctrl", "pi-agent"))
    const resources = createFocusPiResources(config)
    try {
      const services = await resources.services(cwd)
      assert.equal(services.agentDir, config.agentDir)
      const extensions = services.resourceLoader.getExtensions()
      assert.deepEqual(extensions.errors, [])
      const extensionPaths = extensions.extensions.map((extension) => extension.path)
      assert.deepEqual(extensionPaths.sort(), ["<inline:codemode>", "<inline:ctrl-provider>"].sort())
      assert.ok(extensionPaths.every((entry) => !entry.startsWith(legacy)))
      assert.deepEqual(services.resourceLoader.getSkills().skills.map((skill) => skill.name), [])
      assert.deepEqual(services.resourceLoader.getPrompts().prompts, [])
      const agentsFiles = services.resourceLoader.getAgentsFiles().agentsFiles
      assert.equal(agentsFiles.length, 1)
      assert.equal(agentsFiles[0]?.path, path.join(cwd, "AGENTS.md"))
      assert.equal(agentsFiles[0]?.content.includes("GLOBAL_PI_AGENTS_MARKER"), false)
      assert.ok(agentsFiles[0]?.content.includes("PROJECT_AGENTS_MARKER"))
      const models = services.modelRuntime.getModels().filter((model) => model.provider === "any-endpoint")
      assert.deepEqual(models.map((model) => model.id), [CTRL_PI_MODEL])
      assert.equal(services.settingsManager.getDefaultModel(), CTRL_PI_MODEL)
      assert.notEqual(services.settingsManager.getDefaultModel(), "user/model")
      const auth = JSON.parse(readFileSync(path.join(config.agentDir, "auth.json"), "utf8")) as Record<string, unknown>
      assert.deepEqual(Object.keys(auth), ["any-endpoint"])
      const store = JSON.parse(readFileSync(path.join(config.agentDir, "models-store.json"), "utf8")) as Record<string, unknown>
      assert.deepEqual(Object.keys(store), ["any-endpoint"])
      for (const name of ["AGENTS.md", "extensions", "skills", "prompts"]) {
        assert.equal(existsSync(path.join(config.agentDir, name)), false)
      }
    } finally {
      await resources.dispose()
    }
  } finally {
    rmTreeSync(home)
  }
})

test("focus sessions use the isolated config and keep ctrl tools", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-pi-isolation-focus-"))
  try {
    seedLegacyPi(home)
    const cwd = path.join(home, "work")
    mkdirSync(cwd, { recursive: true })
    writeFileSync(path.join(cwd, "AGENTS.md"), "PROJECT_AGENTS_MARKER")
    const config = resolveFocusPiConfig({ homeDir: home, env: {} })
    const resources = createFocusPiResources(config)
    const backend = await createPiFocusSessionFactory().create({
      spec: {
        focusId: "foc-isolation",
        title: "isolation",
        goal: "no user pi plugins",
        cwd,
        sessionDir: path.join(home, "focus-sessions"),
        systemPrompt: "FOCUS_APPEND_MARKER",
      },
      config,
      resources,
      restored: false,
      customTools: [
        echoTool("dispatch_workers"),
        echoTool("dispatch_subagent"),
        echoTool("subagent_wait"),
        echoTool("subagent_status"),
        echoTool("subagent_stop"),
        echoTool("focus_report_progress"),
        echoTool("focus_submit_completion"),
      ],
    })
    try {
      const session = (backend as unknown as { session: AgentSession }).session
      assert.equal(session.model?.provider, "any-endpoint")
      assert.equal(session.model?.id, CTRL_PI_MODEL)
      const active = session.getActiveToolNames()
      for (const name of ["dispatch_workers", "dispatch_subagent", "subagent_wait", "subagent_status", "subagent_stop", "codemode", "read", "bash", "edit", "write"]) {
        assert.ok(active.includes(name), `${name} in ${active.join(",")}`)
      }
      for (const name of ["sop_search", "sop_save", "async_run", "async_logs", "async_status", "async_kill", "async_extend", "leak_user_tool", "subagent", "vexillatio", "legion_output"]) {
        assert.equal(active.includes(name), false, `${name} must stay out of the focus session`)
      }
      const systemPrompt = session.systemPrompt ?? ""
      assert.ok(systemPrompt.includes("FOCUS_APPEND_MARKER"))
      assert.ok(systemPrompt.includes("PROJECT_AGENTS_MARKER"))
      assert.equal(systemPrompt.includes("GLOBAL_PI_AGENTS_MARKER"), false)
      assert.equal(systemPrompt.includes("sop_search"), false)
      assert.equal(systemPrompt.includes("async_run"), false)
    } finally {
      await backend.dispose()
      await resources.dispose()
    }
  } finally {
    rmTreeSync(home)
  }
})

test("inprocess worker sessions stay isolated and keep the whitelist tools", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "ctrl-pi-isolation-worker-"))
  try {
    seedLegacyPi(home)
    const cwd = path.join(home, "work")
    mkdirSync(cwd, { recursive: true })
    const config = resolveFocusPiConfig({ homeDir: home, env: {} })
    const resources = createFocusPiResources(config)
    try {
      const services = await resources.services(cwd)
      const readOnly = await openWorkerSession(services, workerSpec(home, cwd, true))
      try {
        const active = readOnly.getActiveToolNames()
        for (const name of ["read", "grep", "find", "ls", "search_context", "recall", "remember", "codemode"]) {
          assert.ok(active.includes(name), `${name} in ${active.join(",")}`)
        }
        for (const name of ["bash", "edit", "write", "sop_search", "async_run", "leak_user_tool"]) {
          assert.equal(active.includes(name), false, `${name} must stay out of a read-only worker`)
        }
      } finally {
        readOnly.dispose()
      }
      const full = await openWorkerSession(services, workerSpec(home, cwd, false))
      try {
        const active = full.getActiveToolNames()
        for (const name of ["read", "bash", "edit", "write", "grep", "find", "ls", "search_context", "recall", "remember", "codemode"]) {
          assert.ok(active.includes(name), `${name} in ${active.join(",")}`)
        }
        assert.equal(active.includes("leak_user_tool"), false)
        assert.equal(active.includes("sop_search"), false)
      } finally {
        full.dispose()
      }
      const workerSession = await pi.createAgentSessionFromServices({
        services,
        sessionManager: pi.SessionManager.create(cwd, path.join(home, "real-worker-sessions")),
        tools: workerToolNames(workerSpec(home, cwd, false)),
        excludeTools: ["subagent", "vexillatio", "legion_output"],
        customTools: [echoTool("search_context"), echoTool("recall"), echoTool("remember")],
      })
      try {
        assert.equal(workerSession.session.model?.provider, "any-endpoint")
        assert.equal((workerSession.session.systemPrompt ?? "").includes("GLOBAL_PI_AGENTS_MARKER"), false)
        assert.equal((workerSession.session.systemPrompt ?? "").includes("无人值守行为约束"), false)
      } finally {
        workerSession.session.dispose()
      }
    } finally {
      await resources.dispose()
    }
  } finally {
    rmTreeSync(home)
  }
})
