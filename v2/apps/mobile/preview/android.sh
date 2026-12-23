#!/usr/bin/env bash
# Builds ZLI Remote in demo mode for an Android emulator and captures every screen and the live status.
#
#   android.sh build <out>     expo prebuild and a release APK for x86_64
#   android.sh capture <out>   installs it on the running emulator and saves <out>/<screen>-<light|dark>.png
#
# Needs JDK 17, the Android SDK, Maestro, and `pnpm install` run in v2/. Capture expects one emulator
# on adb, Android 16 QPR2 (API 36.1) to show the status bar chip.
#
# PREVIEW_NATIVE_CACHE names a folder that holds an APK from the same native fingerprint (see
# native-key.sh). When it holds one, build only bundles the JavaScript again and puts it in that APK,
# which takes a minute or two instead of a full Gradle build. Without one, or when PREVIEW_FORCE_FULL=1
# or any step of that path fails, it does the full build and leaves a copy there.
# PREVIEW_THEMES picks the appearances capture walks, "light dark" by default.
set -euo pipefail

STEP="${1:?usage: android.sh build|capture <out>}"
mkdir -p "${2:?usage: android.sh build|capture <out>}"
OUT="$(cd "$2" && pwd)"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(dirname "$HERE")"
APK="$APP_DIR/android/app/build/outputs/apk/release/app-release.apk"
PACKAGE=dev.zli.remote

log() { printf '\n== %s\n' "$*"; }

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

# Puts a fresh JavaScript bundle into the cached APK, made the way Gradle's bundling task makes it:
# export:embed, then hermesc when the cached APK runs bytecode. The APK's images are left as they are,
# which is safe because native-key.sh puts the app's assets and the lockfile into the cache key.
# This runs as an `if` condition, where `set -e` is off, so every step checks its own result.
fast_build() {
  local cache="$1" tmp tools hermesc
  [ -f "$cache/app-release.apk" ] || return 1
  tools="$(ls -d "$ANDROID_HOME"/build-tools/* 2>/dev/null | sort -V | tail -n 1)"
  [ -x "$tools/zipalign" ] && [ -x "$tools/apksigner" ] || { echo "No zipalign or apksigner in $tools"; return 1; }
  tmp="$(mktemp -d)" || return 1
  mkdir -p "$tmp/apk/assets" "$tmp/res" || return 1

  log "Bundling the JavaScript into the cached native build (log: $OUT/bundle.log)"
  pnpm exec expo export:embed --entry-file "$APP_DIR/index.ts" --platform android --dev false --reset-cache \
    --bundle-output "$tmp/index.android.bundle" --assets-dest "$tmp/res" --minify false > "$OUT/bundle.log" 2>&1 || {
    tail -n 40 "$OUT/bundle.log"
    return 1
  }
  unzip -p "$cache/app-release.apk" assets/index.android.bundle > "$tmp/old.bundle" || return 1
  if is_hermes_bytecode "$tmp/old.bundle"; then
    hermesc="$(hermesc_path linux64-bin)"
    [ -x "$hermesc" ] || { echo "hermesc not found at $hermesc"; return 1; }
    "$hermesc" -emit-binary -max-diagnostic-width=80 -O -out "$tmp/apk/assets/index.android.bundle" \
      "$tmp/index.android.bundle" >> "$OUT/bundle.log" 2>&1 || return 1
    is_hermes_bytecode "$tmp/apk/assets/index.android.bundle" || return 1
  else
    cp "$tmp/index.android.bundle" "$tmp/apk/assets/index.android.bundle" || return 1
  fi

  # Copies every entry but the bundle as it was, then the new bundle stored uncompressed. The old
  # signature files are left out because apksigner writes new ones.
  python3 - "$cache/app-release.apk" "$tmp/unsigned.apk" "$tmp/apk/assets/index.android.bundle" <<'PY' || return 1
import re
import sys
import zipfile

src, dst, bundle = sys.argv[1:]
name = "assets/index.android.bundle"
signature = re.compile(r"^META-INF/[^/]+\.(SF|RSA|DSA|EC|MF)$")
with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w") as zout:
    for info in zin.infolist():
        if info.filename == name or signature.match(info.filename):
            continue
        zout.writestr(info, zin.read(info.filename), compress_type=info.compress_type)
    zout.write(bundle, name, compress_type=zipfile.ZIP_STORED)
PY
  mkdir -p "$(dirname "$APK")" || return 1
  "$tools/zipalign" -p -f 4 "$tmp/unsigned.apk" "$tmp/aligned.apk" || return 1
  # Any key installs on a fresh emulator; the cached debug key keeps it the same as the full build.
  "$tools/apksigner" sign --ks "$cache/debug.keystore" --ks-pass pass:android --ks-key-alias androiddebugkey \
    --key-pass pass:android --out "$APK" "$tmp/aligned.apk" || return 1
  rm -rf "$tmp"
}

build() {
  cd "$APP_DIR"
  export CI=1 EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_ZLI_DEMO=1
  # Gradle's bundling task does not always pass this shell's environment on.
  printf 'EXPO_PUBLIC_ZLI_DEMO=1\n' > .env.local
  trap 'rm -f "$APP_DIR/.env.local"' EXIT

  local cache="${PREVIEW_NATIVE_CACHE:-}"
  if [ -n "$cache" ] && [ "${PREVIEW_FORCE_FULL:-0}" != 1 ] && [ -d "$cache" ]; then
    if fast_build "$cache"; then
      echo fast > "$OUT/build-mode.txt"
      log "Built $APK from the cached native build"
      return 0
    fi
    log "Reusing the cached native build failed, so building everything"
  fi

  log "Generating the Android project"
  pnpm exec expo prebuild --platform android --clean --no-install

  log "Building the release APK (log: $OUT/gradle.log)"
  # The template signs release builds with the debug key, which is all an emulator needs.
  # --build-cache lets Gradle reuse cached task outputs restored by setup-gradle.
  if ! (cd android && ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --no-daemon --build-cache --console=plain) \
    > "$OUT/gradle.log" 2>&1; then
    grep -E "^e: |error:|FAILURE|What went wrong" -A 4 "$OUT/gradle.log" | head -n 60 || true
    tail -n 60 "$OUT/gradle.log"
    exit 1
  fi
  echo full > "$OUT/build-mode.txt"
  if [ -n "$cache" ] && [ -f android/app/debug.keystore ]; then
    rm -rf "$cache"
    mkdir -p "$cache"
    cp "$APK" "$cache/app-release.apk"
    cp android/app/debug.keystore "$cache/debug.keystore"
  fi
  log "Built $APK"
}

shot() {
  adb exec-out screencap -p > "$OUT/$1.png"
}

# sys.boot_completed can be set while SurfaceFlinger and the system server are still restarting.
settle() {
  local _ last="" now steady=0
  for _ in $(seq 60); do
    now="$(adb shell pidof surfaceflinger 2> /dev/null | tr -d '\r')"
    if [ -n "$now" ] && [ "$now" = "$last" ] && adb shell pm path android > /dev/null 2>&1; then
      steady=$((steady + 1))
      if [ "$steady" -ge 5 ]; then return 0; fi
    else
      steady=0
    fi
    last="$now"
    sleep 3
  done
  echo "The emulator kept restarting its system services" >&2
}

# Android can ignore the first request to leave the lock screen while it is busy, so this asks again.
unlock() {
  local _ policy
  for _ in 1 2 3 4 5; do
    adb shell input keyevent KEYCODE_WAKEUP
    adb shell wm dismiss-keyguard
    sleep 2
    policy="$(adb shell dumpsys window policy 2> /dev/null || true)"
    if [[ "$policy" != *" showing=true"* ]]; then return 0; fi
    echo "The lock screen is still showing"
  done
}

# The first launch after a cold boot can sit on a blank screen for minutes while the system compiles
# the app, so the app starts once before any flow waits on it.
warm_up() {
  local _
  adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1 || true
  for _ in $(seq 30); do
    if adb shell dumpsys activity activities 2> /dev/null | grep -q "ResumedActivity.*$PACKAGE"; then break; fi
    sleep 2
  done
  sleep 5
  adb shell am force-stop "$PACKAGE" || true
}

# Answers "System UI isn't responding" when the box came up while the emulator was still booting. Only that one: a box
# about ZLI itself has to fail the flow.
answer_system_box() {
  local _ box windows
  for _ in 1 2 3; do
    windows="$(adb shell dumpsys window windows 2> /dev/null || true)"
    if [[ "$windows" != *"Application Not Responding: com.android.systemui"* ]]; then return 0; fi
    echo "System UI stopped responding, so its box is answered with Wait"
    adb shell uiautomator dump /sdcard/window.xml > /dev/null 2>&1 || true
    box="$(adb exec-out cat /sdcard/window.xml 2> /dev/null | tr '>' '\n' | grep 'android:id/aerr_wait' \
      | sed -nE 's/.*bounds="\[([0-9]+),([0-9]+)\]\[([0-9]+),([0-9]+)\]".*/\1 \2 \3 \4/p' | head -n 1)" || true
    if [ -n "$box" ]; then
      # shellcheck disable=SC2086
      set -- $box
      adb shell input tap $((($1 + $3) / 2)) $((($2 + $4) / 2)) || true
    fi
    sleep 3
  done
}

# Maestro keeps screenshots inside its own output folder, so they are copied out once the flow ends.
# An emulator sometimes drops input or starts the app slowly, so a failed flow runs once more.
flow() {
  local dir="$OUT/maestro/$1-$2" status=0 attempt
  for attempt in 1 2; do
    status=0
    answer_system_box
    unlock
    maestro test -e THEME="$2" --test-output-dir "$dir" "$HERE/flows/$1.yaml" || status=$?
    [ "$status" -eq 0 ] && break
    echo "Flow $1 ($2) failed on attempt $attempt"
  done
  if [ "$status" -ne 0 ]; then adb exec-out screencap -p > "$dir/failed.png" || true; fi
  find "$dir" -name "*-$2.png" -exec cp {} "$OUT/" \;
  return "$status"
}

# Waits for the live status notification, which shows once the demo desktop answers.
live_notification() {
  local _
  for _ in $(seq 30); do
    if adb shell dumpsys notification --noredact | grep -q "pkg=$PACKAGE.*id=1001"; then return 0; fi
    sleep 1
  done
  echo "The live status notification did not show up" >&2
  return 1
}

live_status() {
  local theme="$1"
  unlock
  adb shell am force-stop "$PACKAGE"
  adb shell monkey -p "$PACKAGE" -c android.intent.category.LAUNCHER 1 > /dev/null
  local status=0
  live_notification || status=1
  {
    adb shell dumpsys activity services "$PACKAGE"
    adb shell dumpsys package "$PACKAGE" | grep -i "notification"
    adb shell dumpsys notification --noredact | grep -A 30 "pkg=$PACKAGE"
  } > "$OUT/maestro/live-$theme.txt" 2>&1 || true
  adb shell input keyevent KEYCODE_HOME
  sleep 3
  shot "chip-$theme"
  adb shell cmd statusbar expand-notifications
  sleep 3
  shot "shade-$theme"
  adb shell cmd statusbar collapse
  sleep 1
  adb shell locksettings set-disabled false || true
  adb shell input keyevent KEYCODE_SLEEP
  sleep 2
  adb shell input keyevent KEYCODE_WAKEUP
  sleep 3
  shot "lock-$theme"
  unlock
  adb shell locksettings set-disabled true || true
  return "$status"
}

capture() {
  local failed=0
  adb wait-for-device
  # A busy emulator can say "System UI isn't responding" over the app, and that box stays until someone answers it.
  # Without it Android restarts what hung. If that is ZLI, its screen is gone and the flow still fails.
  # This stops new boxes only, so it is set as early as it can be, and again once the system is steady.
  adb shell settings put global hide_error_dialogs 1 || true
  settle
  adb shell settings put global hide_error_dialogs 1
  log "Installing $APK"
  # The package service can still drop installs for a while after the emulator reports it has booted.
  local attempt
  for attempt in 1 2 3 4 5 6; do
    if adb install -r "$APK"; then break; fi
    if [ "$attempt" -eq 6 ]; then exit 1; fi
    sleep 15
  done
  adb shell pm grant "$PACKAGE" android.permission.POST_NOTIFICATIONS || true
  # The lock screen is on only while live_status takes its picture. Left on, it can come back when System UI
  # restarts, and it covers the app.
  adb shell locksettings set-disabled true || true

  unlock
  warm_up
  for theme in ${PREVIEW_THEMES:-light dark}; do
    log "Screens, $theme"
    if [ "$theme" = dark ]; then adb shell cmd uimode night yes; else adb shell cmd uimode night no; fi
    sleep 2
    unlock
    flow screens "$theme" || failed=1
    log "Live status, $theme"
    live_status "$theme" || failed=1
  done
  adb shell am force-stop "$PACKAGE" || true
  # Uploaded with the artifact only, for when a screen or the notification goes missing.
  adb logcat -d > "$OUT/logcat.txt" 2>&1 || true
  adb shell dumpsys notification --noredact > "$OUT/notifications.txt" 2>&1 || true
  ls -1 "$OUT"/*.png 2>/dev/null || true
  # The emulator can hang while it shuts down after this script ends, which keeps the workflow step
  # running. The workflow reads the result from this file instead of from the step.
  echo "$failed" > "$OUT/capture-status"
  return "$failed"
}

case "$STEP" in
  build) build ;;
  capture) capture ;;
  *) echo "usage: android.sh build|capture <out>" >&2; exit 2 ;;
esac
