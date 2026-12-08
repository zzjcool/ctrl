import { readJob } from "../../src/jobs/store.ts"
import type { JobView } from "../../src/jobs/store.ts"

export async function waitForJob(agentHome: string, id: string, timeoutMs = 15_000): Promise<JobView | undefined> {
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let job = readJob(agentHome, id)
  while (job !== undefined && job.state === "running" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    job = readJob(agentHome, id)
  }
  return job
}
