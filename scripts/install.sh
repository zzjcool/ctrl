#!/bin/sh
set -eu

REPO="${CTRL_RELEASE_REPO:-zzjcool/ctrl}"
HOME_DIR="${CTRL_DATA_DIR:-${CTRL_ROOT:-${CTRL_HOME:-$HOME/.ctrl}}}"
case "$HOME_DIR" in
  "~") HOME_DIR="$HOME" ;;
  "~/"*) HOME_DIR="$HOME/${HOME_DIR#\~/}" ;;
  /*) ;;
  *) HOME_DIR="$PWD/$HOME_DIR" ;;
esac
BIN_DIR="${CTRL_BIN_DIR:-$HOME/.local/bin}"
NODE_MIN="22.19.0"
NODE_WANT="${CTRL_NODE_VERSION:-22.22.3}"
CHANNEL="${CTRL_INSTALL_CHANNEL:-latest}"

uname_s=$(uname -s)
uname_m=$(uname -m)
case "$uname_s" in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) echo "ctrl: unsupported system $uname_s (need macOS or Linux)" >&2; exit 1 ;;
esac
case "$uname_m" in
  arm64|aarch64) arch=arm64 ;;
  x86_64|amd64) arch=x64 ;;
  *) echo "ctrl: unsupported architecture $uname_m (need arm64 or x64)" >&2; exit 1 ;;
esac

version_ge() {
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, A, "."); split(b, B, ".")
    for (i = 1; i <= 3; i++) {
      av = A[i] + 0; bv = B[i] + 0
      if (av > bv) exit 0
      if (av < bv) exit 1
    }
    exit 0
  }'
}

need() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "ctrl: missing $1" >&2
    exit 1
  }
}

need curl
need tar

pick_node() {
  if [ -n "${CTRL_NODE:-}" ] && [ -x "$CTRL_NODE" ]; then
    printf '%s\n' "$CTRL_NODE"
    return
  fi
  if command -v node >/dev/null 2>&1; then
    got=$(node -p "process.versions.node")
    if version_ge "$got" "$NODE_MIN"; then
      command -v node
      return
    fi
    echo "ctrl: node $got is older than $NODE_MIN; installing $NODE_WANT under $HOME_DIR/node" >&2
  fi
  dest="$HOME_DIR/node"
  mkdir -p "$dest"
  chmod 700 "$dest"
  if [ ! -x "$dest/bin/node" ]; then
    tarball="node-v${NODE_WANT}-${os}-${arch}.tar.gz"
    url="https://nodejs.org/dist/v${NODE_WANT}/${tarball}"
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    echo "ctrl: downloading $url" >&2
    curl -fsSL "$url" -o "$tmp/$tarball"
    tar -xzf "$tmp/$tarball" -C "$tmp"
    rm -rf "$dest"
    mv "$tmp/node-v${NODE_WANT}-${os}-${arch}" "$dest"
    rm -rf "$tmp"
    trap - EXIT
  fi
  printf '%s\n' "$dest/bin/node"
}

fetch_release() {
  api="https://api.github.com/repos/${REPO}/releases/${CHANNEL}"
  meta=$(mktemp)
  curl -fsSL -H "accept: application/vnd.github+json" -H "user-agent: ctrl-install" "$api" -o "$meta"
  tag=$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$meta" | head -1)
  version=${tag#v}
  case "$version" in
    ""|*[!0-9.]*) echo "ctrl: release has no semver tag" >&2; rm -f "$meta"; exit 1 ;;
  esac
  name="ctrl-${version}.tar.gz"
  asset=$("$node" -e '
    const fs = require("fs")
    const release = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
    const name = process.argv[2]
    const wanted = [name, "checksums.txt"]
    const found = {}
    for (const item of release.assets || []) {
      if (wanted.includes(item.name)) found[item.name] = item.browser_download_url
    }
    const missing = wanted.filter((item) => !found[item])
    if (missing.length > 0) {
      process.stderr.write("ctrl: release missing " + missing.join(", ") + "\n")
      process.exit(1)
    }
    process.stdout.write(found[name] + "\n" + found["checksums.txt"] + "\n")
  ' "$meta" "$name")
  archive_url=$(printf '%s\n' "$asset" | sed -n '1p')
  checksum_url=$(printf '%s\n' "$asset" | sed -n '2p')
  rm -f "$meta"
  stage=$(mktemp -d)
  curl -fsSL "$archive_url" -o "$stage/$name"
  curl -fsSL "$checksum_url" -o "$stage/checksums.txt"
  expected=$(awk -v n="$name" '$2 == n { print $1 }' "$stage/checksums.txt")
  [ -n "$expected" ] || { echo "ctrl: checksums.txt has no $name" >&2; exit 1; }
  if command -v shasum >/dev/null 2>&1; then
    actual=$(shasum -a 256 "$stage/$name" | awk '{print $1}')
  else
    actual=$(sha256sum "$stage/$name" | awk '{print $1}')
  fi
  [ "$actual" = "$expected" ] || { echo "ctrl: checksum mismatch for $name" >&2; exit 1; }
  mkdir -p "$HOME_DIR/versions"
  dest="$HOME_DIR/versions/$version"
  rm -rf "$dest.partial"
  mkdir -p "$dest.partial"
  tar -xzf "$stage/$name" -C "$dest.partial"
  unpacked=$(find "$dest.partial" -mindepth 1 -maxdepth 1 -type d | head -1)
  [ -n "$unpacked" ] || unpacked="$dest.partial"
  rm -rf "$dest"
  mv "$unpacked" "$dest"
  rm -rf "$dest.partial" "$stage"
  printf '%s\n' "$dest"
}

write_wrapper() {
  node="$1"
  mkdir -p "$BIN_DIR"
  cat >"$BIN_DIR/ctrl" <<EOF
#!/bin/sh
set -eu
export CTRL_DATA_DIR="\${CTRL_DATA_DIR:-${HOME_DIR}}"
LINK="${HOME_DIR}/current"
ROOT=\$(readlink "\$LINK" 2>/dev/null || true)
[ -n "\$ROOT" ] || { echo "ctrl: \$LINK is not installed" >&2; exit 1; }
exec ${node} "\$ROOT/dist/cli/index.js" "\$@"
EOF
  chmod 755 "$BIN_DIR/ctrl"
}

write_supervisor() {
  node="$1"
  mkdir -p "$BIN_DIR" "$(dirname "$HOME/Library/Logs" 2>/dev/null || printf '%s' "$HOME")"
  cat >"$BIN_DIR/ctrl-supervise.sh" <<EOF
#!/bin/sh
set -u
HOME_DIR="${HOME_DIR}"
export CTRL_DATA_DIR="\${CTRL_DATA_DIR:-\$HOME_DIR}"
ROOT=\$(readlink "\$HOME_DIR/current" 2>/dev/null || true)
[ -n "\$ROOT" ] || { echo "ctrl: \$HOME_DIR/current is not installed" >&2; exit 1; }
NODE="${node}"
PORT="\${CTRL_PORT:-7333}"
HOST="\${CTRL_HOST:-127.0.0.1}"
AGENT="\${CTRL_AGENT:-scout}"
LOG="\${CTRL_LOG:-\$HOME/Library/Logs/ctrl-serve.log}"
mkdir -p "\$(dirname "\$LOG")"
cd "\$ROOT" || exit 1
exec "\$NODE" dist/cli/index.js \\
  --agent "\$AGENT" --port "\$PORT" --host "\$HOST" --workspace "\$ROOT" \\
  >>"\$LOG" 2>&1
EOF
  chmod 755 "$BIN_DIR/ctrl-supervise.sh"
}

install_service() {
  host="${CTRL_HOST:-127.0.0.1}"
  port="${CTRL_PORT:-7333}"
  agent="${CTRL_AGENT:-scout}"
  if [ "$os" = "darwin" ]; then
    plist="$HOME/Library/LaunchAgents/dev.ctrl.serve.plist"
    mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs"
    cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>dev.ctrl.serve</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>${BIN_DIR}/ctrl-supervise.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>WorkingDirectory</key><string>${HOME_DIR}/current</string>
  <key>StandardOutPath</key><string>${HOME}/Library/Logs/ctrl-launchd.log</string>
  <key>StandardErrorPath</key><string>${HOME}/Library/Logs/ctrl-launchd.log</string>
  <key>EnvironmentVariables</key><dict>
    <key>HOME</key><string>${HOME}</string>
    <key>CTRL_HOST</key><string>${host}</string>
    <key>CTRL_PORT</key><string>${port}</string>
    <key>CTRL_AGENT</key><string>${agent}</string>
    <key>CTRL_HOME</key><string>${HOME_DIR}</string>
    <key>CTRL_DATA_DIR</key><string>${HOME_DIR}</string>
    <key>PATH</key><string>${BIN_DIR}:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
</dict></plist>
EOF
    uid=$(id -u)
    launchctl bootout "gui/$uid/dev.ctrl.serve" >/dev/null 2>&1 || true
    launchctl bootstrap "gui/$uid" "$plist"
    launchctl enable "gui/$uid/dev.ctrl.serve" >/dev/null 2>&1 || true
    launchctl kickstart -k "gui/$uid/dev.ctrl.serve"
    return
  fi
  unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$unit_dir"
  cat >"$unit_dir/ctrl.service" <<EOF
[Unit]
Description=ctrl
After=network-online.target

[Service]
ExecStart=${BIN_DIR}/ctrl-supervise.sh
Restart=on-failure
RestartSec=10
WorkingDirectory=${HOME_DIR}/current
Environment=HOME=%h
Environment=CTRL_HOST=${host}
Environment=CTRL_PORT=${port}
Environment=CTRL_AGENT=${agent}
Environment=CTRL_HOME=${HOME_DIR}
Environment=CTRL_DATA_DIR=${HOME_DIR}
Environment=CTRL_LOG=%h/.local/state/ctrl-serve.log

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now ctrl.service
  systemctl --user restart ctrl.service
}

link_current() {
  dest="$1"
  mkdir -p "$HOME_DIR"
  chmod 700 "$HOME_DIR"
  ln -sfn "$dest" "$HOME_DIR/current"
}

node=$(pick_node)
echo "ctrl: using node $node ($("$node" -v))"
dest=$(fetch_release)
link_current "$dest"
write_wrapper "$node"
write_supervisor "$node"
install_service
echo "ctrl: installed $dest"
echo "ctrl: command is ${BIN_DIR}/ctrl (add ${BIN_DIR} to PATH if it is not already)"
echo "ctrl: data root is ${HOME_DIR} (override with CTRL_DATA_DIR; default ~/.ctrl); re-running this script upgrades in place"
echo "ctrl: consider setting CTRL_LOG inside ${HOME_DIR}/logs so logs stay on the data volume"
