import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"

export interface FakeToolCall {
  name: string
  arguments: Record<string, unknown>
}

export interface FakeReply {
  content?: string
  reasoning?: string
  toolCalls?: FakeToolCall[]
  delayMs?: number
  stream?: boolean
}

export interface FakeRequestBody {
  messages: Array<{ role: string; content: string }>
  tools?: Array<{ type: string; function: { name: string } }>
  stream?: boolean
}

export interface FakeLlm {
  url: string
  bodies: FakeRequestBody[]
  push(reply: FakeReply): void
  reset(): void
  close(): Promise<void>
}

export async function startFakeLlm(): Promise<FakeLlm> {
  const queue: FakeReply[] = []
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const bodies: FakeRequestBody[] = []
  let requests = 0

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
    request.on("end", () => {
      requests += 1
      try {
        bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as FakeRequestBody)
      } catch {
      }
      const reply = queue.shift() ?? { content: "(no further script)" }
      const toolCalls = reply.toolCalls?.map((call, index) => ({
        id: `call-${requests}-${index}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }))
      const sendStream = () => {
        if (response.destroyed || response.writableEnded) return
        const content = reply.content ?? ""
        const pieces = content.match(/[^ ]+ */g) ?? []
        const reasoning = reply.reasoning ?? ""
        const thoughts = reasoning.match(/[^ ]+ */g) ?? []
        const frame = (delta: Record<string, unknown>, finish?: string) =>
          `data: ${JSON.stringify({
            id: `chatcmpl-${requests}`,
            object: "chat.completion.chunk",
            model: "fake-model",
            choices: [
              { index: 0, delta, ...(finish === undefined ? {} : { finish_reason: finish }) },
            ],
          })}\n\n`
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        response.write(frame({ role: "assistant", content: "" }))
        let index = 0
        let thought = 0
        const step = () => {
          if (response.destroyed || response.writableEnded) return
          if (thought < thoughts.length) {
            response.write(frame({ reasoning_content: thoughts[thought] }))
            thought += 1
            const timer = setTimeout(() => {
              timers.delete(timer)
              step()
            }, 70)
            timers.add(timer)
            return
          }
          if (index < pieces.length) {
            response.write(frame({ content: pieces[index] }))
            index += 1
            const timer = setTimeout(() => {
              timers.delete(timer)
              step()
            }, 120)
            timers.add(timer)
            return
          }
          response.write(frame({}, toolCalls && toolCalls.length > 0 ? "tool_calls" : "stop"))
          response.write(
            `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`,
          )
          response.write("data: [DONE]\n\n")
          response.end()
        }
        step()
      }
      const sendReply = () => {
        if (response.destroyed || response.writableEnded) return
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
      if (reply.stream === true) {
        sendStream()
      } else if (reply.delayMs && reply.delayMs > 0) {
        const timer = setTimeout(() => {
          timers.delete(timer)
          sendReply()
        }, reply.delayMs)
        timers.add(timer)
      } else {
        sendReply()
      }
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}/v1`,
    bodies,
    push: (reply) => {
      queue.push(reply)
    },
    reset: () => {
      queue.length = 0
      bodies.length = 0
    },
    close: async () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
