#!/usr/bin/env bash
set -euo pipefail

# 在本机 Mac 终端运行（非沙盒），用于一键准备并打开 iOS WebDriverAgent (WDA)
# 用法：
#   bash scripts/setup_ios_wda.sh

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WDA_DIR="$ROOT_DIR/.local-tools/WebDriverAgent"

echo "=== 1. 检查 Xcode 与已连接 iPhone ==="
export DEVELOPER_DIR="/Applications/Xcode.app/Contents/Developer"
if [ ! -d "$DEVELOPER_DIR" ]; then
  echo "未在 /Applications/Xcode.app 找到完整 Xcode，请确认安装路径。"
  exit 1
fi

xcodebuild -version
echo ""
echo "当前已连接 iOS 设备："
xcrun devicectl list devices || xcrun xctrace list devices | grep -i iPhone || true

echo ""
echo "=== 2. 拉取 WebDriverAgent 到 $WDA_DIR ==="
mkdir -p "$ROOT_DIR/.local-tools"
if [ ! -d "$WDA_DIR/.git" ]; then
  git clone --depth 1 https://github.com/appium/WebDriverAgent.git "$WDA_DIR"
else
  echo "已存在 WebDriverAgent 目录，跳过克隆。"
fi

echo ""
echo "=== 3. 打开 Xcode 工程进行首次签名运行 ==="
echo "请在打开的 Xcode 中："
echo "  1) 选中 WebDriverAgentRunner Target -> Signing & Capabilities -> 选你的 Team，并把 Bundle Identifier 改成唯一后缀（如 com.yishe.WebDriverAgentRunner）"
echo "  2) 顶部设备栏选择你的 iPhone 真机"
echo "  3) 菜单点击 Product -> Test (Cmd+U)，看到控制台输出 ServerURLHere->http://...:8100<-ServerURLHere 即成功！"
echo "  4) 若需本机 127.0.0.1:8100 转发，可另开终端运行：iproxy 8100 8100（或直接把手机 Wi-Fi 的 IP:8100 发给助手）"
open "$WDA_DIR/WebDriverAgent.xcodeproj"
