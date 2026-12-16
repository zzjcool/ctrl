import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { test } from "node:test"
import type { ExtensionAPI, ProviderConfig, ToolResultEvent } from "@earendil-works/pi-coding-agent"
import {
  BASH_RESULT_MAX_CHARS,
  BASH_RESULT_OUTPUT_DIR,
  truncateBashToolResult,
} from "../../src/runtime/bash-result-truncation.ts"
import { createPiFocusSessionFactory } from "../../src/runtime/focus-session.ts"
import { createFocusPiResources, resolveFocusPiConfig } from "../../src/runtime/pi-config.ts"
import { createCtrlProviderExtension } from "../../src/runtime/pi-provider-extension.ts"
import { rmTreeSync } from "../support/scratch.ts"

function bashEvent(text: string, extra: Record<string, unknown> = {}): ToolResultEvent {
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId: "call-1",
    input: { command: "printf test" },
    content: [{ type: "text", text }],
    details: undefined,
    isError: false,
    ...extra,
  } as unknown as ToolResultEvent
}

function largeOutput(): string {
  const lines = ["HEAD-MARKER"]
  for (let index = 0; index < 1600; index += 1) {
    lines.push(`line ${index} ${"x".repeat(24)}`)
  }
  lines.push("TAIL-MARKER")
  return lines.join("\n")
}

function markerPath(text: string): string {
  const match = /完整输出已写到 (.+?)，用 read\/tail 查看/u.exec(text)
  assert.ok(match !== null, `truncation marker in ${text.slice(0, 200)}`)
  return match[1] ?? ""
}

test("small bash output and non-bash tools stay untouched", () => {
  assert.equal(truncateBashToolResult(bashEvent("short output")), undefined)
  const readEvent = { ...bashEvent("y".repeat(30_000)), toolName: "read" } as unknown as ToolResultEvent
  assert.equal(truncateBashToolResult(readEvent), undefined)
})

test("large bash output keeps head and tail, names the full output file, and preserves details", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-bash-truncate-"))
  try {
    const full = largeOutput()
    const structured = { output: full, truncated: false, exit_code: 0, wall_time_seconds: 0.1 }
    const patch = truncateBashToolResult(
      bashEvent(full, { structuredContent: structured, details: { truncation: undefined } }),
      { outputDir: dir },
    )
    assert.ok(patch !== undefined)
    const clipped = (patch.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n")
    assert.ok(clipped.length <= BASH_RESULT_MAX_CHARS, `clipped length ${clipped.length}`)
    assert.ok(clipped.startsWith("HEAD-MARKER"), "head kept")
    assert.ok(clipped.endsWith("TAIL-MARKER"), "tail kept")
    assert.match(clipped, new RegExp(`bash 输出 ${full.length} 字符已截断`, "u"))
    assert.match(clipped, /中间省略 \d+ 字符/u)
    assert.match(clipped, /，用 read\/tail 查看\]/u)
    const file = markerPath(clipped)
    assert.ok(file.startsWith(dir))
    assert.equal(existsSync(file), true)
    assert.equal(readFileSync(file, "utf8"), full)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.deepEqual(patch.structuredContent, structured)
  } finally {
    rmTreeSync(dir)
  }
})

test("an existing full output file path from pi is reused instead of writing another copy", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-bash-existing-"))
  try {
    const full = largeOutput()
    const existing = path.join(dir, "already-saved.log")
    writeFileSync(existing, full)
    const patch = truncateBashToolResult(
      bashEvent(full, { details: { fullOutputPath: existing } }),
      { outputDir: path.join(dir, "unused") },
    )
    assert.ok(patch !== undefined)
    const clipped = (patch.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n")
    assert.equal(markerPath(clipped), existing)
    assert.equal(existsSync(path.join(dir, "unused")), false)
  } finally {
    rmTreeSync(dir)
  }
})

test("the ctrl provider extension registers the bash truncation tool_result hook", () => {
  const handlers = new Map<string, Array<(event: ToolResultEvent) => unknown>>()
  const piApi = {
    on(event: string, handler: (event: ToolResultEvent) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => undefined
    },
    registerProvider(_id: string, _config: ProviderConfig) {},
  } as unknown as ExtensionAPI
  createCtrlProviderExtension("/tmp/ctrl-pi-truncation-missing-agent-dir")(piApi)
  const registered = handlers.get("tool_result") ?? []
  assert.equal(registered.length, 1)
  const full = largeOutput()
  const patch = registered[0]?.(bashEvent(full)) as { content: Array<{ type: string; text?: string }> } | undefined
  assert.ok(patch !== undefined)
  const clipped = patch.content.map((block) => block.text ?? "").join("\n")
  assert.match(clipped, /bash 输出 \d+ 字符已截断/u)
  const file = markerPath(clipped)
  assert.ok(existsSync(file))
  unlinkSync(file)
})

test("a real focus session truncates bash output through the pi tool_result pipeline", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ctrl-bash-focus-pipeline-"))
  try {
    mkdirSync(path.join(root, ".pi", "agent"), { recursive: true })
    writeFileSync(path.join(root, ".pi", "agent", "settings.json"), JSON.stringify({ defaultModel: "probe/none" }))
    const cwd = path.join(root, "work")
    mkdirSync(cwd, { recursive: true })
    const config = resolveFocusPiConfig({ homeDir: root, env: {} })
    const resources = createFocusPiResources(config)
    try {
      const backend = await createPiFocusSessionFactory().create({
        spec: { focusId: "foc-trunc", title: "trunc", goal: "hook", cwd, sessionDir: path.join(root, "sessions") },
        config,
        resources,
        restored: false,
      })
      try {
        const session = (backend as unknown as {
          session: { agent: { afterToolCall?: (context: unknown, parent?: string) => unknown } }
        }).session
        const hook = session.agent.afterToolCall
        assert.ok(typeof hook === "function")
        const full = largeOutput()
        const result = (await hook(
          {
            toolCall: { id: "t1", name: "bash" },
            args: { command: "printf test" },
            result: { content: [{ type: "text", text: full }], details: {} },
            isError: false,
          },
          undefined,
        )) as { content?: Array<{ type: string; text?: string }> } | undefined
        const text = (result?.content ?? []).map((block) => block.text ?? "").join("\n")
        assert.match(text, /bash 输出 \d+ 字符已截断/u)
        const file = markerPath(text)
        assert.ok(existsSync(file))
        unlinkSync(file)
      } finally {
        await backend.dispose()
      }
    } finally {
      await resources.dispose()
    }
  } finally {
    rmTreeSync(root)
  }
})
