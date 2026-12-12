import { countText, millisText } from "./format.js"
import { sayLine } from "./observe-memory.js"

function partOf(loops, key) {
  const part = loops === null || loops === undefined ? undefined : loops[key]
  return part === null || part === undefined ? {} : part
}

export function loopsParts(loops) {
  const inbox = partOf(loops, "inbox")
  const steer = partOf(loops, "steer")
  const engine = partOf(loops, "focusEngine")
  return [
    sayLine([
      { label: "收件箱", value: `${countText(inbox.pending)} / ${countText(inbox.limit)}` },
      { label: "429", value: countText(inbox.rejected429) },
      { label: "合并批", value: countText(inbox.coalescedBatches) },
    ]),
    sayLine([
      { label: "注入", value: countText(steer.steered) },
      { label: "兜底", value: countText(steer.fallback) },
      { label: "失败", value: countText(steer.failed) },
    ]),
    sayLine([
      { label: "就绪", value: countText(engine.ready) },
      { label: "最老等待", value: millisText(engine.oldestReadyWaitMs) },
      { label: "接力", value: countText(engine.relays) },
      { label: "回收", value: countText(engine.leaseReclaimed) },
      { label: "护栏", value: countText(engine.guardrailTrips) },
    ]),
  ]
}
