#!/usr/bin/env bash
set -euo pipefail

# 一键静默启停 iOS WDA + iproxy 后台守护脚本（支持多台 iPhone 自动识别，关闭终端窗口也不会断）
# 用法：
#   bash scripts/ios_wda_daemon.sh start [UDID]        # 快速启动（已安装过 WDA 的设备）
#   bash scripts/ios_wda_daemon.sh deploy [UDID]       # 首次部署到新设备（自动签名编译安装并启动）
#   bash scripts/ios_wda_daemon.sh devices             # 列出当前已连接的 iOS 设备与 UDID
#   bash scripts/ios_wda_daemon.sh status
#   bash scripts/ios_wda_daemon.sh stop
#   bash scripts/ios_wda_daemon.sh logs

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WDA_PROJ="$ROOT_DIR/.local-tools/WebDriverAgent/WebDriverAgent.xcodeproj"
STATE_DIR="/tmp/yishe_ios_wda"
WDA_PID_FILE="$STATE_DIR/wda.pid"
IPROXY_PID_FILE="$STATE_DIR/iproxy.pid"
WDA_UDID_FILE="$STATE_DIR/udid"
WDA_LOG="$STATE_DIR/wda.log"
IPROXY_LOG="$STATE_DIR/iproxy.log"
PORT="8100"

mkdir -p "$STATE_DIR"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export DEVELOPER_DIR="/Applications/Xcode.app/Contents/Developer"

is_alive() {
  local pid_file="$1"
  if [ -f "$pid_file" ]; then
    local pid
    pid="$(cat "$pid_file" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

detect_connected_udid() {
  local udid=""
  if command -v idevice_id >/dev/null 2>&1; then
    udid="$(idevice_id -l 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
  fi
  if [ -z "$udid" ] && [ -d "$DEVELOPER_DIR" ]; then
    udid="$(xcrun xctrace list devices 2>/dev/null | grep -i "iPhone" | grep -v "Simulator" | head -n 1 | sed -E 's/.*\(([0-9A-Fa-f-]+)\)[[:space:]]*$/\1/' || true)"
  fi
  echo "$udid"
}

list_devices() {
  echo "=== USB 已连接 iOS 设备 (idevice_id) ==="
  if command -v idevice_id >/dev/null 2>&1; then
    idevice_id -l || true
  else
    echo "(未安装 idevice_id)"
  fi
  echo ""
  echo "=== Xcode 识别到的真机 (xctrace) ==="
  if [ -d "$DEVELOPER_DIR" ]; then
    xcrun xctrace list devices 2>/dev/null | grep -i "iPhone" | grep -v "Simulator" || echo "(未发现真机)"
  else
    echo "(未找到 Xcode)"
  fi
}

stop_services() {
  for f in "$IPROXY_PID_FILE" "$WDA_PID_FILE"; do
    if [ -f "$f" ]; then
      local pid
      pid="$(cat "$f" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
        sleep 0.5
        kill -9 "$pid" 2>/dev/null || true
      fi
      rm -f "$f"
    fi
  done
  pkill -f "iproxy.*$PORT" 2>/dev/null || true
  pkill -f "WebDriverAgentRunner" 2>/dev/null || true
  echo "已停止 iOS WDA 与 iproxy 服务。"
}

check_status() {
  local wda_ok="stopped"
  local iproxy_ok="stopped"
  local udid="(未知)"
  [ -f "$WDA_UDID_FILE" ] && udid="$(cat "$WDA_UDID_FILE" 2>/dev/null || echo "(未知)")"
  is_alive "$WDA_PID_FILE" && wda_ok="running (pid $(cat "$WDA_PID_FILE"))"
  is_alive "$IPROXY_PID_FILE" && iproxy_ok="running (pid $(cat "$IPROXY_PID_FILE"))"
  echo "UDID   : $udid"
  echo "WDA    : $wda_ok"
  echo "iproxy : $iproxy_ok"
  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/status" >/dev/null 2>&1; then
    echo "HTTP   : OK (http://127.0.0.1:$PORT/status 可达)"
  else
    echo "HTTP   : 未就绪 (http://127.0.0.1:$PORT/status 暂不可达)"
  fi
}

start_services() {
  local mode="$1" # start | deploy
  local udid="${2:-}"
  if [ -z "$udid" ]; then
    udid="$(detect_connected_udid)"
  fi
  if [ -z "$udid" ]; then
    echo "错误：未检测到已连接的 iPhone，请确认数据线已连接、已信任电脑，或手动传入 UDID："
    echo "  bash scripts/ios_wda_daemon.sh $mode <UDID>"
    exit 1
  fi
  if [ ! -d "$WDA_PROJ" ]; then
    echo "错误：未找到 WebDriverAgent 工程：$WDA_PROJ"
    exit 1
  fi
  if ! command -v iproxy >/dev/null 2>&1; then
    echo "错误：未找到 iproxy，请先执行 brew install libimobiledevice"
    exit 1
  fi

  stop_services >/dev/null 2>&1 || true
  echo "$udid" > "$WDA_UDID_FILE"

  local team_id="${WDA_TEAM_ID:-ZC75F4424C}"
  local bundle_id="${WDA_BUNDLE_ID:-com.yishe.WebDriverAgentRunner}"

  if [ "$mode" = "deploy" ]; then
    echo "正在为新设备自动签名编译并启动 WDA (UDID: $udid, Team: $team_id)..."
    nohup xcodebuild \
      -project "$WDA_PROJ" \
      -scheme WebDriverAgentRunner \
      -destination "id=$udid" \
      -allowProvisioningUpdates \
      DEVELOPMENT_TEAM="$team_id" \
      PRODUCT_BUNDLE_IDENTIFIER="$bundle_id" \
      CODE_SIGN_STYLE=Automatic \
      test >"$WDA_LOG" 2>&1 < /dev/null &
  else
    echo "正在后台启动 WDA (UDID: $udid)..."
    nohup xcodebuild \
      -project "$WDA_PROJ" \
      -scheme WebDriverAgentRunner \
      -destination "id=$udid" \
      test-without-building >"$WDA_LOG" 2>&1 < /dev/null &
  fi
  local wda_pid=$!
  echo "$wda_pid" > "$WDA_PID_FILE"

  echo "正在后台启动 iproxy (-u $udid $PORT -> $PORT)..."
  nohup iproxy -u "$udid" "$PORT" "$PORT" >"$IPROXY_LOG" 2>&1 < /dev/null &
  echo $! > "$IPROXY_PID_FILE"

  local wait_secs=25
  [ "$mode" = "deploy" ] && wait_secs=90
  echo "等待 iPhone WDA 就绪（请保持手机解锁亮屏，最长等待 ${wait_secs}s）..."
  for i in $(seq 1 "$wait_secs"); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/status" >/dev/null 2>&1; then
      echo ""
      echo "✅ 启动成功！iPhone ($udid) WDA 已在后台就绪：http://127.0.0.1:$PORT"
      echo "（现在可以放心关闭这个终端窗口，后台服务不会断开）"
      exit 0
    fi
    if ! kill -0 "$wda_pid" 2>/dev/null; then
      echo ""
      echo "❌ xcodebuild 已提前退出，最后 25 行日志："
      tail -n 25 "$WDA_LOG" 2>/dev/null || true
      exit 1
    fi
    sleep 1
    printf "."
  done

  echo ""
  echo "⚠️ 等待 ${wait_secs} 秒仍未就绪，请检查手机是否已解锁亮屏（首次安装需在 设置->通用->VPN与设备管理 中信任开发者证书），或查看日志："
  echo "  tail -n 40 $WDA_LOG"
  exit 1
}

CMD="${1:-start}"
case "$CMD" in
  start)
    start_services "start" "${2:-}"
    ;;
  deploy)
    start_services "deploy" "${2:-}"
    ;;
  devices)
    list_devices
    ;;
  stop)
    stop_services
    ;;
  status)
    check_status
    ;;
  logs)
    echo "=== WDA LOG ($WDA_LOG) ==="
    tail -n 40 "$WDA_LOG" 2>/dev/null || echo "(空)"
    echo "=== IPROXY LOG ($IPROXY_LOG) ==="
    tail -n 20 "$IPROXY_LOG" 2>/dev/null || echo "(空)"
    ;;
  *)
    echo "用法: bash scripts/ios_wda_daemon.sh {deploy|start|stop|status|devices|logs} [UDID]"
    exit 1
    ;;
esac
