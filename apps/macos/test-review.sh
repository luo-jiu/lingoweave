#!/bin/bash
set -euo pipefail

script_dir="$(cd "$(dirname "$0")" && pwd -P)"
. "$script_dir/scripts/select-sdk.sh"
temporary_dir=$(mktemp -d "${TMPDIR:-/tmp}/lingoweave-review.XXXXXX")
trap 'rm -rf "$temporary_dir"' EXIT
export LINGOWEAVE_DESKTOP_DIR="$temporary_dir/study"
LINGOWEAVE_DESKTOP_PORT=$(node -e "const s=require('node:net').createServer(); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
export LINGOWEAVE_DESKTOP_PORT

src="$script_dir/Sources/LingoWeaveMini"
tests="$script_dir/Tests/LingoWeaveMiniTests"
models=("$src"/{MiniWord,MiniReview,mini-flow,MiniDailyStudy}.swift)
client=("${models[@]}" "$src"/{MiniReviewStorage,mini-plan,mini-practice,mini-study-client,mini-audio-client}.swift)
audio=("${client[@]}" "$src"/{mini-audio-player,mini-audio-controller,mini-lesson-preparation,DesktopCardAudio}.swift)

run_test() {
  local name="$1"
  shift
  swiftc -swift-version 6 "$@" "$tests/$name.swift" -o "$temporary_dir/$name"
  "$temporary_dir/$name"
}

run_test MiniReviewTests "${models[@]}"
run_test MiniDailyStudyTests "${models[@]}"
run_test MiniDevPreviewTests -D DEBUG "${models[@]}" "$src/MiniDevPreview.swift"
run_test mini-study-client-tests "${client[@]}" "$src/mini-assessment-client.swift"
run_test mini-ai-client-tests "${client[@]}" \
  "$src"/{MiniChatService,MiniChatStorage,MiniDailyAI,mini-ai-client,mini-pattern-client}.swift
run_test mini-audio-client-tests "${audio[@]}"
run_test mini-practice-client-tests "${client[@]}" "$src/mini-vocabulary-client.swift"
run_test mini-memory-client-tests "${client[@]}" "$src/mini-memory-client.swift"
run_test mini-card-interaction-tests -D DEBUG "${audio[@]}" \
  "$src"/{mini-card-typography,mini-study-appearance,MiniReviewView,MiniDailyView,MiniDevPreview}.swift \
  "$src"/{mini-practice-view,mini-audio-footer,mini-window-controls}.swift
run_test CardFlowTests -D DEBUG "${client[@]}" \
  "$src"/{DesktopCardFlow,DesktopNavigation,DesktopStudyWriter,MiniDevPreview}.swift
run_test mini-word-browser-tests "$src"/{MiniWord,mini-word-browser}.swift
