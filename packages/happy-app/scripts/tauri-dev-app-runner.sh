#!/usr/bin/env bash
#
# `tauri dev` runs a bare executable, which on macOS has no bundle identity. Third-party input
# methods (WeType, Doubao, …) give such a process keyCode 229 with no composition events, so
# Chinese/Japanese/Korean input never composes — while a preview `.app` with an Info.plist works.
#
# Tauri's `build.runner` replaces `cargo run`, so this script does that build itself and then
# opens the binary inside a minimal `.app` bundle. Metro, the JS watcher and Tauri's Rust watcher
# are unchanged; only the process identity differs.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/src-tauri"

# tauri dev invokes: <runner> run [cargo args…] -- [app args…]
build_args=()
app_args=()
seen_separator=0
for arg in "$@"; do
    if [[ "$seen_separator" -eq 1 ]]; then
        app_args+=("$arg")
        continue
    fi
    if [[ "$arg" == "run" ]]; then
        continue
    fi
    if [[ "$arg" == "--" ]]; then
        seen_separator=1
        continue
    fi
    build_args+=("$arg")
done

if [[ "${OSTYPE:-}" != darwin* ]]; then
    # The bundle-identity workaround is macOS-only; elsewhere behave like the default runner.
    exec cargo run "${build_args[@]}" -- ${app_args[@]+"${app_args[@]}"}
fi

cargo build "${build_args[@]}"

BIN="$ROOT/src-tauri/target/debug/app"
BUNDLE="$ROOT/src-tauri/target/debug/Happy (dev).app"
mkdir -p "$BUNDLE/Contents/MacOS"
ln -sf "$BIN" "$BUNDLE/Contents/MacOS/app"

cat > "$BUNDLE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Happy (dev)</string>
  <key>CFBundleDisplayName</key><string>Happy (dev)</string>
  <key>CFBundleExecutable</key><string>app</string>
  <key>CFBundleIdentifier</key><string>com.slopus.happy.dev</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
</dict>
</plist>
PLIST

quit_dev() {
    osascript -e 'tell application id "com.slopus.happy.dev" to quit' >/dev/null 2>&1 || true
}
trap quit_dev EXIT INT TERM

quit_dev
# `-n` allows a relaunch even if LaunchServices still considers the previous instance alive.
# We wait on the process instead of using `open -W`: under tmux (a session without a GUI bootstrap
# of its own) `open -W` fails with `kqueue() failed: Result too large` even though the app starts.
if [[ ${#app_args[@]} -gt 0 ]]; then
    open -n "$BUNDLE" --args "${app_args[@]}"
else
    open -n "$BUNDLE"
fi
while pgrep -f "$BIN" >/dev/null 2>&1; do
    sleep 1
done
