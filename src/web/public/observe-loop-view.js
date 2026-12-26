import { t } from "./i18n.js"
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
      { label: t("observe.inbox"), value: `${countText(inbox.pending)} / ${countText(inbox.limit)}` },
      { label: "429", value: countText(inbox.rejected429) },
      { label: t("observe.coalesced-batches"), value: countText(inbox.coalescedBatches) },
    ]),
    sayLine([
      { label: t("observe.injected"), value: countText(steer.steered) },
      { label: t("observe.fallback"), value: countText(steer.fallback) },
      { label: t("tools.failed"), value: countText(steer.failed) },
    ]),
    sayLine([
      { label: t("observe.ready"), value: countText(engine.ready) },
      { label: t("observe.longest-wait"), value: millisText(engine.oldestReadyWaitMs) },
      { label: t("focus.relay"), value: countText(engine.relays) },
      { label: t("observe.reclaimed"), value: countText(engine.leaseReclaimed) },
      { label: t("observe.guardrails"), value: countText(engine.guardrailTrips) },
    ]),
  ]
}
