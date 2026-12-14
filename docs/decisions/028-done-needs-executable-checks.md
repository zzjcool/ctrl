# 028 — A done report lands review until executable checks pass

`exit 0` plus `FOCUS_OUTCOME_JSON: {"outcome":"done"}` used to be enough. Job
`20261214T061222Z-c3a037` claimed an eight-round task, wrote one round, spent 45.8
seconds and 2 model calls, exited 0 — and was recorded as delivered. The only gate on a
worker's done report was the deploy-evidence gate, and `deployGateProblem` returns
`undefined` for an empty check list (`checks.ts:135`), so a focus whose accept was prose
walked straight into `done`.

The landing is now split by whether the accept can be executed:

- **No executable checks** → `review`, `why` names the missing check kinds
  (`NO_EXECUTABLE_CHECKS`) and says how a human accepts it (`ctrl focus done <id>` or the
  panel's 完成 button). A `{kind:"user"}` ref holds the row so the pump does not send it
  back out, and a `review` notice carries the same sentence.
- **Checks declared** → `review` with the checks left on the row. The scheduler's
  verifier (`focus-verify.ts`) runs command/file/url/git/deploy checks; every check green
  plus a deploy proof lands `done`, any red check lands `blocked` with the failing check
  named. A green command without the online self-proof still ends `blocked`
  (`NO_DEPLOY_CHECK`) — that is the existing contract.
- **Human judgement is the work** → the worker says so explicitly:
  `FOCUS_OUTCOME_JSON: {"outcome":"review","summary":"…"}`. That is the seventh
  structured outcome. It writes `review`, a user ref and the `review:human` evidence
  marker; `awaitsCheckVerification` skips marked rows, so the verifier cannot close a
  review a human asked for. The old `ask_user`/`blocked` exits are unchanged.

The gate lives where a done report is settled: `settleFocusDoneReport` (structured JSON,
legacy `FOCUS_OUTCOME: done`, `outcome.json`) and `settleDispatchTicket`'s
declared-done recovery path. `transitionFocus`'s done-landing guard, panel closes,
goal settlement and `review-settled` reconciliation are untouched — a goal still settles
from its children, and a human clicking 完成 still wins.

A parked review is not a dead end: `review` is an ordinary unsettled state
(decision 021), the row keeps its evidence, and the human paths are the ones that already
existed (`DELETE /api/v1/focus/:id`, the panel's `review → done` button, and `focus amend`
for more work). Revisions a review hands back stay pending instead of being consumed.

Migration is deliberately none: rows already `done` are not rewritten, and a running job
settles under the new rule when it exits. An in-flight item with prose accept will stop at
`review` with the notice; accept it with `ctrl focus done <id>` (or the 完成 button), or
restate its accept as checks so the verifier can close it. No automatic bulk close was
added on purpose — the point of the change is that a human or a machine check, not an
exit code, is the last word.
