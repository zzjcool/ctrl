#!/usr/bin/env bash
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASE="${BASE:-/tmp/ios-poc/swiftui-phase1}"
CONTAINER="${CONTAINER:-x86sim-phase0}"
PHONE="${PHONE:-phase0}"
BUNDLE="dev.ctrl.poc.phase1probe"
MOCK_PORT="${MOCK_PORT:-7455}"
ISO_PORT="${ISO_PORT:-7456}"
STAGE="/work/phase1"
mkdir -p "$BASE"/{logs,shots,lib,build}
X="export PATH=/work/bin:\$PATH; export HOME=/work/home; eval \"\$(x86sim dev env 2>/dev/null)\";"
MOCK_PID=""
ISO_PID=""
CLEANED=0

stop_pidfile() {
  local file="$1" match="$2"
  if [ -f "$file" ]; then
    local pid
    pid="$(cat "$file" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      if ps -p "$pid" -o args= 2>/dev/null | grep -q "$match"; then
        kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
        sleep 0.5
        kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
      fi
    fi
    rm -f "$file"
  fi
}

cleanup() {
  if [ "$CLEANED" = "1" ]; then return; fi
  CLEANED=1
  set +e
  if [ -n "$MOCK_PID" ] && kill -0 "$MOCK_PID" 2>/dev/null; then
    kill "$MOCK_PID" 2>/dev/null
    wait "$MOCK_PID" 2>/dev/null
  fi
  if [ -n "$ISO_PID" ] && kill -0 "$ISO_PID" 2>/dev/null; then
    kill -TERM -- "-$ISO_PID" 2>/dev/null || kill -TERM "$ISO_PID" 2>/dev/null
    sleep 0.5
    kill -KILL -- "-$ISO_PID" 2>/dev/null || true
  fi
  timeout 15 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE ui appearance light" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

stop_pidfile "$BASE/logs/mock-server.pid" "mock-server.mjs"
stop_pidfile "$BASE/logs/isolated.pid" "src/cli/index.ts"
rm -f "$BASE/logs"/report-mode*.txt "$BASE/shots"/mode*.png "$BASE/shots"/final-light.png

if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || true)" != "true" ]; then
  timeout 30 docker start "$CONTAINER" >/dev/null
fi

device_ready() {
  timeout 10 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE snapshot" 2>/dev/null | grep -q '^device '
}
if ! device_ready; then
  if ! timeout 10 docker exec -u ubuntu "$CONTAINER" bash -c "ps -eo args= | grep -q '[x]86sim ctl boot'"; then
    nohup timeout 300 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim aot --device $PHONE sim start" > "$BASE/logs/boot.log" 2>&1 &
    echo $! > "$BASE/logs/boot.pid"
  fi
  BOOTED=0
  for _ in $(seq 1 60); do
    if device_ready; then BOOTED=1; break; fi
    sleep 5
  done
  if [ "$BOOTED" != "1" ]; then
    echo "device $PHONE did not reach a running state" >&2
    exit 1
  fi
fi

if [ ! -s "$BASE/lib/mock-token" ]; then
  python3 -c 'import secrets; print(secrets.token_hex(16))' > "$BASE/lib/mock-token"
  chmod 600 "$BASE/lib/mock-token"
fi

ISO_ROOT="$BASE/isolated-root"
ISO_WS="$BASE/isolated-ws"
rm -rf "$ISO_ROOT" "$ISO_WS"
mkdir -p "$ISO_ROOT" "$ISO_WS"
setsid env CTRL_AUTH_TOKEN= node --experimental-strip-types "$REPO_ROOT/src/cli/index.ts" serve --root "$ISO_ROOT" --workspace "$ISO_WS" --port "$ISO_PORT" --host 0.0.0.0 --heartbeat 0 > "$BASE/logs/isolated-server.log" 2>&1 &
ISO_PID=$!
echo "$ISO_PID" > "$BASE/logs/isolated.pid"
ISO_UP=0
for _ in $(seq 1 40); do
  if curl -fsS -m 1 "http://127.0.0.1:$ISO_PORT/api/v1/time" >/dev/null 2>&1; then ISO_UP=1; break; fi
  if ! kill -0 "$ISO_PID" 2>/dev/null; then break; fi
  sleep 0.5
done
printf 'isolated_up=%s\n' "$ISO_UP" > "$BASE/logs/isolated-status.txt"

PHASE1_MOCK_TOKEN="$(cat "$BASE/lib/mock-token")" HOST=0.0.0.0 PORT="$MOCK_PORT" REPORT_DIR="$BASE/logs" node "$REPO_ROOT/apple/PoC/Phase1Probe/mock-server.mjs" > "$BASE/logs/mock-server.log" 2>&1 &
MOCK_PID=$!
echo "$MOCK_PID" > "$BASE/logs/mock-server.pid"
MOCK_UP=0
for _ in $(seq 1 30); do
  if curl -fsS -m 1 "http://127.0.0.1:$MOCK_PORT/api/v1/time" >/dev/null 2>&1; then MOCK_UP=1; break; fi
  if ! kill -0 "$MOCK_PID" 2>/dev/null; then break; fi
  sleep 0.2
done
if [ "$MOCK_UP" != "1" ]; then
  echo "mock server failed to start" >&2
  exit 1
fi

timeout 30 docker exec -u ubuntu "$CONTAINER" bash -c "rm -rf $STAGE/Phase1Probe $STAGE/build $STAGE/shots; mkdir -p $STAGE/Phase1Probe $STAGE/shots $STAGE/logs"
tar -C "$REPO_ROOT/apple/PoC/Phase1Probe" -cf - . | timeout 30 docker exec -i -u ubuntu "$CONTAINER" bash -c "tar -C $STAGE/Phase1Probe -xf -"

stage_token() {
  local dest="$1" src="$2"
  if [ -n "$src" ] && [ -f "$src" ]; then
    timeout 20 docker exec -u ubuntu "$CONTAINER" bash -c "umask 077; mkdir -p $STAGE; : > '$dest'"
    timeout 20 docker exec -i -u ubuntu "$CONTAINER" bash -c "umask 077; cat > '$dest'" < "$src"
  else
    timeout 20 docker exec -u ubuntu "$CONTAINER" bash -c "rm -f '$dest'" >/dev/null 2>&1 || true
  fi
}
REAL_TOKEN_SRC="${CTRL_AUTH_TOKEN_FILE:-/root/.ctrl/auth-token}"
stage_token "$STAGE/real-token" "$REAL_TOKEN_SRC"
stage_token "$STAGE/mock-token" "$BASE/lib/mock-token"
stage_token "$STAGE/isolated-token" "$ISO_ROOT/auth-token"

timeout 180 docker exec -u ubuntu -e HOME=/work/home -e CTRL_AUTH_TOKEN_FILE="$STAGE/real-token" -e CTRL_MOCK_TOKEN_FILE="$STAGE/mock-token" -e CTRL_ISOLATED_TOKEN_FILE="$STAGE/isolated-token" "$CONTAINER" bash -c "$X $STAGE/Phase1Probe/build.sh $STAGE/build" > "$BASE/logs/build.log" 2>&1
timeout 30 docker exec -u ubuntu "$CONTAINER" bash -c "$X \$HOME/.local/share/x86sim-dev/swift/usr/bin/swiftc --version; x86sim --version; readlink -f /work/bin/x86sim" > "$BASE/logs/toolchain.txt" 2>&1 || true
timeout 30 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE uninstall $BUNDLE" > "$BASE/logs/uninstall.log" 2>&1 || true
timeout 60 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE install $STAGE/build/Phase1Probe.app" > "$BASE/logs/install.log" 2>&1
timeout 45 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE launch --terminate-running-process $BUNDLE" > "$BASE/logs/launch.log" 2>&1
UI_UP=0
for _ in $(seq 1 30); do
  if timeout 10 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE snapshot" 2>/dev/null | grep -q 'Run Real Read'; then UI_UP=1; break; fi
  sleep 1
done
if [ "$UI_UP" != "1" ]; then
  echo "app UI did not appear" >&2
  exit 1
fi

shot() {
  local name="$1"
  timeout 25 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE screenshot $STAGE/shots/$name.png" > "$BASE/logs/screenshot-$name.log" 2>&1 || true
  timeout 15 docker cp "$CONTAINER:$STAGE/shots/$name.png" "$BASE/shots/$name.png" >/dev/null 2>&1 || true
}

run_mode() {
  local mode="$1" label="$2" theme="$3"
  rm -f "$BASE/logs/report-mode$mode.txt"
  timeout 30 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE tap '$label'" > "$BASE/logs/tap-mode$mode-$theme.log" 2>&1
  local ok=0
  for _ in $(seq 1 80); do
    if [ -f "$BASE/logs/report-mode$mode.txt" ] && grep -q "DONE mode=$mode" "$BASE/logs/report-mode$mode.txt"; then ok=1; break; fi
    sleep 0.25
  done
  if [ "$ok" != "1" ]; then
    echo "missing report for mode $mode theme $theme" >&2
    return 1
  fi
  cp "$BASE/logs/report-mode$mode.txt" "$BASE/logs/report-mode$mode-$theme.txt"
  timeout 20 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE snapshot" > "$BASE/logs/snapshot-mode$mode-$theme.txt" 2>&1 || true
  shot "mode${mode}-${theme}"
}

timeout 20 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE ui appearance light" > "$BASE/logs/appearance-light.log" 2>&1 || true
sleep 1
shot "launch-light"
run_mode 1 "Run Real Read" light
run_mode 2 "Run Auth/Cookie" light
run_mode 3 "Run Focus/Sessions" light
run_mode 4 "Run SSE" light
run_mode 5 "Run Errors/Empty" light

timeout 20 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE ui appearance dark" > "$BASE/logs/appearance-dark.log" 2>&1
sleep 1
run_mode 1 "Run Real Read" dark
run_mode 2 "Run Auth/Cookie" dark
run_mode 3 "Run Focus/Sessions" dark
run_mode 4 "Run SSE" dark
run_mode 5 "Run Errors/Empty" dark
timeout 20 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE ui appearance light" > "$BASE/logs/appearance-restore-light.log" 2>&1
sleep 1
shot "final-light"

timeout 30 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE log show --app $BUNDLE --last 15m | grep 'P1 ' || true" > "$BASE/logs/app-oslog.txt" 2>&1 || true
set +e
timeout 30 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE ax-audit" > "$BASE/logs/ax-audit.txt" 2>&1
AX_RC=$?
set -e
printf 'rc=%s\n' "$AX_RC" > "$BASE/logs/ax-audit.rc"
timeout 20 docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE ui appearance" > "$BASE/logs/appearance-final.txt" 2>&1 || true
rm -rf "$BASE/build/Phase1Probe.app"
timeout 30 docker cp "$CONTAINER:$STAGE/build/Phase1Probe.app" "$BASE/build/Phase1Probe.app" >/dev/null 2>&1 || true

MISSING=0
for theme in light dark; do
  for mode in 1 2 3 4 5; do
    [ -s "$BASE/logs/report-mode$mode-$theme.txt" ] || MISSING=1
    [ -s "$BASE/shots/mode$mode-$theme.png" ] || MISSING=1
  done
done
[ -s "$BASE/shots/launch-light.png" ] || MISSING=1
[ -s "$BASE/shots/final-light.png" ] || MISSING=1
if [ "$MISSING" != "0" ]; then
  echo "missing evidence files" >&2
  exit 1
fi
echo "PHASE1_PROBE_DONE $(date -u +%FT%TZ)"
