#!/bin/sh
set -eu

export HOME="${HOME:-/home/node}"
export TZ="${TZ:-Asia/Shanghai}"
export CTRL_DATA_DIR="${CTRL_DATA_DIR:-/data}"
export CTRL_WORKSPACE="${CTRL_WORKSPACE:-/workspace}"
export CTRL_AGENT="${CTRL_AGENT:-main}"
export CTRL_PORT="${CTRL_PORT:-7333}"
export CTRL_BIND_HOST="${CTRL_BIND_HOST:-0.0.0.0}"
export CTRL_CONTAINER="${CTRL_CONTAINER:-1}"
export PI_OFFLINE="${PI_OFFLINE:-1}"

CLI="/app/dist/cli/index.js"

log() {
  printf 'ctrl-container: %s\n' "$*"
}

case "${1:-}" in
  "")
    ;;
  -h|--help|-v|--version)
    exec node "$CLI" "$@"
    ;;
  -*)
    ;;
  *)
    exec node "$CLI" "$@"
    ;;
esac

data_dir="$CTRL_DATA_DIR"
workspace="$CTRL_WORKSPACE"
agent="$CTRL_AGENT"
port="$CTRL_PORT"
bind_host="$CTRL_BIND_HOST"

prev=""
for arg in "$@"; do
  if [ "$prev" = "--root" ]; then data_dir="$arg"; fi
  if [ "$prev" = "--workspace" ]; then workspace="$arg"; fi
  if [ "$prev" = "--agent" ]; then agent="$arg"; fi
  if [ "$prev" = "--port" ]; then port="$arg"; fi
  if [ "$prev" = "--host" ]; then bind_host="$arg"; fi
  case "$arg" in
    --root=*) data_dir="${arg#--root=}" ;;
    --workspace=*) workspace="${arg#--workspace=}" ;;
    --agent=*) agent="${arg#--agent=}" ;;
    --port=*) port="${arg#--port=}" ;;
    --host=*) bind_host="${arg#--host=}" ;;
  esac
  prev="$arg"
done

case "$data_dir" in
  /*) ;;
  *) data_dir="$(pwd)/$data_dir" ;;
esac
case "$workspace" in
  /*) ;;
  *) workspace="$(pwd)/$workspace" ;;
esac

export CTRL_DATA_DIR="$data_dir"
export CTRL_WORKSPACE="$workspace"
export CTRL_AGENT="$agent"
export CTRL_PORT="$port"
export CTRL_BIND_HOST="$bind_host"

if ! mkdir -p "$data_dir" 2>/dev/null || [ ! -w "$data_dir" ]; then
  log "data directory $data_dir is not writable by uid $(id -u)"
  log "mount a writable volume at $data_dir (named volume works; for a bind mount chown it to uid 1000)"
  exit 1
fi
chmod 700 "$data_dir" 2>/dev/null || true

mkdir -p "$workspace" 2>/dev/null || true
if [ ! -w "$workspace" ]; then
  log "warning: workspace $workspace is not writable by uid $(id -u)"
fi

lock_file="$data_dir/agents/$agent/lock"
if [ -f "$lock_file" ]; then
  rm -f "$lock_file"
  log "removed stale agent lock $lock_file"
fi

marker="$data_dir/.ctrl-layout.json"
if [ ! -f "$marker" ]; then
  log "first start: initializing data layout in $data_dir (mount a volume at $data_dir to keep data across container replacement)"
  node "$CLI" data migrate
else
  log "using existing data directory $data_dir"
fi

log "data=$data_dir workspace=$workspace agent=$agent"
log "listening on http://$bind_host:$port (publish with -p $port:$port)"
if [ -n "${CTRL_AUTH_TOKEN:-}" ]; then
  log "auth: using CTRL_AUTH_TOKEN from the environment"
else
  log "auth: token is in $data_dir/auth-token (mode 0600; read it with: docker exec <container> cat $data_dir/auth-token)"
fi
log "first use: open http://localhost:$port, sign in with that token, then follow the setup guide"

exec node "$CLI" \
  --agent "$agent" \
  --port "$port" \
  --host "$bind_host" \
  --workspace "$workspace" \
  "$@"
