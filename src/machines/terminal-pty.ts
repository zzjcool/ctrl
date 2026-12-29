import { spawn, type ChildProcess } from "node:child_process"
import type { Writable } from "node:stream"

export interface PtySpawnSpec {
  argv: string[]
  env: NodeJS.ProcessEnv
  cols: number
  rows: number
  cwd?: string
  onData: (chunk: Buffer) => void
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void
  onError?: (error: Error) => void
}

export interface PtyProcess {
  readonly pid: number | undefined
  write(data: Buffer | string): void
  resize(cols: number, rows: number): void
  pause(): void
  resume(): void
  kill(signal?: NodeJS.Signals): void
}

const STDERR_LIMIT = 4096

const PTY_HELPER = String.raw`import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

def set_size(fd, rows, cols):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

def write_all(fd, data):
    view = memoryview(data)
    while view:
        try:
            written = os.write(fd, view)
            view = view[written:]
        except BlockingIOError:
            try:
                select.select([], [fd], [], 0.1)
            except InterruptedError:
                pass
            continue
        except BrokenPipeError:
            return False
        except OSError as exc:
            if exc.errno == errno.EINTR:
                continue
            if exc.errno in (errno.EPIPE, errno.EBADF):
                return False
            raise
    return True

def wait_for(pid, deadline):
    while time.monotonic() < deadline:
        try:
            done, status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return 0
        if done == pid:
            return status
        time.sleep(0.02)
    return None

def status_code(status):
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1

def stop_group(pid):
    for sig in (signal.SIGHUP, signal.SIGTERM):
        try:
            os.killpg(pid, sig)
        except (ProcessLookupError, PermissionError):
            pass
        status = wait_for(pid, time.monotonic() + 0.3)
        if status is not None:
            return status_code(status)
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    status = wait_for(pid, time.monotonic() + 0.5)
    if status is not None:
        return status_code(status)
    return 143

class StopNow(Exception):
    pass

def main():
    cols = max(1, min(65535, int(sys.argv[1])))
    rows = max(1, min(65535, int(sys.argv[2])))
    argv = sys.argv[3:]
    master, slave = pty.openpty()
    set_size(slave, rows, cols)
    pid = os.fork()
    if pid == 0:
        diag_fd = None
        try:
            os.close(master)
            diag_fd = os.dup(2)
            fcntl.fcntl(diag_fd, fcntl.F_SETFD, fcntl.FD_CLOEXEC)
            os.setsid()
            fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            os.dup2(slave, 0)
            os.dup2(slave, 1)
            os.dup2(slave, 2)
            if slave > 2:
                os.close(slave)
            cwd = os.environ.pop('CTRL_PTY_CWD', None)
            if cwd:
                try:
                    os.chdir(cwd)
                except OSError as exc:
                    os.write(diag_fd, ('ctrl-pty: chdir failed: ' + str(exc) + '\n').encode('utf-8', 'replace'))
                    os._exit(126)
            env = dict(os.environ)
            os.execvpe(argv[0], argv, env)
        except BaseException as exc:
            try:
                if diag_fd is not None:
                    os.write(diag_fd, ('ctrl-pty: exec failed: ' + str(exc) + '\n').encode('utf-8', 'replace'))
            except BaseException:
                pass
            os._exit(127)
    os.close(slave)
    for fd in (master, 0, 3):
        try:
            flags = fcntl.fcntl(fd, fcntl.F_GETFL)
            fcntl.fcntl(fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)
        except OSError:
            pass
    def on_signal(signum, frame):
        raise StopNow()
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, on_signal)
    status = None
    stdin_open = True
    ctl_open = True
    ctl_buf = b''
    try:
        while True:
            watch = [master]
            if stdin_open:
                watch.append(0)
            if ctl_open:
                watch.append(3)
            try:
                ready, _, _ = select.select(watch, [], [])
            except InterruptedError:
                continue
            if master in ready:
                try:
                    data = os.read(master, 65536)
                except BlockingIOError:
                    data = None
                except OSError as exc:
                    if exc.errno in (errno.EIO, errno.EBADF):
                        data = b''
                    else:
                        raise
                if data == b'':
                    try:
                        _, status = os.waitpid(pid, 0)
                    except ChildProcessError:
                        status = 0
                    break
                if data:
                    if not write_all(1, data):
                        status = stop_group(pid)
                        break
            if stdin_open and 0 in ready:
                try:
                    data = os.read(0, 65536)
                except BlockingIOError:
                    data = None
                except OSError:
                    data = b''
                if data == b'':
                    status = stop_group(pid)
                    break
                if data:
                    try:
                        write_all(master, data)
                    except OSError:
                        pass
            if ctl_open and 3 in ready:
                try:
                    raw = os.read(3, 4096)
                except BlockingIOError:
                    raw = None
                except OSError:
                    raw = b''
                if raw == b'':
                    status = stop_group(pid)
                    break
                if raw:
                    ctl_buf += raw
                    while b'\n' in ctl_buf:
                        line, ctl_buf = ctl_buf.split(b'\n', 1)
                        if not line.strip():
                            continue
                        try:
                            msg = json.loads(line.decode('utf-8'))
                            if isinstance(msg, dict) and msg.get('type') == 'resize':
                                new_cols = int(msg.get('cols'))
                                new_rows = int(msg.get('rows'))
                                if new_cols > 0 and new_rows > 0:
                                    set_size(master, min(65535, new_rows), min(65535, new_cols))
                        except Exception:
                            pass
        if status is None:
            status = wait_for(pid, time.monotonic() + 60)
            if status is None:
                status = stop_group(pid)
        sys.exit(status_code(status))
    except StopNow:
        sys.exit(stop_group(pid))
    finally:
        try:
            os.close(master)
        except OSError:
            pass

main()`

interface PtyState {
  exited: boolean
  killed: boolean
  errorNotified: boolean
  stderrBytes: number
  stderrChunks: Buffer[]
  killTimer: NodeJS.Timeout | undefined
}

function normalizeDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  const rounded = Math.floor(value)
  if (rounded < 1) return fallback
  return Math.min(65535, rounded)
}

function writeSafe(stream: NodeJS.WritableStream | null | undefined, data: Buffer | string): void {
  if (stream === null || stream === undefined) return
  try {
    stream.write(data, () => undefined)
  } catch {}
}

function closePipes(child: ChildProcess): void {
  try { child.stdin?.end() } catch {}
  try { (child.stdio[3] as Writable | null | undefined)?.end() } catch {}
}

function stderrTextOf(state: PtyState): string {
  return Buffer.concat(state.stderrChunks).toString("utf8").trim()
}

function createState(): PtyState {
  return { exited: false, killed: false, errorNotified: false, stderrBytes: 0, stderrChunks: [], killTimer: undefined }
}

function notifyError(spec: PtySpawnSpec, state: PtyState, error: Error): void {
  if (state.errorNotified) return
  state.errorNotified = true
  spec.onError?.(error)
}

function settlePty(
  spec: PtySpawnSpec,
  child: ChildProcess,
  state: PtyState,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  if (state.exited) return
  state.exited = true
  if (state.killTimer !== undefined) clearTimeout(state.killTimer)
  state.killTimer = undefined
  try { child.stdin?.destroy() } catch {}
  try { (child.stdio[3] as Writable | null | undefined)?.destroy() } catch {}
  spec.onExit(code, signal)
}

function attachPtyProcess(spec: PtySpawnSpec, child: ChildProcess, state: PtyState): void {
  child.stdout?.on("data", (chunk: Buffer) => spec.onData(chunk))
  child.stdout?.on("error", () => undefined)
  child.stderr?.on("data", (chunk: Buffer) => {
    if (state.stderrBytes >= STDERR_LIMIT) return
    const keep = chunk.length > STDERR_LIMIT - state.stderrBytes ? chunk.subarray(0, STDERR_LIMIT - state.stderrBytes) : chunk
    if (keep.length === 0) return
    state.stderrChunks.push(keep)
    state.stderrBytes += keep.length
  })
  child.stderr?.on("error", () => undefined)
  child.stdin?.on("error", () => undefined)
  ;(child.stdio[3] as Writable | null | undefined)?.on("error", () => undefined)
  child.once("error", (error: Error) => {
    notifyError(spec, state, error)
    settlePty(spec, child, state, null, null)
  })
  child.once("close", (code: number | null, signal: NodeJS.Signals | null) => {
    if (code !== 0 && signal === null && !state.killed && !state.errorNotified) {
      const text = stderrTextOf(state)
      if (text !== "") notifyError(spec, state, new Error(`ctrl-pty helper exited with code ${String(code)}: ${text}`))
    }
    settlePty(spec, child, state, code, signal)
  })
}

function killPty(child: ChildProcess, state: PtyState, signal: NodeJS.Signals = "SIGTERM"): void {
  if (state.exited) return
  state.killed = true
  if (signal === "SIGKILL") {
    if (state.killTimer !== undefined) clearTimeout(state.killTimer)
    state.killTimer = undefined
    try { child.kill("SIGKILL") } catch {}
    closePipes(child)
    return
  }
  try { child.kill(signal) } catch {}
  closePipes(child)
  if (state.killTimer !== undefined) return
  state.killTimer = setTimeout(() => {
    state.killTimer = undefined
    if (state.exited) return
    try { child.kill("SIGKILL") } catch {}
  }, 750)
  state.killTimer.unref?.()
}

function createHandle(spec: PtySpawnSpec, child: ChildProcess, state: PtyState): PtyProcess {
  const control = child.stdio[3] as Writable | null | undefined
  return {
    pid: child.pid,
    write(data: Buffer | string): void {
      if (state.exited) return
      const payload = typeof data === "string" ? Buffer.from(data, "utf8") : data
      writeSafe(child.stdin, payload)
    },
    resize(cols: number, rows: number): void {
      if (state.exited) return
      const nextCols = normalizeDimension(cols, 80)
      const nextRows = normalizeDimension(rows, 24)
      writeSafe(control, `${JSON.stringify({ type: "resize", cols: nextCols, rows: nextRows })}\n`)
    },
    pause(): void {
      child.stdout?.pause()
    },
    resume(): void {
      child.stdout?.resume()
    },
    kill(signal?: NodeJS.Signals): void {
      killPty(child, state, signal)
    },
  }
}

export function spawnPty(spec: PtySpawnSpec): PtyProcess {
  const cols = normalizeDimension(spec.cols, 80)
  const rows = normalizeDimension(spec.rows, 24)
  const env: NodeJS.ProcessEnv = { ...spec.env }
  delete env.CTRL_PTY_CWD
  if (spec.cwd !== undefined) env.CTRL_PTY_CWD = spec.cwd
  const child = spawn("python3", ["-u", "-c", PTY_HELPER, String(cols), String(rows), ...spec.argv], {
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    env,
    detached: true,
  })
  const state = createState()
  attachPtyProcess(spec, child, state)
  return createHandle(spec, child, state)
}
