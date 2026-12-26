#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
X86SIM="${X86SIM:-x86sim}"
PHONE="${PHONE:-phase0}"
OUT="${1:-/tmp/ios-poc/swiftui-phase0/poc-build}"
APP="$OUT/Phase0Probe.app"
BIN="$APP/Phase0Probe"
FIXTURES="$HERE/../fixtures"
mkdir -p "$APP"
eval "$("$X86SIM" dev env 2>/dev/null)"
SDK="$HOME/.local/share/omarchy-apple-dev/sdk-free"
SWIFTC="$HOME/.local/share/x86sim-dev/swift/usr/bin/swiftc"
SHIMS_MAP=$(find "$HOME/.local/share/x86sim-dev/toolchains" -path '*/usr/lib/swift/shims/module.modulemap' | head -1)
SHIMS_DIR="$(dirname "$SHIMS_MAP")"
"$X86SIM" dev nosdk cc -fobjc-arc -c "$HERE/Phase0Net.m" -o "$OUT/Phase0Net.o"
"$SWIFTC" -O -wmo -parse-as-library -enable-bare-slash-regex -target arm64-apple-ios17.0 -sdk "$SDK/iPhoneOS.sdk" -resource-dir "$SDK/swift/res" -swift-version 5 -I "$SDK/swift/ovl" -I "$SDK/swift/darwin/usr/include" -Xcc -isystem -Xcc "$SDK/swift/darwin/usr/include" -I "$SDK/swift/sdkm/ovlshims" -F "$SDK/swift/sdkm/Frameworks" -Xcc -F -Xcc "$SDK/swift/sdkm/Frameworks" -Xcc -fapinotes-modules -Xcc -fapinotes -Xcc -fmodule-map-file="$SHIMS_MAP" -Xcc -I"$SHIMS_DIR" -Xcc -isystem -Xcc "$SDK/iPhoneOS.sdk/usr/include" -I "$SDK/swift/swiftui" -emit-object -o "$OUT/Phase0Probe.o" "$HERE/Phase0Probe.swift"
"$SDK/toolset/ld64.lld" -arch arm64 -platform_version ios 17.0 26.0 -syslibroot "$SDK/iPhoneOS.sdk" -L"$SDK/iPhoneOS.sdk/usr/lib" -L"$SDK/iPhoneOS.sdk/usr/lib/swift" -lSystem -lobjc -lswiftCore -lswift_Concurrency -lswift_StringProcessing -lswift_RegexParser -lswiftDispatch -lswiftFoundation -lswiftObjectiveC -lswiftCoreFoundation -framework Foundation -framework SwiftUI -framework SwiftUICore -framework Combine -rpath /usr/lib/swift -o "$BIN" "$OUT/Phase0Probe.o" "$OUT/Phase0Net.o"
cp "$HERE/Info.plist" "$APP/Info.plist"
cp "$FIXTURES/sample.mp4" "$APP/sample.mp4"
cp "$FIXTURES/sample.webm" "$APP/sample.webm"
cp "$FIXTURES/sample.3gp" "$APP/sample.3gp"
cp "$FIXTURES/pixel.png" "$APP/pixel.png"
cp "$FIXTURES/sample.txt" "$APP/sample.txt"
TOKEN_FILE="${CTRL_AUTH_TOKEN_FILE:-/root/.ctrl/auth-token}"
if [ -f "$TOKEN_FILE" ]; then
  TOKEN="$(tr -d '\r\n' < "$TOKEN_FILE")"
  python3 - "$APP/Info.plist" "$TOKEN" <<'PY'
import plistlib, sys
path, token = sys.argv[1], sys.argv[2]
with open(path, 'rb') as f:
    data = plistlib.load(f)
data['CtrlRealToken'] = token
with open(path, 'wb') as f:
    plistlib.dump(data, f)
PY
fi
"$X86SIM" --phone "$PHONE" install "$APP"
"$X86SIM" --phone "$PHONE" launch dev.ctrl.poc.phase0probe
printf '%s\n' "$APP"
