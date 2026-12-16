import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface FakeToolCall {
  name: string
  arguments: Record<string, unknown>
}

export interface FakeReply {
  content?: string
  toolCalls?: FakeToolCall[]

  delayMs?: number
  stream?: boolean
}

export interface FakeBody {
  messages: Array<{ role: string; content: string }>
}

export const FAKE_DRAINED =
  "fake LLM queue drained — a reply was consumed by something other than the test that pushed it"

export const AUTONOMOUS_FRAME = "[ctrl]"

export interface FakeLlm {
  url: string
  requests: number
  pending(): number
  wake(reply: FakeReply): void
  drains: FakeBody[]
  push(reply: FakeReply): void
  reset(): void

  bodies: FakeBody[]
  close(): Promise<void>
}

interface StreamToolCall {
  id: string
  type: "function"
  function: { name: string; arguments: string }
}

function writeStreamReply(
  response: ServerResponse,
  requests: number,
  reply: FakeReply,
  toolCalls: StreamToolCall[] | undefined,
): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  const frame = (delta: Record<string, unknown>, finish: string | null = null) =>
    `data: ${JSON.stringify({
      id: `chatcmpl-${requests}`,
      object: "chat.completion.chunk",
      created: 1_700_000_000,
      model: "fake-model",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`
  response.write(frame({ role: "assistant", content: reply.content ?? "" }))
  response.write(
    frame(
      toolCalls && toolCalls.length > 0
        ? { tool_calls: toolCalls.map((call, index) => ({ index, ...call })) }
        : {},
      toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop",
    ),
  )
  response.write(
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
  )
  response.write("data: [DONE]\n\n")
  response.end()
}

function writeJsonReply(
  response: ServerResponse,
  requests: number,
  reply: FakeReply,
  toolCalls: StreamToolCall[] | undefined,
): void {
  const payload = {
    id: `chatcmpl-${requests}`,
    object: "chat.completion",
    created: 1_700_000_000,
    model: "fake-model",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: reply.content ?? "",
          ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop",
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify(payload))
}

export async function startFakeLlm(): Promise<FakeLlm> {
  const queue: FakeReply[] = []
  const wakes: FakeReply[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const bodies: FakeBody[] = []
  const drains: FakeBody[] = []
  let requests = 0

  const autonomous = (body: FakeBody | undefined): boolean => {
    const users = (body?.messages ?? []).filter((message) => message.role === "user")
    const content = users.at(-1)?.content as unknown
    const text = typeof content === "string" ? content.trimStart() : ""
    return text.startsWith(AUTONOMOUS_FRAME)
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      let body: FakeBody | undefined
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      } catch {
        body = undefined
      }
      if (body !== undefined) bodies.push(body)
      const reply = autonomous(body) ? (wakes.shift() ?? { content: "(autonomous turn, no script)" }) : queue.shift()
      if (reply === undefined) {
        drains.push({ messages: body?.messages ?? [] })
        response.writeHead(500, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: FAKE_DRAINED, type: "fake_llm_drained" } }))
        return
      }
      const send = () => {
        if (response.destroyed || response.writableEnded) return
        const toolCalls = reply.toolCalls?.map((call, index) => ({
          id: `call-${requests}-${index}`,
          type: "function" as const,
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        }))
        if (reply.stream === true) {
          writeStreamReply(response, requests, reply, toolCalls)
          return
        }
        writeJsonReply(response, requests, reply, toolCalls)
      }
      if (reply.delayMs && reply.delayMs > 0) {
        const timer = setTimeout(() => {
          timers.delete(timer)
          send()
        }, reply.delayMs)
        timers.add(timer)
      } else {
        send()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    get requests() {
      return requests
    },
    pending: () => queue.length,
    wake: (reply) => {
      wakes.push(reply)
    },
    drains,
    push: (reply) => {
      queue.push(reply)
    },
    reset: () => {
      queue.length = 0
      wakes.length = 0
      bodies.length = 0
      drains.length = 0
    },
    bodies,
    close: async () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  } as FakeLlm
}
