#!/usr/bin/env bash
set -euo pipefail

# Psyber iOS 自动续签 macOS launchd 定时任务管理脚本
# 用法：
#   ./app/scripts/ios_resign_schedule.sh install     # 安装并启用后台定时任务
#   ./app/scripts/ios_resign_schedule.sh status      # 查看定时任务与最近续签状态
#   ./app/scripts/ios_resign_schedule.sh run-now           # 立即编译安装（仅临期时才强制拉新描述文件）
#   ./app/scripts/ios_resign_schedule.sh run-now --renew   # 强制备份移走旧缓存并向 Apple 拉取新描述文件
#   ./app/scripts/ios_resign_schedule.sh logs        # 查看最近续签日志
#   ./app/scripts/ios_resign_schedule.sh uninstall   # 停用并删除定时任务

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RESIGN_SCRIPT="${SCRIPT_DIR}/ios_resign.sh"
ENV_FILE="${IOS_RESIGN_ENV_FILE:-${SCRIPT_DIR}/ios_resign.env}"

if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
fi

IOS_CHECK_INTERVAL_SEC="${IOS_CHECK_INTERVAL_SEC:-14400}"
IOS_RESIGN_STATE_DIR="${IOS_RESIGN_STATE_DIR:-${HOME}/.psyber/ios-resign}"
LABEL="com.psyber.ios-resign"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${LAUNCH_AGENTS_DIR}/${LABEL}.plist"
GUI_DOMAIN="gui/$(id -u)"

usage() {
  cat <<'EOF'
用法：ios_resign_schedule.sh <command> [--dry-run]

命令：
  install     生成 ~/Library/LaunchAgents/com.psyber.ios-resign.plist 并启用定时任务
  uninstall   停用并删除该定时任务
  status      查看 launchd 注册状态与最近续签记录
  run-now [--renew] [--dry-run]   立即编译并无线安装；仅临期时才刷新描述文件（加 --renew 可强行拉新）
  logs        打印最近 60 行续签日志
EOF
}

CMD="${1:-}"
DRY_RUN="false"
if [[ "${2:-}" == "--dry-run" ]]; then
  DRY_RUN="true"
fi

if [[ -z "${CMD}" || "${CMD}" == "-h" || "${CMD}" == "--help" ]]; then
  usage
  exit 0
fi

render_plist() {
  local current_path="${PATH:+${PATH}:}/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  python3 - "${LABEL}" "${RESIGN_SCRIPT}" "${IOS_CHECK_INTERVAL_SEC}" "${IOS_RESIGN_STATE_DIR}" "${current_path}" <<'PY'
import plistlib, sys
label, script, interval, state_dir, path_env = sys.argv[1:6]
obj = {
    "Label": label,
    "ProgramArguments": ["/usr/bin/env", "bash", script],
    "RunAtLoad": True,
    "StartInterval": int(interval),
    "EnvironmentVariables": {
        "PATH": path_env,
        "HOME": sys.argv[0],  # replaced below
    },
    "StandardOutPath": f"{state_dir}/launchd.stdout.log",
    "StandardErrorPath": f"{state_dir}/launchd.stderr.log",
}
import os
obj["EnvironmentVariables"]["HOME"] = os.path.expanduser("~")
sys.stdout.buffer.write(plistlib.dumps(obj))
PY
}

case "${CMD}" in
  install)
    if [[ ! -x "${RESIGN_SCRIPT}" ]]; then
      chmod +x "${RESIGN_SCRIPT}"
    fi
    mkdir -p "${LAUNCH_AGENTS_DIR}" "${IOS_RESIGN_STATE_DIR}"
    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "[dry-run] 将写入 ${PLIST_PATH}："
      render_plist
      exit 0
    fi
    TMP_PLIST="$(mktemp "${TMPDIR:-/tmp}/psyber-plist.XXXXXX")"
    trap 'rm -f "${TMP_PLIST}"' EXIT
    render_plist > "${TMP_PLIST}"
    plutil -lint "${TMP_PLIST}" >/dev/null
    mv -f "${TMP_PLIST}" "${PLIST_PATH}"
    chmod 644 "${PLIST_PATH}"

    launchctl bootout "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    launchctl bootstrap "${GUI_DOMAIN}" "${PLIST_PATH}"
    echo "已安装并启用后台定时任务：${LABEL}"
    echo "plist 路径：${PLIST_PATH}"
    echo "巡检间隔：每 ${IOS_CHECK_INTERVAL_SEC} 秒检查一次（未满续签天数自动秒跳过）"
    ;;
  uninstall)
    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "[dry-run] launchctl bootout ${GUI_DOMAIN}/${LABEL} && rm -f ${PLIST_PATH}"
      exit 0
    fi
    launchctl bootout "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    rm -f "${PLIST_PATH}"
    echo "已停用并删除定时任务：${PLIST_PATH}"
    ;;
  status)
    echo "=== launchd 状态 ==="
    if [[ -f "${PLIST_PATH}" ]]; then
      echo "plist：已安装（${PLIST_PATH}）"
    else
      echo "plist：未安装"
    fi
    if launchctl print "${GUI_DOMAIN}/${LABEL}" >/dev/null 2>&1; then
      echo "运行状态：已加载至 ${GUI_DOMAIN}"
    else
      echo "运行状态：未加载"
    fi
    echo ""
    echo "=== 续签状态 ==="
    "${RESIGN_SCRIPT}" --status
    ;;
  run-now)
    shift
    exec "${RESIGN_SCRIPT}" --force "$@"
    ;;
  logs)
    LOG_FILE="${IOS_RESIGN_STATE_DIR}/resign.log"
    if [[ -f "${LOG_FILE}" ]]; then
      tail -n 60 "${LOG_FILE}"
    else
      echo "暂无日志：${LOG_FILE}"
    fi
    ;;
  *)
    echo "未知命令：${CMD}" >&2
    usage >&2
    exit 2
    ;;
esac
