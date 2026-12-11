import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { element, loadApp, reply, resetRequests, requests, respondWith } from "./app-module.ts"
import type { FakeElement, FetchCall } from "./app-module.ts"

const app = await loadApp()

const storeUrl = new URL("../../src/web/public/store.js", import.meta.url).href
const store = (await import(storeUrl)) as Record<string, unknown>

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const drawerSource = readFileSync(path.join(repoRoot, "src/web/public/proposal-drawer.js"), "utf8")

const PROPOSALS = "/api/v1/proposals"

const DISCARD_SUFFIX = "/discard"

const PROPOSAL = {
  id: "p-armed",
  task: "把丢弃换成两步武装",
  branch: "self/p-armed",
  base: "main",
  status: "open",
  tests: {},
}

interface ProposalState {
  proposalDetail: Record<string, unknown> | null
  proposalDetailError: string
  proposalDetailId: string
  proposalDrawerOpen: boolean
  proposalView: string
  proposalBusy: boolean
  proposalDiscardArmed: string
  proposalApplyState: string
  proposalNote: string
}

function proposalState(): ProposalState {
  return store.state as unknown as ProposalState
}

function node(id: string): FakeElement {
  const found = element(id)
  assert.ok(found !== undefined, `index.html has no #${id}`)
  return found
}

function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function serve(): void {
  respondWith((call) => {
    if (call.path === PROPOSALS) return reply({ proposals: [] })
    const tail = call.path.slice(PROPOSALS.length + 1)
    if (tail.endsWith(DISCARD_SUFFIX)) {
      const id = tail.slice(0, -DISCARD_SUFFIX.length)
      return reply({ proposal: { ...PROPOSAL, id, status: "discarded" } })
    }
    return reply({ proposal: { ...PROPOSAL, id: tail }, diff: "" })
  })
}

function discardCalls(): FetchCall[] {
  return requests.filter((call) => call.path.endsWith(DISCARD_SUFFIX))
}

function press(target: FakeElement): void {
  for (const handler of target.handlers.get("click") ?? []) {
    handler({ target, preventDefault: () => undefined, stopPropagation: () => undefined })
  }
}

function reset(): void {
  app.closeProposalDrawer()
  const state = proposalState()
  state.proposalDetail = null
  state.proposalDetailError = ""
  state.proposalDetailId = ""
  state.proposalDrawerOpen = false
  state.proposalView = "detail"
  state.proposalBusy = false
  state.proposalDiscardArmed = ""
  state.proposalApplyState = ""
  state.proposalNote = ""
  resetRequests()
  respondWith(null)
}

async function open(id: string): Promise<void> {
  app.openProposalDrawer(id)
  await settle()
}

test("the first press on discard only arms the button, it sends nothing", async () => {
  reset()
  serve()
  await open("p-armed")
  assert.equal(node("proposal-discard").textContent, "丢弃", "没武装时文案就是丢弃")
  assert.equal(node("proposal-discard").disabled, false, "open 的提案能丢")
  press(node("proposal-discard"))
  await settle()
  assert.deepEqual(discardCalls(), [], "第一次点击只武装，不发丢弃请求")
  assert.equal(proposalState().proposalDiscardArmed, "p-armed", "武装的是这条提案")
  assert.equal(node("proposal-discard").textContent, "确认丢弃", "按钮自己说出第二步要确认")
  assert.equal(node("proposal-discard").dataset.armed, "true", "武装态挂在 data-armed 上，好让样式跟文案一起变")
  assert.equal(node("proposal-discard").disabled, false, "武装后按钮还能再点")
})

test("the second press posts the discard and drops the armed state", async () => {
  reset()
  serve()
  await open("p-armed")
  press(node("proposal-discard"))
  await settle()
  resetRequests()
  press(node("proposal-discard"))
  await settle()
  const calls = discardCalls()
  assert.equal(calls.length, 1, "第二次点击才真的发请求")
  assert.equal(calls[0].path, `${PROPOSALS}/p-armed/discard`)
  assert.equal(calls[0].init.method, "POST")
  assert.equal(proposalState().proposalDiscardArmed, "", "执行完就清掉武装态")
  assert.equal(proposalState().proposalBusy, false, "请求落地后不再算忙")
})

test("arming does not survive a switch to another proposal", async () => {
  reset()
  serve()
  await open("p-armed")
  press(node("proposal-discard"))
  await settle()
  assert.equal(proposalState().proposalDiscardArmed, "p-armed")
  await open("p-other")
  assert.equal(proposalState().proposalDiscardArmed, "", "换了一条提案，武装态要跟着走")
  assert.equal(node("proposal-discard").textContent, "丢弃", "按钮回到第一步")
  assert.equal(node("proposal-discard").dataset.armed, "false")
})

test("arming does not survive closing the drawer", async () => {
  reset()
  serve()
  await open("p-armed")
  press(node("proposal-discard"))
  await settle()
  assert.equal(proposalState().proposalDiscardArmed, "p-armed")
  app.closeProposalDrawer()
  assert.equal(proposalState().proposalDiscardArmed, "", "关掉抽屉就没有待确认的动作")
})

test("a failed discard does not leave the button stuck armed", async () => {
  reset()
  respondWith((call) => {
    if (call.path.endsWith(DISCARD_SUFFIX)) return reply({ error: "分支删不掉" }, 500)
    return reply({ proposal: { ...PROPOSAL }, diff: "" })
  })
  await open("p-armed")
  press(node("proposal-discard"))
  await settle()
  press(node("proposal-discard"))
  await settle()
  await settle()
  assert.equal(proposalState().proposalDiscardArmed, "", "失败也要清武装态，不能卡在确认丢")
  assert.equal(proposalState().proposalBusy, false)
  assert.equal(node("proposal-discard").textContent, "丢弃", "按钮回到第一步，再点还是先武装")
})

test("discard never asks window.confirm", async () => {
  reset()
  serve()
  await open("p-armed")
  const scope = globalThis as unknown as Record<string, any>
  const previous = scope.window.confirm
  const asked: unknown[] = []
  scope.window.confirm = (...args: unknown[]) => {
    asked.push(args)
    throw new Error("window.confirm 不该再被调用")
  }
  try {
    press(node("proposal-discard"))
    await settle()
    press(node("proposal-discard"))
    await settle()
  } finally {
    scope.window.confirm = previous
  }
  assert.deepEqual(asked, [], "两次点击都不弹原生确认框")
  assert.equal(discardCalls().length, 1, "不弹框也照样两步走完")
  assert.equal(drawerSource.includes("window.confirm"), false, "抽屉里已经没有 window.confirm 了")
})
