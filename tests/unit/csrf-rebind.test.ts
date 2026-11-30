import assert from "node:assert/strict"
import type { IncomingMessage, ServerResponse } from "node:http"
import { hostname as systemHostname } from "node:os"
import { test } from "node:test"
import { hostHeaderAllowed, hostNamesAllowed, localHostIdentity, magicDnsName, originAllowed, refuseUnsafeRequest, requestHostAllowed } from "../../src/server/http.ts"

function request(headers: Record<string, string>): IncomingMessage {
  return { headers, socket: {} } as unknown as IncomingMessage
}

interface Captured {
  response: ServerResponse
  status: () => number
  body: () => Record<string, any>
}

function response(): Captured {
  const state: { status: number; body: Record<string, any> | undefined; ended: boolean } = {
    status: 0,
    body: undefined,
    ended: false,
  }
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
      const raw = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : undefined
      if (raw === undefined || raw === "") state.body = undefined
      else if (raw.startsWith("{")) state.body = JSON.parse(raw)
      else state.body = { text: raw }
    },
  }
  return {
    response: fake as unknown as ServerResponse,
    status: () => state.status,
    body: () => state.body ?? {},
  }
}

test("a rebinding host is refused even when the origin agrees with it", () => {
  const local = localHostIdentity("zzjs-macbook-pro.local")
  const rebound = request({ host: "evil.example:7333", origin: "http://evil.example:7333" })
  assert.equal(originAllowed(rebound, [], local), false, "a DNS name that resolves to the box must not pass the origin check")

  const reply = response()
  assert.equal(refuseUnsafeRequest(rebound, reply.response, "/api/jobs", [], local), true)
  assert.equal(reply.status(), 403)
  assert.equal(reply.body().error, "host not allowed")
  assert.match(String(reply.body().hint), /zzjs-macbook-pro\.local/)

  assert.equal(requestHostAllowed(request({ host: "evil.example:7333" }), [], local), false, "a rebinding read carries no origin")
  const read = response()
  assert.equal(refuseUnsafeRequest(request({ host: "evil.example:7333" }), read.response, "/api/jobs", [], local), true)
  assert.equal(read.status(), 403)
})

test("the identity comes from os.hostname unless the caller injects one", () => {
  assert.equal(hostHeaderAllowed("evil.example:7333"), false, "the default identity never allows a foreign name")
  const hostname = systemHostname()
  if (hostname.trim() === "") return
  assert.equal(hostHeaderAllowed(`${hostname}:7333`), true, "the running machine's own hostname needs no configuration")
  const reply = response()
  assert.equal(refuseUnsafeRequest(request({ host: `${hostname}:7333` }), reply.response, "/api/jobs"), false)
  assert.equal(reply.status(), 0)
})

test("the machine's own name is let in while external names stay out", () => {
  const local = localHostIdentity("zzjs-macbook-pro.local")
  const allowed = [
    "zzjs-macbook-pro.local:7333",
    "zzjs-macbook-pro:7333",
    "zzjs-macbook-pro.tail8b7df7.ts.net:7333",
    "ZZJS-MacBook-Pro.tail8b7df7.ts.net:7333",
    "zzjs-macbook-pro.other.ts.net:7333",
  ]
  for (const host of allowed) {
    assert.equal(hostHeaderAllowed(host, [], local), true, `${host} is this machine's own name`)
    assert.equal(originAllowed(request({ host, origin: `http://${host}` }), [], local), true, `${host} is same-origin`)
    const reply = response()
    assert.equal(refuseUnsafeRequest(request({ host }), reply.response, "/api/jobs", [], local), false, `${host} is served`)
    assert.equal(reply.status(), 0)
  }
  const refused = [
    "evil.example:7333",
    "zzjs-macbook-pro.evil.example:7333",
    "evil-zzjs-macbook-pro.tail8b7df7.ts.net:7333",
    "zzjs-macbook-pro.ts.net:7333",
    "zzjs-macbook-pro.a.b.ts.net:7333",
  ]
  for (const host of refused) {
    assert.equal(hostHeaderAllowed(host, [], local), false, `${host} is not this machine`)
    assert.equal(originAllowed(request({ host, origin: `http://${host}` }), [], local), false, `${host} is not same-origin`)
    const reply = response()
    assert.equal(refuseUnsafeRequest(request({ host }), reply.response, "/api/jobs", [], local), true, `${host} is refused`)
    assert.equal(reply.status(), 403)
    assert.equal(reply.body().error, "host not allowed")
  }
})

test("a page refused for its host says why instead of dumping json", () => {
  const local = localHostIdentity("zzjs-macbook-pro.local")
  const reply = response()
  assert.equal(refuseUnsafeRequest(request({ host: "evil.example:7333" }), reply.response, "/", [], local), true)
  assert.equal(reply.status(), 403)
  assert.match(String(reply.body().text), /does not answer to the host "evil\.example:7333"/)
})

test("the local identity covers the short name, the .local name and any tailnet", () => {
  assert.deepEqual(localHostIdentity("zzjs-macbook-pro.local"), {
    short: "zzjs-macbook-pro",
    names: ["zzjs-macbook-pro.local", "zzjs-macbook-pro"],
  })
  assert.deepEqual(localHostIdentity("Box.Local."), { short: "box", names: ["box.local", "box"] })
  assert.deepEqual(localHostIdentity("  box  "), { short: "box", names: ["box", "box.local"] })
  assert.deepEqual(localHostIdentity(""), { short: "", names: [] })
  assert.deepEqual(localHostIdentity(".local"), { short: "", names: [] })
  assert.deepEqual(localHostIdentity("box.local.local"), { short: "box.local", names: ["box.local.local", "box.local"] })
  assert.equal(magicDnsName("box.tail8b7df7.ts.net", "box"), true)
  assert.equal(magicDnsName("box.a.ts.net", "box"), true)
  assert.equal(magicDnsName("box.ts.net", "box"), false)
  assert.equal(magicDnsName("box..ts.net", "box"), false)
  assert.equal(magicDnsName("box.a.b.ts.net", "box"), false)
  assert.equal(magicDnsName("box.tail8b7df7.ts.net", ""), false)
  assert.equal(magicDnsName("nested.box.tail8b7df7.ts.net", "box"), false)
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
