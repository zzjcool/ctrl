import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import type { ChildProcess } from "node:child_process"
import { mkdtemp, readFile, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { after, afterEach, before, test } from "node:test"
import type { LlmClient, LlmCompleteRequest, LlmResponse } from "../../src/engine/durable.ts"
import { startServer, type RunningServer } from "../../src/server/server.ts"
import { PAIR_PAGE_PATH } from "../../src/shared/pair.ts"
import { versionedPath } from "../../src/shared/protocol.ts"
import { rmTree } from "../support/scratch.ts"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

const CLI = path.join(repoRoot, "src/cli/index.ts")

const TOKEN = "e2e-pair-token"

const AGENT = "pairing"

function idleLlm(): LlmClient {
  return {
    model: "fake-model",
    async complete(_request: LlmCompleteRequest): Promise<LlmResponse> {
      return {
        text: "(nothing to do)",
        toolCalls: [],
        usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
        finishReason: "stop",
      }
    },
  }
}

interface CliRun {
  child: ChildProcess
  stdout: () => string
  stderr: () => string
  done: Promise<number>
}

let running: RunningServer

let root = ""

let workspace = ""

const live = new Set<ChildProcess>()

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ctrl-pair-e2e-root-"))
  workspace = await mkdtemp(path.join(tmpdir(), "ctrl-pair-e2e-work-"))
  running = await startServer({
    root,
    agent: AGENT,
    workspace,
    port: 0,
    host: "127.0.0.1",
    model: "fake-model",
    dream: false,
    createLlm: () => idleLlm(),
    authToken: TOKEN,
  })
})

afterEach(() => {
  for (const child of live) child.kill("SIGKILL")
  live.clear()
})

after(async () => {
  await running.close()
  await rmTree(root)
  await rmTree(workspace)
})

function runCli(args: string[], home: string): CliRun {
  const child = spawn(process.execPath, ["--experimental-strip-types", CLI, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: home,
      CTRL_DATA_DIR: "",
      CTRL_ROOT: "",
      CTRL_HOME: "",
      CTRL_HOST: "127.0.0.1",
      CTRL_PORT: String(running.port),
      CTRL_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  live.add(child)
  let stdout = ""
  let stderr = ""
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  const done = new Promise<number>((resolve, reject) => {
    child.on("error", reject)
    child.on("exit", (code) => {
      live.delete(child)
      resolve(code ?? 1)
    })
  })
  return { child, stdout: () => stdout, stderr: () => stderr, done }
}

async function waitFor<T>(read: () => T | undefined, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test("a fresh checkout pairs the cli through a browser and then status needs no token", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "ctrl-pair-e2e-home-"))
  try {
    const login = runCli(["auth", "login"], home)
    const code = await waitFor(() => {
      const match = /\/pair\?code=([0-9A-HJKMNP-TV-Z]{8})/u.exec(login.stdout())
      return match?.[1]
    }, "the pairing link on stdout")
    assert.match(login.stdout(), new RegExp(`http://127\\.0\\.0\\.1:${running.port}${PAIR_PAGE_PATH}\\?code=${code}`, "u"))

    const loginReply = await fetch(`${running.url}${versionedPath("/auth/login")}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: TOKEN }),
    })
    assert.equal(loginReply.status, 200)
    const cookie = (loginReply.headers.get("set-cookie") ?? "").split(";")[0] ?? ""
    assert.notEqual(cookie, "")

    const page = await fetch(`${running.url}${PAIR_PAGE_PATH}?code=${code}`, { headers: { cookie } })
    assert.equal(page.status, 200)
    assert.match(await page.text(), /id="approve"/u)

    const approved = await fetch(`${running.url}${versionedPath(`/auth/pair/${code}/approve`)}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: "{}",
    })
    assert.equal(approved.status, 200)

    assert.equal(await login.done, 0, login.stderr())
    const file = path.join(home, ".ctrl", "auth-token")
    assert.equal((await readFile(file, "utf8")).trim(), TOKEN)
    assert.equal((await stat(file)).mode & 0o777, 0o600)

    const claimed = await fetch(`${running.url}${versionedPath(`/auth/pair/${code}`)}`)
    assert.equal(claimed.status, 404, "the token is handed out once and the record is gone")

    const status = runCli(["status"], home)
    assert.equal(await status.done, 0, status.stderr())
    assert.match(status.stdout(), new RegExp(`^${AGENT} — fake-model`, "mu"))
    assert.match(status.stdout(), /turn: idle/u)
    assert.equal((await fetch(`${running.url}${versionedPath("/agent")}`)).status, 401, "the api stays closed to anonymous callers")
  } finally {
    await rmTree(home)
  }
})

test("the anonymous page tells the browser to sign in first", async () => {
  const reply = await fetch(`${running.url}${PAIR_PAGE_PATH}?code=ABC234DE`)
  assert.equal(reply.status, 200)
  const html = await reply.text()
  assert.match(html, /先登录这台浏览器/u)
  assert.doesNotMatch(html, /id="approve"/u)
})
