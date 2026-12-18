#!/usr/bin/env bash
set -euo pipefail

# 一键静默启停 iOS WDA + iproxy 后台守护脚本（关闭终端窗口也不会断）
# 用法：
#   bash scripts/ios_wda_daemon.sh start [UDID]
#   bash scripts/ios_wda_daemon.sh status
#   bash scripts/ios_wda_daemon.sh stop
#   bash scripts/ios_wda_daemon.sh logs

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
WDA_PROJ="$ROOT_DIR/.local-tools/WebDriverAgent/WebDriverAgent.xcodeproj"
STATE_DIR="/tmp/yishe_ios_wda"
WDA_PID_FILE="$STATE_DIR/wda.pid"
IPROXY_PID_FILE="$STATE_DIR/iproxy.pid"
WDA_LOG="$STATE_DIR/wda.log"
IPROXY_LOG="$STATE_DIR/iproxy.log"
DEFAULT_UDID="00008140-001C4CA10E84801C"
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
  pkill -f "iproxy $PORT $PORT" 2>/dev/null || true
  pkill -f "WebDriverAgentRunner" 2>/dev/null || true
  echo "已停止 iOS WDA 与 iproxy 服务。"
}

check_status() {
  local wda_ok="stopped"
  local iproxy_ok="stopped"
  is_alive "$WDA_PID_FILE" && wda_ok="running (pid $(cat "$WDA_PID_FILE"))"
  is_alive "$IPROXY_PID_FILE" && iproxy_ok="running (pid $(cat "$IPROXY_PID_FILE"))"
  echo "WDA    : $wda_ok"
  echo "iproxy : $iproxy_ok"
  if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/status" >/dev/null 2>&1; then
    echo "HTTP   : OK (http://127.0.0.1:$PORT/status 可达)"
  else
    echo "HTTP   : 未就绪 (http://127.0.0.1:$PORT/status 暂不可达)"
  fi
}

start_services() {
  local udid="${1:-$DEFAULT_UDID}"
  if [ ! -d "$WDA_PROJ" ]; then
    echo "错误：未找到 WebDriverAgent 工程：$WDA_PROJ"
    exit 1
  fi
  if ! command -v iproxy >/dev/null 2>&1; then
    echo "错误：未找到 iproxy，请先执行 brew install libimobiledevice"
    exit 1
  fi

  # 清理旧残留进程
  stop_services >/dev/null 2>&1 || true

  echo "正在后台启动 WDA (UDID: $udid)..."
  nohup xcodebuild \
    -project "$WDA_PROJ" \
    -scheme WebDriverAgentRunner \
    -destination "id=$udid" \
    test-without-building >"$WDA_LOG" 2>&1 < /dev/null &
  echo $! > "$WDA_PID_FILE"

  echo "正在后台启动 iproxy ($PORT -> $PORT)..."
  nohup iproxy "$PORT" "$PORT" >"$IPROXY_LOG" 2>&1 < /dev/null &
  echo $! > "$IPROXY_PID_FILE"

  echo "等待 iPhone WDA 就绪（请保持手机解锁亮屏）..."
  for i in $(seq 1 25); do
    if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/status" >/dev/null 2>&1; then
      echo ""
      echo "✅ 启动成功！iPhone WDA 已在后台就绪：http://127.0.0.1:$PORT"
      echo "（现在可以放心关闭这个终端窗口，后台服务不会断开）"
      exit 0
    fi
    sleep 1
    printf "."
  done

  echo ""
  echo "⚠️ 等待 25 秒仍未就绪，请检查手机是否已解锁亮屏，或查看日志："
  echo "  tail -n 40 $WDA_LOG"
  exit 1
}

CMD="${1:-start}"
case "$CMD" in
  start)
    start_services "${2:-}"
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
    echo "用法: bash scripts/ios_wda_daemon.sh {start|stop|status|logs} [UDID]"
    exit 1
    ;;
esac
