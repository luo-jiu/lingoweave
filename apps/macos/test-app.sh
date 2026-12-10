#!/bin/bash
set -euo pipefail

if [[ "$#" -gt 1 ]]; then echo "Usage: $0 [语织.app]" >&2; exit 2; fi
bundle="${1:-$HOME/Downloads/语织.app}"
resources="$bundle/Contents/Resources"
node_runtime="$resources/service/runtime/node"
launcher="$resources/service/scripts/mini-service.mjs"
if [[ ! -x "$node_runtime" || ! -f "$launcher" || -f "$resources/lesson.js" ||
      "$(plutil -extract CFBundleIdentifier raw -o - "$bundle/Contents/Info.plist" 2>/dev/null)" != com.lingoweave.desktop ]]; then
  echo "请选择当前版本的语织.app：$bundle" >&2
  exit 2
fi
script_dir="$(cd "$(dirname "$0")" && pwd -P)"
. "$script_dir/scripts/select-sdk.sh"
temp=$(mktemp -d "${TMPDIR:-/tmp}/lingoweave-app-test.XXXXXX")
started=false
cleanup() {
  if "$started"; then "$node_runtime" "$launcher" --stop; fi
  rm -rf "$temp"
}
trap cleanup EXIT
export LINGOWEAVE_DESKTOP_DIR="$temp/study" CODEX_BIN=/usr/bin/false MINI_TTS_ROOT="$temp/unused-tts"
LINGOWEAVE_DESKTOP_PORT=$("$node_runtime" -e "const s=require('node:net').createServer(); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
export LINGOWEAVE_DESKTOP_PORT

src="$script_dir/Sources/LingoWeaveMini"
swiftc -swift-version 6 \
  "$src"/{MiniWord,MiniReview,mini-flow,MiniDailyStudy,MiniReviewStorage,mini-plan,mini-practice}.swift \
  "$src"/{mini-study-client,mini-audio-client,DesktopStudyWriter}.swift \
  "$script_dir/Tests/LingoWeaveMiniTests/WriterSmoke.swift" -o "$temp/writer-test"
"$node_runtime" "$launcher"
started=true
"$temp/writer-test"
for scenario in resume offline-stage offline-resume translation-boundary legacy-queue; do
  "$temp/writer-test" "$scenario"
done
