#!/bin/bash
set -euo pipefail
if [[ $# != 0 ]]; then echo "用法：$0" >&2; exit 2; fi
app="$HOME/Downloads/语织.app"
service="$app/Contents/Resources/service"
if [[ "$(plutil -extract CFBundleIdentifier raw -o - "$app/Contents/Info.plist")" != com.lingoweave.desktop ]] ||
   ! codesign --verify --strict "$app"; then
  echo '请先安装签名完整的语织应用至下载目录。' >&2
  exit 1
fi
answer="$(osascript <<'ASK'
try
  display dialog "将退出语织，永久清除学习记录、计划、句式练习、聊天、草稿和生成的音频，并还原设置。词书、自定义词表、原文素材和已安装模型会保留。" buttons {"取消", "退出并清空"} default button "取消" cancel button "取消" with icon caution with title "重置语织学习数据"
  return button returned of result
on error number -128
  return "取消"
end try
ASK
)"
[[ "$answer" == '退出并清空' ]] || exit 0
exec "$service/runtime/node" "$service/scripts/mini-service.mjs" --reset-study --confirm
