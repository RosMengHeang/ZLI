#!/usr/bin/env bash
# Builds ZLI Remote in demo mode for the iOS Simulator and captures every screen and the Live Activity.
#
#   ios.sh build <out>     expo prebuild, pod install, and a simulator build
#   ios.sh capture <out>   boots the simulator and saves <out>/<screen>-<light|dark>.png
#
# Needs macOS with Xcode 26, CocoaPods, Maestro, and `pnpm install` run in v2/.
#
# PREVIEW_NATIVE_CACHE names a folder that holds a native build from the same native fingerprint
# (see native-key.sh). When it holds an app, build only bundles the JavaScript again and puts it in
# that app, which takes a minute or two instead of a full Xcode build. Without one, or when
# PREVIEW_FORCE_FULL=1 or any step of that path fails, it does the full build and leaves a copy there.
# PREVIEW_THEMES picks the appearances capture walks, "light dark" by default.
set -euo pipefail

STEP="${1:?usage: ios.sh build|capture <out>}"
mkdir -p "${2:?usage: ios.sh build|capture <out>}"
OUT="$(cd "$2" && pwd)"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(dirname "$HERE")"
DEVICE="${PREVIEW_IOS_DEVICE:-iPhone 17}"
# Keep DerivedData outside ios/ so `expo prebuild --clean` does not wipe local incremental builds.
DERIVED="${PREVIEW_DERIVED_DATA:-$HOME/.cache/zli-ios-derived}"
BUNDLE_ID=dev.zli.remote

log() { printf '\n== %s\n' "$*"; }

resolve_udid() {
  xcrun simctl list devices available -j | DEVICE="$DEVICE" node -e '
    const { devices } = JSON.parse(require("fs").readFileSync(0, "utf8"));
    const ios = Object.entries(devices).filter(([runtime]) => runtime.includes("iOS")).sort().reverse();
    const match = ios.flatMap(([, list]) => list).find((device) => device.name === process.env.DEVICE);
    if (match) console.log(match.udid);
  '
}

# Hermes bytecode files start with this magic number, little-endian.
is_hermes_bytecode() {
  [ "$(head -c 8 "$1" | od -An -tx1 | tr -d ' \n')" = "c61fbc03c103191f" ]
}

hermesc_path() {
  node -e '
    const path = require("node:path");
    const rn = path.dirname(require.resolve("react-native/package.json"));
    const pkg = require.resolve("hermes-compiler/package.json", { paths: [rn] });
    console.log(path.join(path.dirname(pkg), "hermesc", process.argv[1], "hermesc"));
  ' "$1"
}

# Puts a fresh JavaScript bundle into the cached app. The bundle is made the way the Xcode phase makes it:
# export:embed, then hermesc when the cached app runs bytecode.
fast_build() {
  local cache="$1" cached app tmp hermesc
  cached="$(find "$cache" -maxdepth 1 -name '*.app' | head -n 1)"
  [ -n "$cached" ] || return 1
  app="$DERIVED/Build/Products/Release-iphonesimulator/$(basename "$cached")"
  # This runs as an `if` condition, where `set -e` is off, so every step checks its own result.
  rm -rf "$app" || return 1
  mkdir -p "$(dirname "$app")" || return 1
  cp -R "$cached" "$app" || return 1
  tmp="$(mktemp -d)" || return 1

  log "Bundling the JavaScript into the cached native build (log: $OUT/bundle.log)"
  pnpm exec expo export:embed --entry-file "$APP_DIR/index.ts" --platform ios --dev false --reset-cache \
    --bundle-output "$tmp/main.jsbundle" --assets-dest "$app" --minify false > "$OUT/bundle.log" 2>&1 || {
    tail -n 40 "$OUT/bundle.log"
    return 1
  }
  if is_hermes_bytecode "$cached/main.jsbundle"; then
    hermesc="$(hermesc_path osx-bin)"
    [ -x "$hermesc" ] || { echo "hermesc not found at $hermesc"; return 1; }
    "$hermesc" -emit-binary -max-diagnostic-width=80 -O -out "$app/main.jsbundle" "$tmp/main.jsbundle" \
      >> "$OUT/bundle.log" 2>&1 || return 1
    is_hermes_bytecode "$app/main.jsbundle" || return 1
  else
    cp "$tmp/main.jsbundle" "$app/main.jsbundle" || return 1
  fi
  # Changing the bundle breaks the app's ad-hoc signature. The widget extension inside is untouched.
  codesign --force --sign - --preserve-metadata=identifier,entitlements,flags "$app" || return 1
  rm -rf "$tmp"
  echo "$app" > "$OUT/app-path.txt" || return 1
}

build() {
  cd "$APP_DIR"
  export CI=1 EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_ZLI_DEMO=1
  # The Xcode phase that bundles the JavaScript does not always pass this shell's environment on.
  printf 'EXPO_PUBLIC_ZLI_DEMO=1\n' > .env.local
  trap 'rm -f "$APP_DIR/.env.local"' EXIT

  # Trigger simulator boot early so it finishes while xcodebuild runs (bootstatus waits in capture).
  local udid
  udid="$(resolve_udid || true)"
  if [ -n "$udid" ]; then
    log "Pre-booting $DEVICE ($udid)"
    xcrun simctl boot "$udid" 2>/dev/null || true
  fi

  local cache="${PREVIEW_NATIVE_CACHE:-}"
  if [ -n "$cache" ] && [ "${PREVIEW_FORCE_FULL:-0}" != 1 ] && [ -d "$cache" ]; then
    if fast_build "$cache"; then
      echo fast > "$OUT/build-mode.txt"
      log "Built $(cat "$OUT/app-path.txt") from the cached native build"
      return 0
    fi
    log "Reusing the cached native build failed, so building everything"
  fi

  log "Generating the iOS project"
  pnpm exec expo prebuild --platform ios --clean --no-install
  (cd ios && pod install)
  local workspace scheme
  workspace="$(find ios -maxdepth 1 -name '*.xcworkspace' | head -n 1)"
  scheme="$(basename "$workspace" .xcworkspace)"

  log "Building $scheme for the simulator (log: $OUT/xcodebuild.log)"
  # Release keeps the embedded JS bundle and Live Activity entitlements; disabling whole-module
  # optimization (-Onone / -O0) with incremental Swift mode cuts simulator compile time dramatically.
  if ! xcodebuild -workspace "$workspace" -scheme "$scheme" -configuration Release -sdk iphonesimulator \
    -destination "generic/platform=iOS Simulator" -derivedDataPath "$DERIVED" \
    CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= \
    COMPILER_INDEX_STORE_ENABLE=NO ONLY_ACTIVE_ARCH=YES ARCHS="$(uname -m)" \
    SWIFT_OPTIMIZATION_LEVEL=-Onone GCC_OPTIMIZATION_LEVEL=0 SWIFT_COMPILATION_MODE=incremental \
    build > "$OUT/xcodebuild.log" 2>&1; then
    grep -E "error:|BUILD FAILED" "$OUT/xcodebuild.log" | head -n 40 || true
    tail -n 60 "$OUT/xcodebuild.log"
    exit 1
  fi
  find "$DERIVED/Build/Products/Release-iphonesimulator" -maxdepth 1 -name '*.app' | head -n 1 > "$OUT/app-path.txt"
  echo full > "$OUT/build-mode.txt"
  if [ -n "$cache" ]; then
    rm -rf "$cache"
    mkdir -p "$cache"
    cp -R "$(cat "$OUT/app-path.txt")" "$cache/"
  fi
  log "Built $(cat "$OUT/app-path.txt")"
}

# Maestro keeps screenshots inside its own output folder, so they are copied out once the flow ends.
# A CI simulator sometimes starts Maestro's driver too slowly or drops input, so a failed flow runs once more.
flow() {
  local dir="$OUT/maestro/$1-$2" status=0 attempt
  for attempt in 1 2; do
    status=0
    maestro test -e THEME="$2" --test-output-dir "$dir" "$HERE/flows/$1.yaml" || status=$?
    [ "$status" -eq 0 ] && break
    echo "Flow $1 ($2) failed on attempt $attempt"
  done
  if [ "$status" -ne 0 ]; then xcrun simctl io booted screenshot "$dir/failed.png" > /dev/null 2>&1 || true; fi
  find "$dir" -name "*-$2.png" -exec cp {} "$OUT/" \;
  return "$status"
}

capture() {
  local app udid failed=0
  # The first start of Maestro's XCTest driver on a fresh simulator can take minutes on CI.
  export MAESTRO_DRIVER_STARTUP_TIMEOUT="${MAESTRO_DRIVER_STARTUP_TIMEOUT:-300000}"
  app="$(cat "$OUT/app-path.txt")"
  udid="$(resolve_udid)"
  if [ -z "$udid" ]; then
    echo "No available simulator named $DEVICE:" >&2
    xcrun simctl list devices available >&2
    exit 1
  fi

  log "Waiting for $DEVICE ($udid)"
  xcrun simctl boot "$udid" 2>/dev/null || true
  xcrun simctl bootstatus "$udid" -b
  xcrun simctl status_bar "$udid" override --time 9:41 --dataNetwork wifi --wifiMode active --wifiBars 3 \
    --cellularMode active --cellularBars 4 --batteryState charged --batteryLevel 100
  xcrun simctl install "$udid" "$app"

  for theme in ${PREVIEW_THEMES:-light dark}; do
    log "Screens and Live Activity, $theme"
    xcrun simctl ui "$udid" appearance "$theme"
    flow ios "$theme" || failed=1
  done
  xcrun simctl terminate "$udid" "$BUNDLE_ID" 2>/dev/null || true
  # A crash at launch only shows up as a missing screen, so the reports and their reason go along too.
  local report
  for report in "$HOME"/Library/Logs/DiagnosticReports/ZLIRemote*.ips; do
    [ -e "$report" ] || continue
    cp "$report" "$OUT/maestro/"
    echo "Crash report $(basename "$report"):"
    grep -oE '"(indicator|details)" *: *(\[[^]]*\]|"[^"]*")' "$report" | head -n 4 || true
  done
  ls -1 "$OUT"/*.png 2>/dev/null || true
  return "$failed"
}

case "$STEP" in
  build) build ;;
  capture) capture ;;
  *) echo "usage: ios.sh build|capture <out>" >&2; exit 2 ;;
esac
