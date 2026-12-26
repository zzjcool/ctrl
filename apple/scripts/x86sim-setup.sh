#!/usr/bin/env bash
set -euo pipefail
BASE="${BASE:-/tmp/ios-poc/swiftui-phase0}"
CACHE="${CACHE:-/tmp/ios-poc/x86sim}"
APPIMAGE="${APPIMAGE:-$CACHE/x86sim-0.21.0-x86_64.AppImage}"
CONTAINER="${CONTAINER:-x86sim-phase0}"
IPSW_NAME="iPhone16,2_27.2.1_24B156_Restore.ipsw"
IPSW_URL="https://updates.cdn-apple.com/2026FallFCS/079a8de1-4a8d-4aa2-b5fb-7c33a7ffbf19/$IPSW_NAME"
IPSW_SHA="bfbbe4694096d184db1290fadc0b0e973bc2fe4b392ce53d32c8ce405f9a943f"
RUN_ID="1000:1000"

step() { echo "[$(date -u +%FT%TZ)] $*"; }
mkdir -p "$BASE"/{logs,home,bin,toolchain/ipsw,shots,scripts} "$BASE/home/.local/share"
chown -R "$RUN_ID" "$BASE" 2>/dev/null || true
if ! docker ps -a --format '{{.Names}}' | grep -qx "$CONTAINER"; then
  docker run -d --name "$CONTAINER" --network host --user root \
    --device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor=unconfined \
    --cpus 24 --memory 40g -w /work \
    -v "$BASE":/work -v "$CACHE":/x86sim:ro \
    ubuntu:24.04 sleep infinity >/dev/null
fi
if ! docker exec "$CONTAINER" id ubuntu >/dev/null 2>&1; then
  docker exec "$CONTAINER" bash -c 'useradd -m -u 1000 -s /bin/bash ubuntu; usermod -aG fuse ubuntu 2>/dev/null || true; mkdir -p /work/home; chown -R 1000:1000 /work'
  step apt-start
  docker exec "$CONTAINER" bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq ca-certificates curl wget git xz-utils bzip2 libbz2-dev zip unzip python3 python3-venv python3-pip pkg-config build-essential cmake autoconf automake libtool libtool-bin libusb-1.0-0-dev libcurl4-openssl-dev libssl-dev liblzma-dev libxml2-dev libsqlite3-dev libvulkan1 libx11-6 libxrandr2 libxext6 libncurses6 libncursesw6 libncurses-dev libedit2 libedit-dev libfuse3-dev fuse3 librsvg2-bin poppler-utils aria2 flex bison gettext texinfo ninja-build' > "$BASE/logs/apt.log" 2>&1
  docker exec "$CONTAINER" bash -c 'set -e; mkdir -p /work/src/libimob && cd /work/src/libimob; export PKG_CONFIG_PATH=/usr/local/lib/pkgconfig; build() { name=$1; ver=$2; if [ -f /usr/local/lib/lib${name}.la ] || [ -f /usr/local/lib/pkgconfig/${name}.pc ]; then return; fi; curl -fsSL -o $name.tar.bz2 https://github.com/libimobiledevice/$name/releases/download/$ver/$name-$ver.tar.bz2; tar xjf $name.tar.bz2; cd $name-$ver; ./configure --prefix=/usr/local --without-cython >/dev/null; make -j8 >/dev/null; make install >/dev/null; cd ..; }; build libplist 2.8.1; build libimobiledevice-glue 1.3.3; build libusbmuxd 2.1.1; build libtatsu 1.1.1; build libimobiledevice 1.4.0; ldconfig' > "$BASE/logs/libimob.log" 2>&1
fi
if [ ! -x "$BASE/x86sim-root/squashfs-root/AppRun" ]; then
  step appimage-extract
  docker exec -u ubuntu -e HOME=/work/home "$CONTAINER" bash -c 'set -e; mkdir -p /work/x86sim-root; cd /work/x86sim-root; /x86sim/x86sim-0.21.0-x86_64.AppImage --appimage-extract > /work/logs/appimage-extract.log 2>&1; ln -sfn /work/x86sim-root/squashfs-root/AppRun /work/bin/x86sim'
fi
X="export PATH=/work/bin:\$PATH; export HOME=/work/home;"
if [ ! -x "$BASE/home/.local/share/x86sim-dev/swift/usr/bin/swift" ]; then
  step swift-setup
  docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim dev setup swift" > "$BASE/logs/swift-setup.log" 2>&1
fi
if [ ! -d "$BASE/home/.local/share/x86sim/runtimes/ios-27.2-24B8117-arm64" ]; then
  step runtime-fetch
  docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim runtime fetch 24B8117" > "$BASE/logs/runtime-fetch.log" 2>&1
fi
if [ ! -f "$BASE/toolchain/ipsw/$IPSW_NAME" ]; then
  step ipsw-download
  docker exec -u ubuntu "$CONTAINER" bash -c "aria2c -x16 -s16 -k1M --file-allocation=none -d /work/toolchain/ipsw -o $IPSW_NAME '$IPSW_URL'" > "$BASE/logs/ipsw-download.log" 2>&1
fi
if ! sha256sum "$BASE/toolchain/ipsw/$IPSW_NAME" | grep -q "^$IPSW_SHA"; then
  echo "IPSW checksum mismatch" >&2
  exit 1
fi
DSC="$BASE/home/.local/share/omarchy-apple-dev/sdk-free/cache/dsc/24B156__iPhone16,2"
if [ ! -d "$DSC" ]; then
  step toolchain-bootstrap
  docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim dev setup toolchain --mode no-xcode --device iPhone16,2 --ipsw=24B156" > "$BASE/logs/toolchain-bootstrap.log" 2>&1 || true
  APFS_FUSE=$(docker exec "$CONTAINER" bash -c "find /work/home/.cache/omarchy-apple-dev -path '*/build/apfs-fuse' -type f | head -1" | tr -d '\r\n')
  if [ -z "$APFS_FUSE" ]; then
    echo "apfs-fuse was not built" >&2
    exit 1
  fi
  step dsc-extract
  mkdir -p "$BASE/toolchain/dsc-extract"
  chown -R "$RUN_ID" "$BASE/toolchain/dsc-extract"
  docker exec -u ubuntu -e HOME=/work/home "$CONTAINER" bash -c "export PATH=/work/home/.local/bin:/usr/bin:/bin; export IPSW_APFS_FUSE_PATH='$APFS_FUSE'; ipsw extract --dyld --dyld-arch arm64e -o /work/toolchain/dsc-extract /work/toolchain/ipsw/$IPSW_NAME" > "$BASE/logs/ipsw-extract.log" 2>&1
  mkdir -p "$BASE/home/.local/share/omarchy-apple-dev/sdk-free/cache/dsc"
  rm -rf "$DSC"
  mv "$BASE/toolchain/dsc-extract/24B156__iPhone16,2" "$DSC"
  chown -R "$RUN_ID" "$DSC"
fi
step sysroot-build
docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim dev setup toolchain --mode no-xcode --device iPhone16,2 --ipsw=24B156" > "$BASE/logs/nosdk-setup.log" 2>&1
step sysroot-done
if ! docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim device inspect phase0 >/dev/null 2>&1"; then
  docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim device create --model 'iPhone 17 Pro' phase0" > "$BASE/logs/device-create.log" 2>&1
fi
step boot
docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim aot --device phase0 sim start" > "$BASE/logs/boot.log" 2>&1 &
docker exec -u ubuntu "$CONTAINER" bash -c "$X x86sim --phone phase0 wait home 240" > "$BASE/logs/wait-home.log" 2>&1
step ready
