#!/usr/bin/env bash
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
X86SIM="${X86SIM:-x86sim}"
OUT="${1:-/tmp/ios-poc/swiftui-phase1/build}"
APP="$OUT/Phase1Probe.app"
BIN="$APP/Phase1Probe"
REAL_TOKEN_FILE="${CTRL_AUTH_TOKEN_FILE:-/root/.ctrl/auth-token}"
MOCK_TOKEN_FILE="${CTRL_MOCK_TOKEN_FILE:-/work/phase1/mock-token}"
ISOLATED_TOKEN_FILE="${CTRL_ISOLATED_TOKEN_FILE:-/work/phase1/isolated-token}"
rm -rf "$APP"
mkdir -p "$APP"
eval "$("$X86SIM" dev env 2>/dev/null)"
SDK="$HOME/.local/share/omarchy-apple-dev/sdk-free"
SWIFTC="$HOME/.local/share/x86sim-dev/swift/usr/bin/swiftc"
SHIMS_MAP=$(find "$HOME/.local/share/x86sim-dev/toolchains" -path '*/usr/lib/swift/shims/module.modulemap' | head -1)
SHIMS_DIR="$(dirname "$SHIMS_MAP")"
printf '[build] cc -fobjc-arc -c %s -o %s\n' "$HERE/Phase1Net.m" "$OUT/Phase1Net.o"
"$X86SIM" dev nosdk cc -fobjc-arc -c "$HERE/Phase1Net.m" -o "$OUT/Phase1Net.o"
printf '[build] swiftc -O -wmo -parse-as-library -enable-bare-slash-regex -target arm64-apple-ios17.0 -sdk %s -resource-dir %s -swift-version 5 -emit-object %s\n' "$SDK/iPhoneOS.sdk" "$SDK/swift/res" "$HERE/Phase1Probe.swift"
"$SWIFTC" -O -wmo -parse-as-library -enable-bare-slash-regex -target arm64-apple-ios17.0 -sdk "$SDK/iPhoneOS.sdk" -resource-dir "$SDK/swift/res" -swift-version 5 -I "$SDK/swift/ovl" -I "$SDK/swift/darwin/usr/include" -Xcc -isystem -Xcc "$SDK/swift/darwin/usr/include" -I "$SDK/swift/sdkm/ovlshims" -F "$SDK/swift/sdkm/Frameworks" -Xcc -F -Xcc "$SDK/swift/sdkm/Frameworks" -Xcc -fapinotes-modules -Xcc -fapinotes -Xcc -fmodule-map-file="$SHIMS_MAP" -Xcc -I"$SHIMS_DIR" -Xcc -isystem -Xcc "$SDK/iPhoneOS.sdk/usr/include" -I "$SDK/swift/swiftui" -emit-object -o "$OUT/Phase1Probe.o" "$HERE/Phase1Probe.swift"
printf '[build] ld64.lld -arch arm64 -platform_version ios 17.0 26.0 -framework Foundation -framework SwiftUI -framework SwiftUICore -framework Combine -o %s\n' "$BIN"
"$SDK/toolset/ld64.lld" -arch arm64 -platform_version ios 17.0 26.0 -syslibroot "$SDK/iPhoneOS.sdk" -L"$SDK/iPhoneOS.sdk/usr/lib" -L"$SDK/iPhoneOS.sdk/usr/lib/swift" -lSystem -lobjc -lswiftCore -lswift_Concurrency -lswift_StringProcessing -lswift_RegexParser -lswiftDispatch -lswiftFoundation -lswiftObjectiveC -lswiftCoreFoundation -framework Foundation -framework SwiftUI -framework SwiftUICore -framework Combine -rpath /usr/lib/swift -o "$BIN" "$OUT/Phase1Probe.o" "$OUT/Phase1Net.o"
cp "$HERE/Info.plist" "$APP/Info.plist"
python3 - "$APP/Info.plist" "$REAL_TOKEN_FILE" "$MOCK_TOKEN_FILE" "$ISOLATED_TOKEN_FILE" <<'PY'
import os, plistlib, sys
path = sys.argv[1]
pairs = [("CtrlRealToken", sys.argv[2]), ("CtrlMockToken", sys.argv[3]), ("CtrlIsolatedToken", sys.argv[4])]
with open(path, "rb") as handle:
    data = plistlib.load(handle)
report = []
for key, token_path in pairs:
    token = ""
    if token_path and os.path.isfile(token_path):
        with open(token_path, "r", encoding="utf-8") as handle:
            token = handle.read().strip()
    data[key] = token
    report.append(f"{key[4:-5].lower()}={'present' if token else 'absent'}")
with open(path, "wb") as handle:
    plistlib.dump(data, handle)
print("[build] tokens " + " ".join(report))
PY
printf '%s\n' "$APP"
