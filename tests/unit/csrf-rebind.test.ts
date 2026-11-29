import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { test } from "node:test"
import { hostHeaderAllowed, hostNamesAllowed, originAllowed, refuseUnsafeRequest, requestHostAllowed } from "../../src/server/http.ts"

function request(headers: Record<string, string>): IncomingMessage {
  return { headers, socket: {} } as unknown as IncomingMessage
}

interface Captured {
  response: ServerResponse
  status: () => number
  body: () => unknown
}

function response(): Captured {
  const state: { status: number; body: unknown; ended: boolean } = { status: 0, body: undefined, ended: false }
  const fake = {
    get writableEnded() {
      return state.ended
    },
    setHeader: () => {},
    writeHead: (code: number) => {
      state.status = code
    },
    end: (chunk?: unknown) => {
      state.ended = true
      state.body = typeof chunk === "string" ? JSON.parse(chunk) : undefined
    },
  }
  return {
    response: fake as unknown as ServerResponse,
    status: () => state.status,
    body: () => state.body,
  }
}

test("a rebinding host is refused even when the origin agrees with it", () => {
  const rebound = request({ host: "evil.example:7333", origin: "http://evil.example:7333" })
  assert.equal(originAllowed(rebound), false, "a DNS name that resolves to the box must not pass the origin check")

  const reply = response()
  assert.equal(refuseUnsafeRequest(rebound, reply.response, "/api/jobs"), true)
  assert.equal(reply.status(), 403)
  assert.deepEqual(reply.body(), { error: "host not allowed" })

  assert.equal(requestHostAllowed(request({ host: "evil.example:7333" })), false, "a rebinding read carries no origin")
  const read = response()
  assert.equal(refuseUnsafeRequest(request({ host: "evil.example:7333" }), read.response, "/api/jobs"), true)
  assert.equal(read.status(), 403)
})

test("loopback, localhost, ip literals and the configured host stay reachable", () => {
  const allowedHosts = hostNamesAllowed([], { CTRL_HOST: "100.115.91.57" } as NodeJS.ProcessEnv)
  const pairs: Array<[string, string]> = [
    ["127.0.0.1:7333", "http://127.0.0.1:7333"],
    ["localhost:7333", "http://localhost:7333"],
    ["192.168.1.5:7333", "http://192.168.1.5:7333"],
    ["100.115.91.57:7333", "http://100.115.91.57:7333"],
    ["[::1]:7333", "http://[::1]:7333"],
    ["[fe80::1]:7333", "http://[fe80::1]:7333"],
  ]
  for (const [host, origin] of pairs) {
    assert.equal(originAllowed(request({ host, origin }), allowedHosts), true, `${host} is a same-origin local call`)
    const reply = response()
    assert.equal(refuseUnsafeRequest(request({ host, origin }), reply.response, "/api/jobs", allowedHosts), false)
    assert.equal(reply.status(), 0, `${host} is served normally`)
  }
  assert.equal(hostHeaderAllowed("127.0.0.1:7333", []), true)
  assert.equal(hostHeaderAllowed("[::1]:7333", []), true)
  assert.equal(hostHeaderAllowed("localhost", []), true)
})

test("an explicit host name is allowed only when it is configured", () => {
  assert.equal(hostHeaderAllowed("box.lan:7333", []), false)
  const configured = hostNamesAllowed(["box.lan"], {} as NodeJS.ProcessEnv)
  assert.deepEqual(configured, ["box.lan"])
  assert.equal(hostHeaderAllowed("box.lan:7333", configured), true)
  assert.equal(originAllowed(request({ host: "box.lan:7333", origin: "http://box.lan:7333" }), configured), true)
  assert.equal(originAllowed(request({ host: "evil.example:7333", origin: "http://evil.example:7333" }), configured), false)

  const fromEnv = hostNamesAllowed([undefined], { CTRL_HOST: "ctrl.lan" } as NodeJS.ProcessEnv)
  assert.deepEqual(fromEnv, ["ctrl.lan"], "CTRL_HOST seeds the allow list too")
})

test("a same-origin mismatch on the port is still refused", () => {
  assert.equal(originAllowed(request({ host: "127.0.0.1:7333", origin: "http://127.0.0.1:7334" })), false)
  assert.equal(originAllowed(request({ host: "127.0.0.1:7333", origin: "https://127.0.0.1:7333" })), false)
})
