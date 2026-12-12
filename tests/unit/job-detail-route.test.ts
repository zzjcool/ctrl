import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { DETAIL_MAX_CHARS } from "../../src/server/job-routes.ts"
import { appSources } from "./app-source.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const routes = readFileSync(path.join(repoRoot, "src/server/routes.ts"), "utf8")
const jobRoutes = readFileSync(path.join(repoRoot, "src/server/job-routes.ts"), "utf8")
const app = appSources()

test("a single job can be read by id, and an unknown id is a 404", () => {
  assert.match(routes, /segments\[1\] === "jobs"/)
  assert.match(routes, /segments\[2\] \?\? ""/)
  assert.match(jobRoutes, /sendJson\(response, 404, \{ error: `no such job: \$\{id\}` \}\)/)
  assert.ok(DETAIL_MAX_CHARS > 10_000, "the detail must carry enough log to be useful")
})

test("a job opens as the worker page's second level, not as a panel over the page", () => {
  assert.match(app, /function openJobDetail\(/)
  assert.match(app, /openDetail\("worker", jobId, clearDetailState\)/, "the job detail is hosted by the worker page")
  const html = readFileSync(path.join(repoRoot, "src/web/public/index.html"), "utf8")
  const at = html.indexOf('id="job-detail"')
  assert.notEqual(at, -1, "the page carries the detail host")
  assert.equal(html.indexOf('data-work-page="worker"') < at && html.indexOf('data-work-page="changes"') > at, true, "it sits inside the worker page")
  assert.doesNotMatch(html, /id="job-detail-backdrop"/, "a detail raises no scrim")
  assert.doesNotMatch(html, /href="\/jobs"/, "no separate jobs page")
})

test("job ids in the log are clickable, and an open running job keeps refreshing", () => {
  assert.match(app, /function appendTextWithJobLinks\(/)
  assert.match(app, /dataset\.jobId = id/)
  assert.match(app, /const JOB_DETAIL_POLL_MS = 2000/)
  assert.match(app, /delay = state === "running" \? JOB_DETAIL_POLL_MS : 0/)
  assert.match(app, /window\.setTimeout\(\(\) => void refreshJobDetail\(\), delay\)/)
})
