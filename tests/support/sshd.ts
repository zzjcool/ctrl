import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"

export interface SshdFixture {
  dir: string
  port: number
  hostKeyPath: string
  clientKeyPath: string
  clientKey: string
  restart(): Promise<void>
  stop(): void
  dispose(): void
}

function findBinary(paths: string[]): string | undefined {
  for (const candidate of paths) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function childPids(pid: number): number[] {
  try {
    const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim()
    if (raw === "") return []
    const direct = raw.split(/\s+/u).map(Number).filter((value) => Number.isFinite(value))
    return direct.flatMap((child) => [child, ...childPids(child)])
  } catch {
    return []
  }
}

function waitPort(port: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    const attempt = (): void => {
      const socket = net.connect({ host: "127.0.0.1", port })
      socket.once("connect", () => {
        socket.destroy()
        resolve()
      })
      socket.once("error", () => {
        socket.destroy()
        if (Date.now() >= deadline) reject(new Error(`sshd did not listen on port ${port}`))
        else setTimeout(attempt, 50)
      })
    }
    attempt()
  })
}

function generateFixtureKeys(keygen: string, dir: string): { hostKeyPath: string; clientKeyPath: string } {
  const hostKeyPath = path.join(dir, "host_ed25519")
  const clientKeyPath = path.join(dir, "client_key")
  for (const [target, comment] of [[hostKeyPath, "ctrl-unit-host"], [clientKeyPath, "ctrl-unit-client"]] as const) {
    const generated = spawnSync(keygen, ["-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", target], { encoding: "utf8" })
    if (generated.status !== 0) throw new Error(`ssh-keygen failed: ${generated.stderr}`)
  }
  const authorizedKeys = path.join(dir, "authorized_keys")
  copyFileSync(`${clientKeyPath}.pub`, authorizedKeys)
  chmodSync(authorizedKeys, 0o600)
  return { hostKeyPath, clientKeyPath }
}

function writeValidatedConfig(
  sshd: string,
  dir: string,
  port: number,
  hostKeyPath: string,
  authorizedKeys: string,
): string {
  const pidFile = path.join(dir, "sshd.pid")
  const logPath = path.join(dir, "sshd.log")
  const lines = [
    `Port ${port}`,
    "ListenAddress 127.0.0.1",
    `HostKey ${hostKeyPath}`,
    `PidFile ${pidFile}`,
    `AuthorizedKeysFile ${authorizedKeys}`,
    "PubkeyAuthentication yes",
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "PermitRootLogin yes",
    "StrictModes no",
    "UsePAM no",
    "PerSourcePenalties no",
    "LogLevel ERROR",
  ]
  const configPath = path.join(dir, "sshd_config")
  const writeConfig = (withPenalties: boolean): void => {
    const body = lines.filter((line) => withPenalties || !line.startsWith("PerSourcePenalties")).join("\n")
    writeFileSync(configPath, `${body}\n`, { mode: 0o600 })
  }
  writeConfig(true)
  let check = spawnSync(sshd, ["-t", "-f", configPath], { encoding: "utf8" })
  if (check.status !== 0) {
    writeConfig(false)
    check = spawnSync(sshd, ["-t", "-f", configPath], { encoding: "utf8" })
  }
  if (check.status !== 0) throw new Error(`sshd config validation failed: ${check.stderr}`)
  return configPath
}

export async function startSshdFixture(): Promise<SshdFixture | undefined> {
  if (typeof process.getuid === "function" && process.getuid() !== 0) return undefined
  const sshd = findBinary(["/usr/sbin/sshd", "/usr/local/sbin/sshd"])
  const keygen = findBinary(["/usr/bin/ssh-keygen", "/usr/local/bin/ssh-keygen", "/bin/ssh-keygen"])
  if (sshd === undefined || keygen === undefined) return undefined
  mkdirSync("/run/sshd", { recursive: true, mode: 0o755 })
  const dir = mkdtempSync(path.join(tmpdir(), "ctrl-sshd-unit-"))
  chmodSync(dir, 0o700)
  let hostKeyPath = ""
  let clientKeyPath = ""
  let configPath = ""
  try {
    const generated = generateFixtureKeys(keygen, dir)
    hostKeyPath = generated.hostKeyPath
    clientKeyPath = generated.clientKeyPath
    const port = await freePort()
    configPath = writeValidatedConfig(sshd, dir, port, hostKeyPath, path.join(dir, "authorized_keys"))
    let child: ChildProcess | undefined
    const logPath = path.join(dir, "sshd.log")
    const start = async (): Promise<void> => {
      const spawned = spawn(sshd, ["-D", "-f", configPath, "-E", logPath], { stdio: "ignore", detached: true })
      child = spawned
      try {
        await waitPort(port)
      } catch (error) {
        try { if (spawned.pid !== undefined) process.kill(-spawned.pid, "SIGKILL") } catch {}
        child = undefined
        throw error
      }
    }
    const stop = (): void => {
      if (child === undefined) return
      const pid = child.pid
      if (pid !== undefined) {
        const descendants = childPids(pid)
        for (const target of [...descendants.reverse(), pid]) {
          try { process.kill(target, "SIGTERM") } catch {}
        }
        try { process.kill(-pid, "SIGTERM") } catch {}
      } else {
        try { child.kill("SIGTERM") } catch {}
      }
      child = undefined
    }
    await start()
    return {
      dir,
      port,
      hostKeyPath,
      clientKeyPath,
      clientKey: readFileSync(clientKeyPath, "utf8"),
      async restart() {
        stop()
        await new Promise((resolve) => setTimeout(resolve, 80))
        await start()
      },
      stop,
      dispose() {
        stop()
        rmSync(dir, { recursive: true, force: true })
      },
    }
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
