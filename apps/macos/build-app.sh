#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
configuration=release
launch=false
output_dir="$HOME/Downloads"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dev) configuration=debug ;;
    --open) launch=true ;;
    --output-dir) [[ $# -ge 2 ]] || exit 2; output_dir="$2"; shift ;;
    *) echo "Usage: $0 [--dev] [--open] [--output-dir directory]" >&2; exit 2 ;;
  esac
  shift
done
mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd -P)
dest="$output_dir/语织.app"
if [[ -e "$dest" || -L "$dest" ]]; then
  if [[ -L "$dest" || "$(plutil -extract CFBundleIdentifier raw -o - "$dest/Contents/Info.plist" 2>/dev/null)" != com.lingoweave.desktop ]]; then
    echo "目标位置已有其他应用或链接：$dest" >&2
    exit 1
  fi
fi
pnpm --filter @lingoweave/contracts build
pnpm --filter @lingoweave/server build
stage=$(mktemp -d "$output_dir/.lingoweave-build.XXXXXX")
trap 'rm -rf "$stage"' EXIT
bundle="$stage/语织.app"
resources="$bundle/Contents/Resources"
mkdir -p "$bundle/Contents/MacOS" "$resources"
. apps/macos/scripts/select-sdk.sh
sdk_version="$(xcrun --sdk "$sdk_path" --show-sdk-version)"
minimum_macos="$(plutil -extract LSMinimumSystemVersion raw -o - apps/macos/Info.plist)"
swift_build=(
  swift build --package-path apps/macos --configuration "$configuration" --sdk "$sdk_path"
  -Xlinker -platform_version -Xlinker macos -Xlinker "$minimum_macos" -Xlinker "$sdk_version"
)
"${swift_build[@]}"
bin_dir="$("${swift_build[@]}" --show-bin-path)"
cp "$bin_dir/LingoWeaveMini" "$bundle/Contents/MacOS/LingoWeave"
node scripts/package-mini-service.mjs "$resources/service"
cp apps/macos/Info.plist "$bundle/Contents/Info.plist"
iconset="$stage/app-icon.iconset"
icon_source="$stage/app-icon.png"
xcrun swift -sdk "$sdk_path" apps/macos/scripts/render-app-icon.swift apps/macos/assets/app-icon.png "$icon_source"
mkdir -p "$iconset"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" "$icon_source" --out "$iconset/icon_${size}x${size}.png" >/dev/null
  sips -z "$((size*2))" "$((size*2))" "$icon_source" --out "$iconset/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$iconset" -o "$resources/app-icon.icns"
codesign --force --sign - "$bundle"
codesign --verify --strict "$bundle"
if [[ -e "$dest" ]]; then mv "$dest" "$stage/previous.app"; fi
if ! mv "$bundle" "$dest"; then
  if [[ -d "$stage/previous.app" ]]; then mv "$stage/previous.app" "$dest"; fi
  exit 1
fi
echo "Built $dest"
if $launch; then open "$dest"; fi
