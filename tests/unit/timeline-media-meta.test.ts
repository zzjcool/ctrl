import assert from "node:assert/strict"
import { test } from "node:test"
import { moduleText } from "./app-source.ts"

function functionBody(source: string, signature: string): string {
  const at = source.indexOf(signature)
  assert.ok(at >= 0, `the module is missing ${signature}`)
  const open = source.indexOf("{", at + signature.length)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1
    if (source[index] === "}") depth -= 1
    if (depth === 0) return source.slice(at, index + 1)
  }
  assert.fail(`${signature} never closes`)
}

const timeline = moduleText("timeline.js")

interface TailState {
  since: number
  eventCount: number
  oldest: number | null
  stickToBottom: boolean
}

test("loadTail and the jump window remember the events media metadata map", async () => {
  const source = functionBody(timeline, "async function loadTail({ scroll = true } = {})")
  const state: TailState = { since: 0, eventCount: 0, oldest: null, stickToBottom: false }
  const remembered: Array<[unknown, unknown]> = []
  const factory = new Function(
    "state",
    "api",
    "numberOf",
    "appendEvents",
    "clearProblem",
    "showProblem",
    "scrollToBottom",
    "cancelEarlier",
    "TAIL",
    "rememberAttachmentMeta",
    `${source}\nreturn loadTail`,
  ) as (
    state: TailState,
    api: (path: string) => Promise<unknown>,
    numberOf: (value: unknown) => number | null,
    appendEvents: (events: unknown[]) => void,
    clearProblem: () => void,
    showProblem: (message: unknown) => void,
    scrollToBottom: () => void,
    cancelEarlier: () => void,
    tail: number,
    remember: (path: unknown, meta: unknown) => void,
  ) => (options?: { scroll?: boolean }) => Promise<boolean | Error>
  const loadTail = factory(
    state,
    async () => ({
      total: 1,
      events: [],
      media: { "/root/.ctrl/agents/main/media/20260101T000000Z-aaaaaa.png": { width: 16, height: 12 } },
    }),
    (value) => (typeof value === "number" && Number.isFinite(value) ? value : null),
    () => {},
    () => {},
    () => {},
    () => {},
    () => {},
    100,
    (path, meta) => remembered.push([path, meta]),
  )
  await loadTail({ scroll: false })
  assert.deepEqual(remembered, [
    ["/root/.ctrl/agents/main/media/20260101T000000Z-aaaaaa.png", { width: 16, height: 12 }],
  ])
  const jump = functionBody(timeline, "async function fetchWindowBefore(seq)")
  assert.match(jump, /rememberAttachmentMeta\(path, meta\)/, "an earlier window remembers its metadata too")
})
