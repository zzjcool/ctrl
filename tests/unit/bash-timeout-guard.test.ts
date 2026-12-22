import assert from "node:assert/strict"
import { test } from "node:test"
import type { ExtensionAPI, ProviderConfig, ToolCallEvent } from "@earendil-works/pi-coding-agent"
import {
  DEFAULT_BASH_TIMEOUT_SECONDS,
  MAX_BASH_TIMEOUT_SECONDS,
  createCtrlProviderExtension,
  enforceBashTimeoutGuard,
} from "../../src/runtime/pi-provider-extension.ts"

function bashCall(input: Record<string, unknown>): ToolCallEvent {
  return {
    type: "tool_call",
    toolName: "bash",
    toolCallId: "call-1",
    input,
  } as unknown as ToolCallEvent
}

function readCall(input: Record<string, unknown>): ToolCallEvent {
  return {
    type: "tool_call",
    toolName: "read",
    toolCallId: "call-2",
    input,
  } as unknown as ToolCallEvent
}

test("bash calls without a timeout get the default 600 seconds", () => {
  const event = bashCall({ command: "grep -r foo ." })
  enforceBashTimeoutGuard(event)
  assert.equal(DEFAULT_BASH_TIMEOUT_SECONDS, 600)
  assert.equal(MAX_BASH_TIMEOUT_SECONDS, 600)
  assert.equal((event.input as Record<string, unknown>).timeout, 600)
})

test("explicit bash timeout below the maximum is preserved", () => {
  const event = bashCall({ command: "true", timeout: 60 })
  enforceBashTimeoutGuard(event)
  assert.equal((event.input as Record<string, unknown>).timeout, 60)
})

test("bash timeouts above the maximum or invalid are set to 600 seconds", () => {
  for (const timeout of [1200, Number.NaN, 0, -5, Number.POSITIVE_INFINITY, "60", null]) {
    const event = bashCall({ command: "true", timeout })
    enforceBashTimeoutGuard(event)
    assert.equal(
      (event.input as Record<string, unknown>).timeout,
      600,
      `timeout ${String(timeout)}`,
    )
  }
})

test("non-bash tool calls are not modified", () => {
  const missing = readCall({ path: "README.md" })
  enforceBashTimeoutGuard(missing)
  assert.equal("timeout" in (missing.input as Record<string, unknown>), false)
  const explicit = readCall({ path: "README.md", timeout: 1200 })
  enforceBashTimeoutGuard(explicit)
  assert.equal((explicit.input as Record<string, unknown>).timeout, 1200)
})

test("the ctrl provider extension registers the bash timeout tool_call hook", () => {
  const handlers = new Map<string, Array<(event: unknown) => unknown>>()
  let providerId: string | undefined
  const piApi = {
    on(event: string, handler: (event: unknown) => unknown) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => undefined
    },
    registerProvider(id: string, _config: ProviderConfig) {
      providerId = id
    },
  } as unknown as ExtensionAPI
  createCtrlProviderExtension("/tmp/ctrl-pi-timeout-guard-missing-agent-dir")(piApi)
  const registered = handlers.get("tool_call") ?? []
  assert.equal(registered.length, 1)
  assert.equal(handlers.get("tool_result")?.length, 1)
  assert.equal(handlers.get("context")?.length, 1)
  assert.equal(handlers.get("session_before_compact")?.length, 1)
  assert.ok(providerId !== undefined)
  const event = bashCall({ command: "sleep 1" })
  registered[0]?.(event)
  assert.equal((event.input as Record<string, unknown>).timeout, 600)
})
