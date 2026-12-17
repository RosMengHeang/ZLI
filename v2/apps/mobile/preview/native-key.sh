#!/usr/bin/env bash
# Prints the cache key for a native preview build, so a later run with the same native code can reuse it.
#
#   native-key.sh ios|android
#
# The key changes when anything that ends up in the native app changes:
#   - Expo's native fingerprint: native modules, config plugins, app.json, and the native dependencies
#   - the lockfile, since a JavaScript dependency can bring images that Android compiles into the APK
#   - the app's own assets folder (icons, notification icon)
#   - this script and the platform's build script, which hold the build flags
#   - on iOS, the Xcode version
# Needs `pnpm install` run in v2/.
set -euo pipefail

PLATFORM="${1:?usage: native-key.sh ios|android}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(dirname "$HERE")"
V2_DIR="$(cd "$APP_DIR/../.." && pwd)"

sha() {
  if command -v sha256sum > /dev/null; then sha256sum | cut -c1-64; else shasum -a 256 | cut -c1-64; fi
}

fingerprint="$(
  cd "$APP_DIR"
  pnpm exec expo-updates fingerprint:generate --platform "$PLATFORM" | node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => (raw += chunk));
    process.stdin.on("end", () => {
      const hash = JSON.parse(raw).hash;
      if (!hash) process.exit(1);
      console.log(hash);
    });
  '
)"
[ -n "$fingerprint" ]

{
  echo "fingerprint $fingerprint"
  echo "lockfile $(sha < "$V2_DIR/pnpm-lock.yaml")"
  echo "assets $(git -C "$APP_DIR" ls-files -s assets | sha)"
  echo "key-script $(sha < "$HERE/native-key.sh")"
  echo "build-script $(sha < "$HERE/$PLATFORM.sh")"
  if [ "$PLATFORM" = ios ]; then echo "xcode $(xcodebuild -version | tr '\n' ' ')"; fi
} > "${TMPDIR:-/tmp}/native-key-$PLATFORM.txt"

cat "${TMPDIR:-/tmp}/native-key-$PLATFORM.txt" >&2
echo "mobile-native-$PLATFORM-v1-$(sha < "${TMPDIR:-/tmp}/native-key-$PLATFORM.txt" | cut -c1-24)"
