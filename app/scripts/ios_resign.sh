#!/usr/bin/env bash
set -euo pipefail

# Psyber iOS 免费个人签名自动续签与无线安装脚本
# 原理：检查是否达到续签周期 -> 探测已配对 iOS 设备是否在线 ->
#       使用 xcodebuild -allowProvisioningUpdates 续签并编译 ->
#       通过 xcrun devicectl 无线覆盖安装到手机（保留 Keychain 与本地数据）。

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# 在 launchd 等精简环境下补全常见工具路径（保留已有 PATH 优先级）
export PATH="${PATH:+${PATH}:}/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

ENV_FILE="${IOS_RESIGN_ENV_FILE:-${SCRIPT_DIR}/ios_resign.env}"
if [[ -f "${ENV_FILE}" ]]; then
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
fi

# 默认配置（可由 ios_resign.env 或命令行参数覆盖）
IOS_DEVICE_ID="${IOS_DEVICE_ID:-}"
IOS_DEVELOPMENT_TEAM="${IOS_DEVELOPMENT_TEAM:-}"
IOS_BUILD_MODE="${IOS_BUILD_MODE:-release}"
IOS_RESIGN_INTERVAL_DAYS="${IOS_RESIGN_INTERVAL_DAYS:-5}"
IOS_WARN_AFTER_DAYS="${IOS_WARN_AFTER_DAYS:-6}"
IOS_RESIGN_STATE_DIR="${IOS_RESIGN_STATE_DIR:-${HOME}/.psyber/ios-resign}"
IOS_DERIVED_DATA_DIR="${IOS_DERIVED_DATA_DIR:-${APP_DIR}/build/ios_resign_derived}"
IOS_NOTIFY_ON_SUCCESS="${IOS_NOTIFY_ON_SUCCESS:-true}"
IOS_NOTIFY_ON_FAILURE="${IOS_NOTIFY_ON_FAILURE:-true}"
FLUTTER_BIN="${FLUTTER_BIN:-}"

ACTION="run"
FORCE="false"
DRY_RUN="false"
SKIP_PROBE="false"

usage() {
  cat <<'EOF'
用法：ios_resign.sh [选项]

选项：
  --force            忽略距上次成功的间隔天数，立即执行续签与安装
  --status           查看本地续签状态、上次成功时间与设备列表
  --list-devices     仅列出当前 Mac 已配对的 iOS 设备
  --device <id>      指定目标设备（identifier / UDID / 设备名）
  --team <team_id>   临时覆盖 Xcode 签名团队 ID
  --mode <mode>      编译模式：release（默认）/ profile / debug
  --skip-probe       跳过设备在线探测，直接编译并尝试安装
  --dry-run          仅检查条件并打印将执行的命令，不实际编译或安装
  -h, --help         显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      FORCE="true"
      shift
      ;;
    --status|--check)
      ACTION="status"
      shift
      ;;
    --list-devices)
      ACTION="list"
      shift
      ;;
    --device)
      [[ $# -ge 2 ]] || { echo "错误：--device 缺少参数" >&2; exit 2; }
      IOS_DEVICE_ID="$2"
      shift 2
      ;;
    --team)
      [[ $# -ge 2 ]] || { echo "错误：--team 缺少参数" >&2; exit 2; }
      IOS_DEVELOPMENT_TEAM="$2"
      shift 2
      ;;
    --mode)
      [[ $# -ge 2 ]] || { echo "错误：--mode 缺少参数" >&2; exit 2; }
      IOS_BUILD_MODE="$2"
      shift 2
      ;;
    --skip-probe)
      SKIP_PROBE="true"
      shift
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数：$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "${IOS_BUILD_MODE}" in
  release) XCODE_CONFIG="Release" ;;
  profile) XCODE_CONFIG="Profile" ;;
  debug)   XCODE_CONFIG="Debug" ;;
  *)
    echo "错误：IOS_BUILD_MODE 必须是 release / profile / debug，当前为：${IOS_BUILD_MODE}" >&2
    exit 2
    ;;
esac

STATE_DIR="${IOS_RESIGN_STATE_DIR}"
STATE_FILE="${STATE_DIR}/state.json"
LOG_FILE="${STATE_DIR}/resign.log"
LOCK_DIR="${STATE_DIR}/lock.d"

mkdir -p "${STATE_DIR}"
chmod 700 "${STATE_DIR}" 2>/dev/null || true

rotate_log_if_needed() {
  if [[ -f "${LOG_FILE}" ]]; then
    local size
    size="$(stat -f%z "${LOG_FILE}" 2>/dev/null || echo 0)"
    if [[ "${size}" -gt 1048576 ]]; then
      mv -f "${LOG_FILE}" "${LOG_FILE}.1"
    fi
  fi
}

log_msg() {
  local level="$1"
  shift
  local ts
  ts="$(date '+%Y-%m-%d %H:%M:%S')"
  local line="[${ts}] [${level}] $*"
  echo "${line}"
  if [[ "${ACTION}" == "run" && "${DRY_RUN}" == "false" ]]; then
    rotate_log_if_needed
    echo "${line}" >> "${LOG_FILE}"
  fi
}

notify_macos() {
  local title="$1"
  local message="$2"
  if command -v osascript >/dev/null 2>&1; then
    osascript - "${message}" "${title}" >/dev/null 2>&1 <<'APPLESCRIPT' || true
on run argv
  display notification (item 1 of argv) with title (item 2 of argv)
end run
APPLESCRIPT
  fi
}

resolve_flutter_bin() {
  if [[ -n "${FLUTTER_BIN}" && -x "${FLUTTER_BIN}" ]]; then
    echo "${FLUTTER_BIN}"
    return 0
  fi
  if command -v flutter >/dev/null 2>&1; then
    command -v flutter
    return 0
  fi
  local candidates=(
    "/opt/homebrew/bin/flutter"
    "/usr/local/bin/flutter"
    "${HOME}/flutter/bin/flutter"
    "${HOME}/development/flutter/bin/flutter"
    "${HOME}/fvm/default/bin/flutter"
  )
  local c
  for c in "${candidates[@]}"; do
    if [[ -x "${c}" ]]; then
      echo "${c}"
      return 0
    fi
  done
  return 1
}

read_state_field() {
  local key="$1"
  local default_val="${2:-}"
  if [[ ! -f "${STATE_FILE}" ]]; then
    echo "${default_val}"
    return 0
  fi
  python3 - "${STATE_FILE}" "${key}" "${default_val}" <<'PY'
import json, sys
path, key, default = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    val = data.get(key, default)
    print("" if val is None else val)
except Exception:
    print(default)
PY
}

write_state_json() {
  python3 - "${STATE_FILE}" "$@" <<'PY'
import json, os, sys
path = sys.argv[1]
pairs = sys.argv[2:]
data = {}
if os.path.exists(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except Exception:
        data = {}
for item in pairs:
    k, v = item.split("=", 1)
    if v.isdigit():
        data[k] = int(v)
    else:
        data[k] = v
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(data, f, ensure_ascii=False, indent=2)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
PY
}

list_paired_ios_devices() {
  local json_out="$1"
  xcrun devicectl list devices --timeout 10 --json-output "${json_out}" >/dev/null 2>&1
  python3 - "${json_out}" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as f:
    data = json.load(f)
for dev in data.get("result", {}).get("devices", []):
    hp = dev.get("hardwareProperties", {})
    cp = dev.get("connectionProperties", {})
    dp = dev.get("deviceProperties", {})
    if hp.get("platform") != "iOS":
        continue
    if cp.get("pairingState") != "paired":
        continue
    ident = dev.get("identifier", "")
    name = dp.get("name", "iOS Device")
    os_ver = dp.get("osVersionNumber", "?")
    transport = cp.get("transportType", "?")
    tunnel = cp.get("tunnelState", "?")
    udid = hp.get("udid", "")
    print(f"{ident}\t{name}\t{os_ver}\t{transport}\t{tunnel}\t{udid}")
PY
}

pick_target_device() {
  local tmp_json="$1"
  local rows
  rows="$(list_paired_ios_devices "${tmp_json}")"
  if [[ -n "${IOS_DEVICE_ID}" ]]; then
    python3 - "${tmp_json}" "${IOS_DEVICE_ID}" <<'PY'
import json, sys
path, target = sys.argv[1], sys.argv[2]
with open(path, "r", encoding="utf-8") as f:
    data = json.load(f)
for dev in data.get("result", {}).get("devices", []):
    hp = dev.get("hardwareProperties", {})
    dp = dev.get("deviceProperties", {})
    cp = dev.get("connectionProperties", {})
    if hp.get("platform") != "iOS":
        continue
    candidates = {dev.get("identifier", ""), hp.get("udid", ""), dp.get("name", "")}
    if target in candidates:
        print(f"{dev.get('identifier','')}\t{dp.get('name','iOS Device')}\t{cp.get('transportType','?')}")
        sys.exit(0)
sys.exit(1)
PY
    return $?
  fi

  local count
  count="$(printf '%s\n' "${rows}" | sed '/^$/d' | wc -l | tr -d ' ')"
  if [[ "${count}" -eq 0 ]]; then
    return 2
  elif [[ "${count}" -eq 1 ]]; then
    printf '%s\n' "${rows}" | awk -F'\t' 'NR==1 {print $1 "\t" $2 "\t" $4}'
    return 0
  else
    # 多台已配对设备时优先挑唯一处于 connected 隧道的设备；否则提示显式配置 IOS_DEVICE_ID
    local connected
    connected="$(printf '%s\n' "${rows}" | awk -F'\t' '$5=="connected" {print $1 "\t" $2 "\t" $4}')"
    local conn_count
    conn_count="$(printf '%s\n' "${connected}" | sed '/^$/d' | wc -l | tr -d ' ')"
    if [[ "${conn_count}" -eq 1 ]]; then
      printf '%s\n' "${connected}"
      return 0
    fi
    return 3
  fi
}

maybe_send_overdue_warning() {
  local reason="$1"
  local last_success="$2"
  local now="$3"
  local warn_sec=$(( IOS_WARN_AFTER_DAYS * 86400 ))
  local elapsed=$(( now - last_success ))
  if [[ "${last_success}" -gt 0 && "${elapsed}" -lt "${warn_sec}" ]]; then
    return 0
  fi
  local last_warn
  last_warn="$(read_state_field "last_warn_at" "0")"
  if [[ $(( now - last_warn )) -lt 43200 ]]; then
    return 0
  fi
  write_state_json "last_warn_at=${now}"
  if [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]]; then
    notify_macos "Psyber iOS 续签提醒" "${reason}"
  fi
}

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/psyber-ios-resign.XXXXXX")"
LOCK_HELD="false"
cleanup() {
  rm -rf "${TMP_DIR}"
  if [[ "${LOCK_HELD}" == "true" ]]; then
    rm -rf "${LOCK_DIR}"
  fi
}
trap cleanup EXIT

if [[ "${ACTION}" == "list" ]]; then
  DEV_JSON="${TMP_DIR}/devices.json"
  ROWS="$(list_paired_ios_devices "${DEV_JSON}")"
  if [[ -z "${ROWS}" ]]; then
    echo "未发现已配对的 iOS 设备。请先用数据线连接一次 iPhone，点「信任此电脑」，并在 Xcode -> Window -> Devices and Simulators 中勾选 Connect via network。"
    exit 1
  fi
  printf "%-38s\t%-20s\t%-8s\t%-14s\t%-12s\n" "IDENTIFIER" "NAME" "iOS" "TRANSPORT" "TUNNEL"
  printf '%s\n' "${ROWS}" | awk -F'\t' '{printf "%-38s\t%-20s\t%-8s\t%-14s\t%-12s\n", $1, $2, $3, $4, $5}'
  exit 0
fi

if [[ "${ACTION}" == "status" ]]; then
  LAST_ISO="$(read_state_field "last_success_iso" "从未成功记录")"
  LAST_EPOCH="$(read_state_field "last_success_at" "0")"
  PROFILE_EXP="$(read_state_field "profile_expires_at" "未知")"
  LAST_MODE="$(read_state_field "build_mode" "${IOS_BUILD_MODE}")"
  NOW_EPOCH="$(date +%s)"
  echo "状态文件：${STATE_FILE}"
  echo "日志文件：${LOG_FILE}"
  echo "上次续签成功：${LAST_ISO}（模式：${LAST_MODE}）"
  echo "上次证书到期：${PROFILE_EXP}"
  if [[ "${LAST_EPOCH}" -gt 0 ]]; then
    DAYS_AGO="$(python3 -c "print(f'{(${NOW_EPOCH} - ${LAST_EPOCH}) / 86400:.1f}')")"
    echo "距今已过：${DAYS_AGO} 天（配置周期：${IOS_RESIGN_INTERVAL_DAYS} 天）"
  fi
  echo ""
  echo "当前已配对 iOS 设备："
  DEV_JSON="${TMP_DIR}/devices.json"
  ROWS="$(list_paired_ios_devices "${DEV_JSON}" || true)"
  if [[ -z "${ROWS}" ]]; then
    echo "  （无）"
  else
    printf '%s\n' "${ROWS}" | awk -F'\t' '{printf "  - %s (iOS %s, %s, tunnel=%s, id=%s)\n", $2, $3, $4, $5, $1}'
  fi
  exit 0
fi

# 并发互斥锁（避免手动执行与 launchd 定时任务撞车）
if [[ "${DRY_RUN}" == "false" ]]; then
  if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
    OLD_PID="$(cat "${LOCK_DIR}/pid" 2>/dev/null || echo "")"
    if [[ -n "${OLD_PID}" ]] && kill -0 "${OLD_PID}" 2>/dev/null; then
      log_msg "INFO" "已有另一个续签任务正在运行（PID ${OLD_PID}），本次跳过。"
      exit 0
    fi
    rm -rf "${LOCK_DIR}"
    mkdir "${LOCK_DIR}"
  fi
  echo "$$" > "${LOCK_DIR}/pid"
  LOCK_HELD="true"
fi

NOW_EPOCH="$(date +%s)"
LAST_SUCCESS_AT="$(read_state_field "last_success_at" "0")"
INTERVAL_SEC=$(( IOS_RESIGN_INTERVAL_DAYS * 86400 ))

if [[ "${FORCE}" != "true" && "${LAST_SUCCESS_AT}" -gt 0 ]]; then
  ELAPSED_SEC=$(( NOW_EPOCH - LAST_SUCCESS_AT ))
  if [[ "${ELAPSED_SEC}" -lt "${INTERVAL_SEC}" ]]; then
    REMAIN_H=$(( (INTERVAL_SEC - ELAPSED_SEC) / 3600 ))
    log_msg "INFO" "距离上次续签未满 ${IOS_RESIGN_INTERVAL_DAYS} 天（约 ${REMAIN_H} 小时后到期检查），跳过。"
    exit 0
  fi
fi

FLUTTER_EXEC="$(resolve_flutter_bin || true)"
if [[ -z "${FLUTTER_EXEC}" ]]; then
  log_msg "ERROR" "未找到 flutter 命令，请在 ios_resign.env 中设置 FLUTTER_BIN。"
  [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]] && notify_macos "Psyber iOS 续签失败" "未找到 flutter 命令，请检查 ios_resign.env"
  exit 1
fi
export PATH="$(dirname "${FLUTTER_EXEC}"):${PATH}"

DEV_JSON="${TMP_DIR}/devices.json"
PICK_RC=0
DEVICE_LINE="$(pick_target_device "${DEV_JSON}")" || PICK_RC=$?
if [[ "${PICK_RC}" -ne 0 ]]; then
  case "${PICK_RC}" in
    1) MSG="未找到匹配的已配对设备（IOS_DEVICE_ID=${IOS_DEVICE_ID}），请运行 --list-devices 核对。" ;;
    2) MSG="未发现任何已配对 iOS 设备，请先插线信任此电脑并在 Xcode 开启网络调试。" ;;
    3) MSG="发现多台已配对 iOS 设备，请在 ios_resign.env 中填写 IOS_DEVICE_ID（运行 --list-devices 查看）。" ;;
    *) MSG="查询 iOS 设备列表失败。" ;;
  esac
  log_msg "WARN" "${MSG}"
  maybe_send_overdue_warning "${MSG}" "${LAST_SUCCESS_AT}" "${NOW_EPOCH}"
  exit 0
fi

TARGET_ID="$(printf '%s' "${DEVICE_LINE}" | awk -F'\t' '{print $1}')"
TARGET_NAME="$(printf '%s' "${DEVICE_LINE}" | awk -F'\t' '{print $2}')"
TARGET_TRANSPORT="$(printf '%s' "${DEVICE_LINE}" | awk -F'\t' '{print $3}')"

log_msg "INFO" "选定设备：${TARGET_NAME}（传输：${TARGET_TRANSPORT}，id：${TARGET_ID}）"

if [[ "${SKIP_PROBE}" != "true" && "${DRY_RUN}" != "true" ]]; then
  PROBE_JSON="${TMP_DIR}/probe.json"
  if ! xcrun devicectl device info lockState --device "${TARGET_ID}" --timeout 15 --json-output "${PROBE_JSON}" >/dev/null 2>&1; then
    MSG="设备 ${TARGET_NAME} 当前不在线或不在同一 Wi-Fi，将在下次巡检自动重试。"
    log_msg "WARN" "${MSG}"
    maybe_send_overdue_warning "Psyber 即将到期，但 ${TARGET_NAME} 暂未连上同一 Wi-Fi" "${LAST_SUCCESS_AT}" "${NOW_EPOCH}"
    exit 0
  fi
fi

XCODE_ARGS=(
  -workspace Runner.xcworkspace
  -scheme Runner
  -configuration "${XCODE_CONFIG}"
  -destination "generic/platform=iOS"
  -derivedDataPath "${IOS_DERIVED_DATA_DIR}"
  -allowProvisioningUpdates
)
if [[ -n "${IOS_DEVELOPMENT_TEAM}" ]]; then
  XCODE_ARGS+=( "DEVELOPMENT_TEAM=${IOS_DEVELOPMENT_TEAM}" )
fi
XCODE_ARGS+=( build )

APP_PATH="${IOS_DERIVED_DATA_DIR}/Build/Products/${XCODE_CONFIG}-iphoneos/Runner.app"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] (cd \"${APP_DIR}\" && \"${FLUTTER_EXEC}\" build ios --config-only \"--${IOS_BUILD_MODE}\")"
  echo "[dry-run] (cd \"${APP_DIR}/ios\" && xcodebuild ${XCODE_ARGS[*]})"
  echo "[dry-run] xcrun devicectl device install app --device \"${TARGET_ID}\" \"${APP_PATH}\" --timeout 180"
  exit 0
fi

log_msg "INFO" "开始同步 Flutter iOS 配置（mode=${IOS_BUILD_MODE}）..."
if ! (cd "${APP_DIR}" && "${FLUTTER_EXEC}" build ios --config-only "--${IOS_BUILD_MODE}") >>"${LOG_FILE}" 2>&1; then
  log_msg "ERROR" "flutter build ios --config-only 失败，请查看 ${LOG_FILE}"
  [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]] && notify_macos "Psyber iOS 续签失败" "Flutter iOS 配置生成失败，请查看日志"
  exit 1
fi

log_msg "INFO" "开始执行 xcodebuild 续签与编译（-allowProvisioningUpdates）..."
if ! (cd "${APP_DIR}/ios" && xcodebuild "${XCODE_ARGS[@]}") >>"${LOG_FILE}" 2>&1; then
  log_msg "ERROR" "xcodebuild 编译或签名失败（常见原因：Xcode Apple ID 登录过期，需打开 Xcode 重新登录），请查看 ${LOG_FILE}"
  [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]] && notify_macos "Psyber iOS 续签失败" "签名或编译报错，请打开 Xcode 检查 Apple ID 登录态或查看日志"
  exit 1
fi

if [[ ! -d "${APP_PATH}" ]]; then
  log_msg "ERROR" "未找到构建产物：${APP_PATH}"
  [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]] && notify_macos "Psyber iOS 续签失败" "未找到 Runner.app 构建产物"
  exit 1
fi

PROFILE_EXPIRES_AT="未知"
MOBILEPROVISION="${APP_PATH}/embedded.mobileprovision"
if [[ -f "${MOBILEPROVISION}" ]]; then
  PROFILE_PLIST="${TMP_DIR}/provision.plist"
  if security cms -D -i "${MOBILEPROVISION}" > "${PROFILE_PLIST}" 2>/dev/null; then
    PROFILE_EXPIRES_AT="$(python3 - "${PROFILE_PLIST}" <<'PY'
import plistlib, sys
from datetime import timezone
with open(sys.argv[1], "rb") as f:
    pl = plistlib.load(f)
exp = pl.get("ExpirationDate")
if exp is not None:
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=timezone.utc)
    print(exp.astimezone().strftime("%Y-%m-%d %H:%M"))
else:
    print("未知")
PY
)"
  fi
fi

log_msg "INFO" "签名完成（描述文件有效期至 ${PROFILE_EXPIRES_AT}），正在无线安装到 ${TARGET_NAME}..."
INSTALL_JSON="${TMP_DIR}/install.json"
if ! xcrun devicectl device install app --device "${TARGET_ID}" "${APP_PATH}" --timeout 180 --json-output "${INSTALL_JSON}" >>"${LOG_FILE}" 2>&1; then
  log_msg "WARN" "无线安装失败（可能是设备断开或处于锁屏未就绪状态），本次不推进续签时间，下次巡检自动重试。详见 ${LOG_FILE}"
  maybe_send_overdue_warning "Psyber 无线安装失败，请解锁手机并保持同 Wi-Fi 后重试" "${LAST_SUCCESS_AT}" "${NOW_EPOCH}"
  exit 1
fi

DONE_EPOCH="$(date +%s)"
DONE_ISO="$(date '+%Y-%m-%d %H:%M:%S')"
write_state_json \
  "last_success_at=${DONE_EPOCH}" \
  "last_success_iso=${DONE_ISO}" \
  "profile_expires_at=${PROFILE_EXPIRES_AT}" \
  "build_mode=${IOS_BUILD_MODE}" \
  "device_id=${TARGET_ID}" \
  "last_warn_at=0"

log_msg "INFO" "Psyber iOS 自动续签与无线安装成功！新证书有效期至：${PROFILE_EXPIRES_AT}"
if [[ "${IOS_NOTIFY_ON_SUCCESS}" == "true" ]]; then
  notify_macos "Psyber iOS 续签成功" "已无线安装到 ${TARGET_NAME}，有效期至 ${PROFILE_EXPIRES_AT}"
fi
