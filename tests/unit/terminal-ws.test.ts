import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { createServer, type Server } from "node:http"
import type net from "node:net"
import { test } from "node:test"
import { rejectUpgrade, upgradeWebSocket } from "../../src/server/terminal-ws.ts"
import { connectWs, WsUpgradeError, type TestWsClient } from "../support/ws-client.ts"

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

interface WsFixture {
  server: Server
  port: number
  sockets: Set<net.Socket>
  closed: Promise<void>
}

async function startFixture(): Promise<WsFixture> {
  const sockets = new Set<net.Socket>()
  const server = createServer((_request, response) => {
    response.writeHead(404)
    response.end()
  })
  server.on("connection", (socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
  })
  server.on("upgrade", (request, socket, head) => {
    const conn = upgradeWebSocket(request, socket, head)
    if (conn === undefined) {
      rejectUpgrade(socket, 400, "invalid upgrade")
      return
    }
    conn.onMessage = (data, isBinary) => {
      if (isBinary) conn.sendBinary(data)
      else conn.sendText(data.toString("utf8"))
    }
  })
  const closed = new Promise<void>((resolve) => {
    server.on("close", () => resolve())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const port = typeof address === "object" && address !== null ? address.port : 0
  return { server, port, sockets, closed }
}

async function stopFixture(fixture: WsFixture, clients: TestWsClient[] = []): Promise<void> {
  for (const client of clients) client.terminate()
  for (const socket of fixture.sockets) socket.destroy()
  await new Promise<void>((resolve) => {
    fixture.server.close(() => resolve())
  })
}

async function withFixture(run: (fixture: WsFixture) => Promise<void>): Promise<void> {
  const fixture = await startFixture()
  try {
    await run(fixture)
  } finally {
    await stopFixture(fixture)
  }
}

test("handshake computes the correct Sec-WebSocket-Accept value", async () => {
  await withFixture(async (fixture) => {
    const key = Buffer.alloc(16, 7).toString("base64")
    const client = await connectWs({
      port: fixture.port,
      path: "/terminal",
      headers: { "sec-websocket-key": key },
    })
    try {
      const expected = createHash("sha1").update(`${key}${GUID}`).digest("base64")
      assert.equal(client.responseHeaders["sec-websocket-accept"], expected)
    } finally {
      client.terminate()
    }
  })
})

test("handshake rejects wrong version and missing key", async () => {
  await withFixture(async (fixture) => {
    await assert.rejects(
      connectWs({
        port: fixture.port,
        path: "/terminal",
        headers: { "sec-websocket-version": "12" },
      }),
      (error: unknown) => {
        assert.ok(error instanceof WsUpgradeError)
        assert.equal(error.status, 400)
        return true
      },
    )
    await assert.rejects(
      connectWs({
        port: fixture.port,
        path: "/terminal",
        headers: { "sec-websocket-key": null },
      }),
      (error: unknown) => {
        assert.ok(error instanceof WsUpgradeError)
        assert.equal(error.status, 400)
        return true
      },
    )
  })
})

test("text and binary frames round trip", async () => {
  await withFixture(async (fixture) => {
    const client = await connectWs({ port: fixture.port, path: "/terminal" })
    try {
      client.sendText("hello-ws")
      const text = await client.waitFor((event) => event.type === "text")
      assert.equal(text.text, "hello-ws")
      const binary = Buffer.from([0, 1, 2, 250, 255])
      client.sendBinary(binary)
      const reply = await client.waitFor((event) => event.type === "binary")
      assert.deepEqual(reply.data, binary)
    } finally {
      client.terminate()
    }
  })
})

test("fragmented continuation frames are aggregated", async () => {
  await withFixture(async (fixture) => {
    const client = await connectWs({ port: fixture.port, path: "/terminal" })
    try {
      client.sendFrame(0x1, Buffer.from("hel"), { fin: false })
      client.sendFrame(0x0, Buffer.from("lo "), { fin: false })
      client.sendFrame(0x0, Buffer.from("world"), { fin: true })
      const text = await client.waitFor((event) => event.type === "text")
      assert.equal(text.text, "hello world")
    } finally {
      client.terminate()
    }
  })
})

test("frames split across packets reassemble conservatively", async () => {
  await withFixture(async (fixture) => {
    const client = await connectWs({ port: fixture.port, path: "/terminal" })
    try {
      const payload = Buffer.alloc(20000, 0x62)
      const mask = Buffer.from([1, 2, 3, 4])
      const head = Buffer.allocUnsafe(8)
      head[0] = 0x82
      head[1] = 0x80 | 126
      head.writeUInt16BE(payload.length, 2)
      mask.copy(head, 4)
      const masked = Buffer.allocUnsafe(payload.length)
      for (let index = 0; index < payload.length; index += 1) masked[index] = payload[index]! ^ mask[index & 3]!
      client.sendRaw(Buffer.concat([head, masked.subarray(0, 100)]))
      await new Promise((resolve) => setTimeout(resolve, 25))
      client.sendRaw(masked.subarray(100))
      const reply = await client.waitFor((event) => event.type === "binary")
      assert.deepEqual(reply.data, payload)
    } finally {
      client.terminate()
    }
  })
})

test("messages over 128KiB close with 1009", async () => {
  await withFixture(async (fixture) => {
    const client = await connectWs({ port: fixture.port, path: "/terminal" })
    try {
      client.sendBinary(Buffer.alloc(128 * 1024 + 1, 1))
      const close = await client.waitClose(3000)
      assert.equal(close.code, 1009)
    } finally {
      client.terminate()
    }
  })
})

test("client ping receives a pong with the same payload", async () => {
  await withFixture(async (fixture) => {
    const client = await connectWs({ port: fixture.port, path: "/terminal" })
    try {
      client.sendPing(Buffer.from("ping-data"))
      const pong = await client.waitFor((event) => event.type === "pong")
      assert.equal(pong.data.toString("utf8"), "ping-data")
    } finally {
      client.terminate()
    }
  })
})

test("close frame code and reason are echoed", async () => {
  await withFixture(async (fixture) => {
    const client = await connectWs({ port: fixture.port, path: "/terminal" })
    try {
      client.sendClose(1000, "bye")
      const close = await client.waitClose()
      assert.equal(close.code, 1000)
      assert.equal(close.reason, "bye")
    } finally {
      client.terminate()
    }
  })
})

test("unmasked client frames close with 1002", async () => {
  await withFixture(async (fixture) => {
    const client = await connectWs({ port: fixture.port, path: "/terminal" })
    try {
      client.sendFrame(0x1, Buffer.from("raw"), { masked: false })
      const close = await client.waitClose()
      assert.equal(close.code, 1002)
    } finally {
      client.terminate()
    }
  })
})
