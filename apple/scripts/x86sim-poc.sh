#!/usr/bin/env bash
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASE="${BASE:-/tmp/ios-poc/swiftui-phase0}"
CONTAINER="${CONTAINER:-x86sim-phase0}"
PHONE="${PHONE:-phase0}"
PORT="${PORT:-7444}"
mkdir -p "$BASE"/{logs,shots,mock/media,complex-out,poc-build}
rm -rf "$BASE/apple-poc"
cp -R "$REPO_ROOT/apple/PoC" "$BASE/apple-poc"
if [ -f "${CTRL_AUTH_TOKEN_FILE:-/root/.ctrl/auth-token}" ]; then
  cp "${CTRL_AUTH_TOKEN_FILE:-/root/.ctrl/auth-token}" "$BASE/auth-token"
  chmod 600 "$BASE/auth-token"
fi
if [ -f "$BASE/logs/mock-server.pid" ]; then
  kill "$(cat "$BASE/logs/mock-server.pid")" 2>/dev/null || true
  sleep 0.3
fi
MEDIA_DIR="$BASE/mock/media" REPORT_PATH="$BASE/logs/poc-report.txt" PORT="$PORT" HOST="0.0.0.0" \
  nohup node "$BASE/apple-poc/mock-server.mjs" > "$BASE/logs/mock-server.log" 2>&1 &
echo $! > "$BASE/logs/mock-server.pid"
for _ in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/api/v1/time" >/dev/null 2>&1; then break; fi
  sleep 0.2
done
chown -R 1000:1000 "$BASE/apple-poc" "$BASE/shots" "$BASE/complex-out" "$BASE/poc-build"
if [ -f "$BASE/auth-token" ]; then chown 1000:1000 "$BASE/auth-token"; fi
X="export PATH=/work/bin:\$PATH; export HOME=/work/home; eval \"\$(x86sim dev env 2>/dev/null)\";"
if ! docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE wait home 5" >/dev/null 2>&1; then
  docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim aot --device $PHONE sim start" > "$BASE/logs/boot.log" 2>&1 &
  for _ in $(seq 1 48); do
    if docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE wait home 5" >/dev/null 2>&1; then break; fi
    sleep 5
  done
fi
rm -f "$BASE/logs/poc-report.txt"
docker exec -u ubuntu -e HOME=/work/home -e CTRL_AUTH_TOKEN_FILE=/work/auth-token "$CONTAINER" \
  bash -c "$X /work/apple-poc/Phase0Probe/build.sh /work/poc-build" > "$BASE/logs/poc-build.log" 2>&1
for _ in $(seq 1 30); do
  if docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE snapshot" 2>/dev/null | grep -q 'Run All'; then break; fi
  sleep 1
done
docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE tap 'Run All'" > "$BASE/logs/poc-tap.log" 2>&1
for _ in $(seq 1 40); do
  if [ -f "$BASE/logs/poc-report.txt" ] && grep -q 'DONE mode=0' "$BASE/logs/poc-report.txt"; then break; fi
  sleep 0.5
done
cp "$BASE/logs/poc-report.txt" "$BASE/logs/poc-report-runall.txt"
docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE snapshot" > "$BASE/logs/poc-final-snapshot.log" 2>&1 || true
docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE screenshot /work/shots/poc-result.png" > "$BASE/logs/poc-final-screenshot.log" 2>&1 || true
docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone $PHONE log show --app dev.ctrl.poc.phase0probe --last 5m | grep 'POC ' | tail -80" > "$BASE/logs/poc-final-oslog.txt" 2>&1 || true
for name in nav observable binding charts photosui webkit avplayer; do
  docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim dev nosdk swiftui-build -o /work/complex-out/$name /work/apple-poc/complex/$name.swift" > "$BASE/logs/complex-$name.log" 2>&1 || true
done
echo "POC_DONE $(date -u +%FT%TZ)"
