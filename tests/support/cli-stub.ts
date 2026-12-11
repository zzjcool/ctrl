import { createServer } from "node:http"
import type { IncomingHttpHeaders, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface RecordedRequest {
  method: string
  url: string
  path: string
  headers: IncomingHttpHeaders
  body: string
}

export interface StubReply {
  status: number
  body: unknown
}

export interface StubStream {
  chunks: string[]
  hold?: boolean
}

export type StubHandler = (request: RecordedRequest) => StubReply | StubStream | "hang" | undefined

export interface StubServer {
  port: number
  host: string
  requests: RecordedRequest[]
  close: () => Promise<void>
}

export async function startStub(handler: StubHandler): Promise<StubServer> {
  const requests: RecordedRequest[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      const url = request.url ?? "/"
      const recorded: RecordedRequest = {
        method: request.method ?? "GET",
        url,
        path: url.split("?")[0] ?? url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }
      requests.push(recorded)
      const reply = handler(recorded)
      if (reply === "hang") return
      send(response, reply ?? { status: 404, body: { error: `no stub reply for ${recorded.path}` } })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()))
  const address = server.address() as AddressInfo
  return {
    port: address.port,
    host: "127.0.0.1",
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

function isStream(reply: StubReply | StubStream): reply is StubStream {
  return Array.isArray((reply as StubStream).chunks)
}

function send(response: ServerResponse, reply: StubReply | StubStream): void {
  if (isStream(reply)) {
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
    response.flushHeaders()
    for (const chunk of reply.chunks) response.write(chunk)
    if (reply.hold !== true) response.end()
    return
  }
  const body = JSON.stringify(reply.body)
  response.writeHead(reply.status, { "content-type": "application/json; charset=utf-8" })
  response.end(body)
}
