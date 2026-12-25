#!/usr/bin/env bash
set -euo pipefail

# Psyber iOS 免费个人签名自动续签与无线安装脚本
# 原理：按描述文件真实到期时间判断是否临期 -> 探测已配对 iOS 设备是否在线 ->
#       临期（或 --renew）时先备份移走本地旧缓存 ->
#       使用 xcodebuild -allowProvisioningUpdates 拉取新描述文件并编译（失败自动还原旧缓存） ->
#       校验到期时间后通过 xcrun devicectl 无线覆盖安装到手机（保留 Keychain 与本地数据）。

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
IOS_RENEW_BEFORE_DAYS="${IOS_RENEW_BEFORE_DAYS:-}"
IOS_WARN_AFTER_DAYS="${IOS_WARN_AFTER_DAYS:-6}"
IOS_BUNDLE_ID="${IOS_BUNDLE_ID:-}"
IOS_PROVISIONING_PROFILES_DIR="${IOS_PROVISIONING_PROFILES_DIR:-}"
IOS_RESIGN_STATE_DIR="${IOS_RESIGN_STATE_DIR:-${HOME}/.psyber/ios-resign}"
IOS_DERIVED_DATA_DIR="${IOS_DERIVED_DATA_DIR:-${APP_DIR}/build/ios_resign_derived}"
IOS_NOTIFY_ON_SUCCESS="${IOS_NOTIFY_ON_SUCCESS:-true}"
IOS_NOTIFY_ON_FAILURE="${IOS_NOTIFY_ON_FAILURE:-true}"
FLUTTER_BIN="${FLUTTER_BIN:-}"

ACTION="run"
FORCE="false"
RENEW="false"
DRY_RUN="false"
SKIP_PROBE="false"

usage() {
  cat <<'EOF'
用法：ios_resign.sh [选项]

选项：
  --force            忽略距到期时间的跳过阈值，立即编译安装（仅在临期时才强制刷新描述文件）
  --renew            先备份移走本地旧描述文件缓存，强制向 Apple 拉取新的 7 天描述文件（隐含 --force）
  --status           查看本地续签状态、已装/缓存描述文件真实到期时间与设备列表
  --list-devices     仅列出当前 Mac 已配对的 iOS 设备
  --device <id>      指定目标设备（identifier / UDID / 设备名）
  --team <team_id>   临时覆盖 Xcode 签名团队 ID
  --mode <mode>      编译模式：release（默认）/ profile / debug
  --skip-probe       跳过设备在线探测，直接编译并尝试安装
  --dry-run          仅检查条件并打印将执行的命令，不实际移动缓存、编译或安装
  -h, --help         显示本帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      FORCE="true"
      shift
      ;;
    --renew)
      FORCE="true"
      RENEW="true"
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

if [[ -n "${IOS_RENEW_BEFORE_DAYS}" ]]; then
  RENEW_BEFORE_DAYS="${IOS_RENEW_BEFORE_DAYS}"
else
  RENEW_BEFORE_DAYS=$(( 7 - IOS_RESIGN_INTERVAL_DAYS ))
  if [[ "${RENEW_BEFORE_DAYS}" -lt 1 ]]; then
    RENEW_BEFORE_DAYS=1
  fi
fi
if [[ ! "${RENEW_BEFORE_DAYS}" =~ ^[0-9]+$ ]]; then
  echo "错误：IOS_RENEW_BEFORE_DAYS 必须是非负整数，当前为：${RENEW_BEFORE_DAYS}" >&2
  exit 2
fi
RENEW_BEFORE_SEC=$(( RENEW_BEFORE_DAYS * 86400 ))

WARN_BEFORE_DAYS=$(( 7 - IOS_WARN_AFTER_DAYS ))
if [[ "${WARN_BEFORE_DAYS}" -lt 0 ]]; then
  WARN_BEFORE_DAYS=0
fi
WARN_BEFORE_SEC=$(( WARN_BEFORE_DAYS * 86400 ))

if [[ -n "${IOS_PROVISIONING_PROFILES_DIR}" ]]; then
  PROFILE_DIRS=( "${IOS_PROVISIONING_PROFILES_DIR}" )
else
  PROFILE_DIRS=(
    "${HOME}/Library/Developer/Xcode/UserData/Provisioning Profiles"
    "${HOME}/Library/MobileDevice/Provisioning Profiles"
  )
fi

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

parse_local_time_epoch() {
  local ts="$1"
  if [[ -z "${ts}" || "${ts}" == "未知" ]]; then
    echo "0"
    return 0
  fi
  python3 - "${ts}" <<'PY'
import sys
from datetime import datetime
raw = sys.argv[1].strip()
for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
    try:
        dt = datetime.strptime(raw, fmt)
        print(int(dt.astimezone().timestamp()))
        sys.exit(0)
    except ValueError:
        pass
print(0)
PY
}

read_installed_expiry_epoch() {
  local exp_epoch
  exp_epoch="$(read_state_field "profile_expires_epoch" "0")"
  if [[ "${exp_epoch}" =~ ^[0-9]+$ && "${exp_epoch}" -gt 0 ]]; then
    echo "${exp_epoch}"
    return 0
  fi
  local exp_str
  exp_str="$(read_state_field "profile_expires_at" "")"
  parse_local_time_epoch "${exp_str}"
}

format_remaining() {
  local target_epoch="$1"
  local now_epoch="$2"
  python3 - "${target_epoch}" "${now_epoch}" <<'PY'
import sys
target, now = int(sys.argv[1]), int(sys.argv[2])
diff = target - now
if diff <= 0:
    print(f"已过期 {abs(diff) / 3600:.1f} 小时")
elif diff < 86400 * 2:
    print(f"剩 {diff / 3600:.1f} 小时")
else:
    print(f"剩 {diff / 86400:.1f} 天")
PY
}

read_runner_project_settings() {
  local pbxproj="${APP_DIR}/ios/Runner.xcodeproj/project.pbxproj"
  local config_name="${1:-Release}"
  if [[ ! -f "${pbxproj}" ]]; then
    printf '\t\n'
    return 0
  fi
  python3 - "${pbxproj}" "${config_name}" <<'PY'
import pathlib, re, sys
pbxproj, config_name = sys.argv[1], sys.argv[2]
text = pathlib.Path(pbxproj).read_text(encoding="utf-8", errors="ignore")

nt_sec = re.search(r"/\*\s*Begin PBXNativeTarget section\s*\*/(.*?)/\*\s*End PBXNativeTarget section\s*\*/", text, re.S)
cl_sec = re.search(r"/\*\s*Begin XCConfigurationList section\s*\*/(.*?)/\*\s*End XCConfigurationList section\s*\*/", text, re.S)
bc_sec = re.search(r"/\*\s*Begin XCBuildConfiguration section\s*\*/(.*?)/\*\s*End XCBuildConfiguration section\s*\*/", text, re.S)
if not (nt_sec and cl_sec and bc_sec):
    print("\t")
    sys.exit(0)

cl_id = None
for block_m in re.finditer(r"([A-F0-9]{24})\s*(?:/\*.*?\*/)?\s*=\s*\{(.*?)\n\t\t\};", nt_sec.group(1), re.S):
    body = block_m.group(2)
    name_m = re.search(r'\bname = ("?[^;"]+"?);', body)
    if name_m and name_m.group(1).strip('"') == "Runner":
        cl_m = re.search(r"\bbuildConfigurationList = ([A-F0-9]{24})", body)
        if cl_m:
            cl_id = cl_m.group(1)
        break

if not cl_id:
    print("\t")
    sys.exit(0)

cl_m = re.search(rf"{cl_id}\s*(?:/\*.*?\*/)?\s*=\s*\{{(.*?)\n\t\t\}};", cl_sec.group(1), re.S)
if not cl_m:
    print("\t")
    sys.exit(0)

configs = re.findall(r"([A-F0-9]{24})\s*/\*\s*([^*]+?)\s*\*/", cl_m.group(1))
chosen = None
for cid, cname in configs:
    if cname.strip().lower() == config_name.lower():
        chosen = cid
        break
if not chosen and configs:
    chosen = configs[0][0]

bundle_id = ""
team_id = ""
if chosen:
    cfg_m = re.search(rf"{chosen}\s*(?:/\*.*?\*/)?\s*=\s*\{{(.*?)\n\t\t\}};", bc_sec.group(1), re.S)
    if cfg_m:
        body = cfg_m.group(1)
        bid_m = re.search(r'\bPRODUCT_BUNDLE_IDENTIFIER = "?([^;"]+)"?;', body)
        tid_m = re.search(r'\bDEVELOPMENT_TEAM = "?([^;"]+)"?;', body)
        if bid_m:
            bundle_id = bid_m.group(1).strip()
        if tid_m:
            team_id = tid_m.group(1).strip()

print(f"{bundle_id}\t{team_id}")
PY
}

read_mobileprovision_info() {
  local mp_path="$1"
  if [[ ! -f "${mp_path}" ]]; then
    printf '0\t未知\t\n'
    return 0
  fi
  python3 - "${mp_path}" <<'PY'
import plistlib, subprocess, sys
from datetime import timezone
path = sys.argv[1]
p = subprocess.run(["security", "cms", "-D", "-i", path], capture_output=True)
if p.returncode != 0:
    print("0\t未知\t")
    sys.exit(0)
try:
    pl = plistlib.loads(p.stdout)
except Exception:
    print("0\t未知\t")
    sys.exit(0)
exp = pl.get("ExpirationDate")
uuid = pl.get("UUID", "")
if exp is None:
    print(f"0\t未知\t{uuid}")
    sys.exit(0)
if exp.tzinfo is None:
    exp = exp.replace(tzinfo=timezone.utc)
print(f"{int(exp.timestamp())}\t{exp.astimezone().strftime('%Y-%m-%d %H:%M')}\t{uuid}")
PY
}

# 扫描本地匹配的 Xcode 自动管理描述文件，每行输出：epoch\texp_iso\tuuid\tpath
list_matching_managed_profiles() {
  local bundle_id="$1"
  local team_id="$2"
  local target_udid="${3:-}"
  if [[ -z "${bundle_id}" ]]; then
    return 0
  fi
  python3 - "${bundle_id}" "${team_id}" "${target_udid}" "${PROFILE_DIRS[@]}" <<'PY'
import os, plistlib, subprocess, sys
from datetime import timezone

bundle_id, team_id, target_udid = sys.argv[1], sys.argv[2], sys.argv[3]
dirs = sys.argv[4:]
rows = []
for d in dirs:
    if not os.path.isdir(d):
        continue
    for entry in os.listdir(d):
        if not entry.endswith(".mobileprovision"):
            continue
        full = os.path.join(d, entry)
        if not os.path.isfile(full):
            continue
        p = subprocess.run(["security", "cms", "-D", "-i", full], capture_output=True)
        if p.returncode != 0:
            continue
        try:
            pl = plistlib.loads(p.stdout)
        except Exception:
            continue
        if pl.get("IsXcodeManaged") is not True:
            continue
        ent = pl.get("Entitlements") or {}
        app_id = ent.get("application-identifier", "")
        if team_id:
            if app_id != f"{team_id}.{bundle_id}":
                continue
        else:
            parts = app_id.split(".", 1)
            if len(parts) != 2 or parts[1] != bundle_id:
                continue
        if target_udid and not pl.get("ProvisionsAllDevices"):
            devs = pl.get("ProvisionedDevices") or []
            if target_udid not in devs:
                continue
        exp = pl.get("ExpirationDate")
        if exp is None:
            continue
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=timezone.utc)
        epoch = int(exp.timestamp())
        exp_str = exp.astimezone().strftime("%Y-%m-%d %H:%M")
        uuid = pl.get("UUID", "")
        rows.append((epoch, exp_str, uuid, full))

rows.sort(key=lambda x: x[0], reverse=True)
for epoch, exp_str, uuid, full in rows:
    print(f"{epoch}\t{exp_str}\t{uuid}\t{full}")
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
        print(f"{dev.get('identifier','')}\t{dp.get('name','iOS Device')}\t{cp.get('transportType','?')}\t{hp.get('udid','')}")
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
    printf '%s\n' "${rows}" | awk -F'\t' 'NR==1 {print $1 "\t" $2 "\t" $4 "\t" $6}'
    return 0
  else
    # 多台已配对设备时优先挑唯一处于 connected 隧道的设备；否则提示显式配置 IOS_DEVICE_ID
    local connected
    connected="$(printf '%s\n' "${rows}" | awk -F'\t' '$5=="connected" {print $1 "\t" $2 "\t" $4 "\t" $6}')"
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
  local installed_exp="$2"
  local now="$3"
  if [[ "${installed_exp}" -gt 0 ]]; then
    local remain=$(( installed_exp - now ))
    if [[ "${remain}" -gt "${WARN_BEFORE_SEC}" ]]; then
      return 0
    fi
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
BACKUP_DIR="${TMP_DIR}/profile_backup"
BACKUP_MANIFEST="${BACKUP_DIR}/manifest.tsv"
BACKUP_PENDING="false"
LOCK_HELD="false"

restore_backed_up_profiles() {
  if [[ "${BACKUP_PENDING}" != "true" || ! -f "${BACKUP_MANIFEST}" ]]; then
    return 0
  fi
  local restored=0
  while IFS=$'\t' read -r orig_path backup_path; do
    if [[ -n "${orig_path}" && -n "${backup_path}" && -f "${backup_path}" && ! -e "${orig_path}" ]]; then
      mkdir -p "$(dirname "${orig_path}")"
      mv -f "${backup_path}" "${orig_path}"
      restored=$(( restored + 1 ))
    fi
  done < "${BACKUP_MANIFEST}"
  BACKUP_PENDING="false"
  if [[ "${restored}" -gt 0 ]]; then
    log_msg "INFO" "已自动还原 ${restored} 个旧描述文件缓存。"
  fi
}

cleanup() {
  restore_backed_up_profiles || true
  rm -rf "${TMP_DIR}"
  if [[ "${LOCK_HELD}" == "true" ]]; then
    rm -rf "${LOCK_DIR}"
  fi
}
trap cleanup EXIT

PROJECT_SETTINGS="$(read_runner_project_settings "${XCODE_CONFIG}")"
BUNDLE_ID="${IOS_BUNDLE_ID:-$(printf '%s' "${PROJECT_SETTINGS}" | awk -F'\t' '{print $1}')}"
DETECTED_TEAM="$(printf '%s' "${PROJECT_SETTINGS}" | awk -F'\t' '{print $2}')"
EFFECTIVE_TEAM="${IOS_DEVELOPMENT_TEAM:-${DETECTED_TEAM}}"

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
  LAST_RENEW_ISO="$(read_state_field "last_success_iso" "从未记录")"
  LAST_INSTALL_ISO="$(read_state_field "last_install_iso" "${LAST_RENEW_ISO}")"
  PROFILE_EXP="$(read_state_field "profile_expires_at" "未知")"
  INSTALLED_EXP_EPOCH="$(read_installed_expiry_epoch)"
  LAST_MODE="$(read_state_field "build_mode" "${IOS_BUILD_MODE}")"
  NOW_EPOCH="$(date +%s)"
  echo "状态文件：${STATE_FILE}"
  echo "日志文件：${LOG_FILE}"
  echo "Bundle ID：${BUNDLE_ID:-未知}（Team：${EFFECTIVE_TEAM:-未指定}）"
  echo "上次安装成功：${LAST_INSTALL_ISO}（模式：${LAST_MODE}）"
  echo "上次真续签成功：${LAST_RENEW_ISO}"
  if [[ "${INSTALLED_EXP_EPOCH}" -gt 0 ]]; then
    echo "手机已装到期：${PROFILE_EXP}（$(format_remaining "${INSTALLED_EXP_EPOCH}" "${NOW_EPOCH}")）"
  else
    echo "手机已装到期：${PROFILE_EXP}"
  fi
  CACHE_TOP="$(list_matching_managed_profiles "${BUNDLE_ID}" "${EFFECTIVE_TEAM}" | head -n 1 || true)"
  if [[ -n "${CACHE_TOP}" ]]; then
    CACHE_EXP_EPOCH="$(printf '%s' "${CACHE_TOP}" | awk -F'\t' '{print $1}')"
    CACHE_EXP_STR="$(printf '%s' "${CACHE_TOP}" | awk -F'\t' '{print $2}')"
    CACHE_UUID="$(printf '%s' "${CACHE_TOP}" | awk -F'\t' '{print $3}')"
    echo "本地缓存到期：${CACHE_EXP_STR}（$(format_remaining "${CACHE_EXP_EPOCH}" "${NOW_EPOCH}")，UUID：${CACHE_UUID}）"
  else
    echo "本地缓存到期：未发现匹配的 Xcode 自动管理描述文件"
  fi
  echo "续签触发阈值：剩余 ≤ ${RENEW_BEFORE_DAYS} 天（自动续签）；临期提醒阈值：剩余 ≤ ${WARN_BEFORE_DAYS} 天"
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
INSTALLED_EXP_EPOCH="$(read_installed_expiry_epoch)"
INSTALLED_EXP_STR="$(read_state_field "profile_expires_at" "未知")"

# 定时巡检只看“手机上实际已装描述文件”的真实剩余时间；推包/Debug 不会误重置倒计时
if [[ "${FORCE}" != "true" && "${INSTALLED_EXP_EPOCH}" -gt 0 ]]; then
  REMAIN_SEC=$(( INSTALLED_EXP_EPOCH - NOW_EPOCH ))
  if [[ "${REMAIN_SEC}" -gt "${RENEW_BEFORE_SEC}" ]]; then
    REMAIN_DESC="$(format_remaining "${INSTALLED_EXP_EPOCH}" "${NOW_EPOCH}")"
    log_msg "INFO" "已装描述文件有效期至 ${INSTALLED_EXP_STR}（${REMAIN_DESC}，超过 ${RENEW_BEFORE_DAYS} 天阈值），跳过。"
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
  maybe_send_overdue_warning "${MSG}" "${INSTALLED_EXP_EPOCH}" "${NOW_EPOCH}"
  exit 0
fi

TARGET_ID="$(printf '%s' "${DEVICE_LINE}" | awk -F'\t' '{print $1}')"
TARGET_NAME="$(printf '%s' "${DEVICE_LINE}" | awk -F'\t' '{print $2}')"
TARGET_TRANSPORT="$(printf '%s' "${DEVICE_LINE}" | awk -F'\t' '{print $3}')"
TARGET_UDID="$(printf '%s' "${DEVICE_LINE}" | awk -F'\t' '{print $4}')"

log_msg "INFO" "选定设备：${TARGET_NAME}（传输：${TARGET_TRANSPORT}，id：${TARGET_ID}）"

if [[ "${SKIP_PROBE}" != "true" && "${DRY_RUN}" != "true" ]]; then
  PROBE_JSON="${TMP_DIR}/probe.json"
  if ! xcrun devicectl device info lockState --device "${TARGET_ID}" --timeout 15 --json-output "${PROBE_JSON}" >/dev/null 2>&1; then
    MSG="设备 ${TARGET_NAME} 当前不在线或不在同一 Wi-Fi，将在下次巡检自动重试。"
    log_msg "WARN" "${MSG}"
    maybe_send_overdue_warning "Psyber 将于 ${INSTALLED_EXP_STR} 到期，但 ${TARGET_NAME} 暂未连上同一 Wi-Fi" "${INSTALLED_EXP_EPOCH}" "${NOW_EPOCH}"
    exit 0
  fi
fi

# 检查本地 Xcode 缓存的描述文件是否临期（或包含目标设备）；临期或 --renew 才挪走旧缓存强制拉新
MATCHING_FOR_DEVICE="$(list_matching_managed_profiles "${BUNDLE_ID}" "${EFFECTIVE_TEAM}" "${TARGET_UDID}" || true)"
LOCAL_EXP_EPOCH="0"
LOCAL_EXP_STR="未知"
LOCAL_UUID=""
if [[ -n "${MATCHING_FOR_DEVICE}" ]]; then
  LOCAL_TOP="$(printf '%s\n' "${MATCHING_FOR_DEVICE}" | head -n 1)"
  LOCAL_EXP_EPOCH="$(printf '%s' "${LOCAL_TOP}" | awk -F'\t' '{print $1}')"
  LOCAL_EXP_STR="$(printf '%s' "${LOCAL_TOP}" | awk -F'\t' '{print $2}')"
  LOCAL_UUID="$(printf '%s' "${LOCAL_TOP}" | awk -F'\t' '{print $3}')"
fi

NEED_RENEW="false"
RENEW_REASON=""
if [[ "${RENEW}" == "true" ]]; then
  NEED_RENEW="true"
  RENEW_REASON="指定了 --renew"
elif [[ "${LOCAL_EXP_EPOCH}" -gt 0 ]]; then
  LOCAL_REMAIN_SEC=$(( LOCAL_EXP_EPOCH - NOW_EPOCH ))
  if [[ "${LOCAL_REMAIN_SEC}" -le "${RENEW_BEFORE_SEC}" ]]; then
    NEED_RENEW="true"
    RENEW_REASON="本地缓存描述文件 ${LOCAL_EXP_STR}（$(format_remaining "${LOCAL_EXP_EPOCH}" "${NOW_EPOCH}")）已进入续签窗口"
  fi
fi

MATCHING_ALL_TEAM_BUNDLE=""
if [[ "${NEED_RENEW}" == "true" ]]; then
  MATCHING_ALL_TEAM_BUNDLE="$(list_matching_managed_profiles "${BUNDLE_ID}" "${EFFECTIVE_TEAM}" "" || true)"
fi

XCODE_DESTINATION="generic/platform=iOS"
USE_DEVICE_DESTINATION="false"
if [[ -n "${TARGET_UDID}" && "${SKIP_PROBE}" != "true" ]]; then
  XCODE_DESTINATION="id=${TARGET_UDID}"
  USE_DEVICE_DESTINATION="true"
fi

XCODE_ARGS=(
  -workspace Runner.xcworkspace
  -scheme Runner
  -configuration "${XCODE_CONFIG}"
  -destination "${XCODE_DESTINATION}"
  -derivedDataPath "${IOS_DERIVED_DATA_DIR}"
  -allowProvisioningUpdates
)
if [[ "${USE_DEVICE_DESTINATION}" == "true" ]]; then
  # 续签时配合具体设备 destination 自动登记/刷新设备描述文件，避免 generic 目标报 "Your team has no devices"
  XCODE_ARGS+=( -allowProvisioningDeviceRegistration )
fi
if [[ -n "${IOS_DEVELOPMENT_TEAM}" ]]; then
  XCODE_ARGS+=( "DEVELOPMENT_TEAM=${IOS_DEVELOPMENT_TEAM}" )
fi
XCODE_ARGS+=( build )

APP_PATH="${IOS_DERIVED_DATA_DIR}/Build/Products/${XCODE_CONFIG}-iphoneos/Runner.app"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[dry-run] Bundle ID=${BUNDLE_ID:-未知} Team=${EFFECTIVE_TEAM:-未指定}"
  echo "[dry-run] 已装到期=${INSTALLED_EXP_STR}（epoch=${INSTALLED_EXP_EPOCH}），本地缓存到期=${LOCAL_EXP_STR}（epoch=${LOCAL_EXP_EPOCH}，阈值=${RENEW_BEFORE_DAYS} 天）"
  echo "[dry-run] NEED_RENEW=${NEED_RENEW}${RENEW_REASON:+（${RENEW_REASON}）}"
  if [[ "${NEED_RENEW}" == "true" && -n "${MATCHING_ALL_TEAM_BUNDLE}" ]]; then
    printf '%s\n' "${MATCHING_ALL_TEAM_BUNDLE}" | while IFS=$'\t' read -r _p_epoch _p_exp _p_uuid p_path; do
      echo "[dry-run] 将临时备份并移走旧缓存：${p_path}（到期 ${_p_exp}）"
    done
  fi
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

if [[ "${NEED_RENEW}" == "true" && -n "${MATCHING_ALL_TEAM_BUNDLE}" ]]; then
  log_msg "INFO" "触发描述文件刷新（${RENEW_REASON}），临时备份并移走旧缓存..."
  mkdir -p "${BACKUP_DIR}"
  : > "${BACKUP_MANIFEST}"
  BACKUP_IDX=0
  while IFS=$'\t' read -r _p_epoch _p_exp _p_uuid p_path; do
    if [[ -n "${p_path}" && -f "${p_path}" ]]; then
      BACKUP_IDX=$(( BACKUP_IDX + 1 ))
      BACKUP_TARGET="${BACKUP_DIR}/${BACKUP_IDX}_$(basename "${p_path}")"
      printf '%s\t%s\n' "${p_path}" "${BACKUP_TARGET}" >> "${BACKUP_MANIFEST}"
      mv -f "${p_path}" "${BACKUP_TARGET}"
      BACKUP_PENDING="true"
    fi
  done <<< "${MATCHING_ALL_TEAM_BUNDLE}"
fi

log_msg "INFO" "开始执行 xcodebuild 编译与签名（destination=${XCODE_DESTINATION}，-allowProvisioningUpdates，强制刷新缓存=${NEED_RENEW}）..."
XCODE_OUT="${TMP_DIR}/xcodebuild.log"
if ! (cd "${APP_DIR}/ios" && xcodebuild "${XCODE_ARGS[@]}") >"${XCODE_OUT}" 2>&1; then
  cat "${XCODE_OUT}" >>"${LOG_FILE}"
  restore_backed_up_profiles
  FIRST_ERR="$(grep -m 1 -E ': error:|xcodebuild: error:' "${XCODE_OUT}" | sed -E 's/^.*error:[[:space:]]*//' | cut -c1-180 || true)"
  ERR_HINT="请查看 ${LOG_FILE}"
  if printf '%s' "${FIRST_ERR}" | grep -qi "No Accounts"; then
    ERR_HINT="请在 Xcode → Settings → Accounts 重新登录 Apple ID"
  elif printf '%s' "${FIRST_ERR}" | grep -qi "timed out"; then
    ERR_HINT="连接 Apple 签名服务器超时，请检查网络或代理设置后重试"
  elif printf '%s' "${FIRST_ERR}" | grep -qi "no devices"; then
    ERR_HINT="Apple 团队未识别到可用设备，请确认 Xcode 账号与目标设备一致并保持设备在线"
  fi
  if [[ -n "${FIRST_ERR}" ]]; then
    log_msg "ERROR" "xcodebuild 编译或签名失败：${FIRST_ERR}（${ERR_HINT}）"
  else
    log_msg "ERROR" "xcodebuild 编译或签名失败（${ERR_HINT}）"
  fi
  [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]] && notify_macos "Psyber iOS 续签失败" "${ERR_HINT}"
  exit 1
fi
cat "${XCODE_OUT}" >>"${LOG_FILE}"

if [[ ! -d "${APP_PATH}" ]]; then
  restore_backed_up_profiles
  log_msg "ERROR" "未找到构建产物：${APP_PATH}"
  [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]] && notify_macos "Psyber iOS 续签失败" "未找到 Runner.app 构建产物"
  exit 1
fi

PROFILE_INFO="$(read_mobileprovision_info "${APP_PATH}/embedded.mobileprovision")"
NEW_EXP_EPOCH="$(printf '%s' "${PROFILE_INFO}" | awk -F'\t' '{print $1}')"
PROFILE_EXPIRES_AT="$(printf '%s' "${PROFILE_INFO}" | awk -F'\t' '{print $2}')"
NEW_PROFILE_UUID="$(printf '%s' "${PROFILE_INFO}" | awk -F'\t' '{print $3}')"

if [[ "${NEW_EXP_EPOCH}" -le 0 ]]; then
  restore_backed_up_profiles
  log_msg "ERROR" "无法读取构建产物中的 embedded.mobileprovision 到期时间，已中止。"
  [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]] && notify_macos "Psyber iOS 续签失败" "无法读取新描述文件有效期"
  exit 1
fi

# 确认新描述文件有效且没有丢失本地缓存后再释放备份
CACHE_AFTER_TOP="$(list_matching_managed_profiles "${BUNDLE_ID}" "${EFFECTIVE_TEAM}" "${TARGET_UDID}" | head -n 1 || true)"
if [[ -n "${CACHE_AFTER_TOP}" ]]; then
  BACKUP_PENDING="false"
else
  restore_backed_up_profiles
fi

CACHE_RENEWED="true"
if [[ "${NEED_RENEW}" == "true" && "${LOCAL_EXP_EPOCH}" -gt 0 && "${NEW_EXP_EPOCH}" -le $(( LOCAL_EXP_EPOCH + 60 )) ]]; then
  CACHE_RENEWED="false"
  log_msg "WARN" "xcodebuild 已完成，但描述文件到期时间未往后延长（仍为 ${PROFILE_EXPIRES_AT}，旧缓存为 ${LOCAL_EXP_STR}）。"
  if [[ "${FORCE}" != "true" ]]; then
    maybe_send_overdue_warning "Psyber 描述文件未能续签（仍将于 ${PROFILE_EXPIRES_AT} 到期），请检查 Xcode Apple ID 登录态" "${NEW_EXP_EPOCH}" "${NOW_EPOCH}"
    exit 1
  fi
fi

DID_RENEW="false"
if [[ "${NEW_EXP_EPOCH}" -gt $(( INSTALLED_EXP_EPOCH + 60 )) ]]; then
  DID_RENEW="true"
elif [[ "${NEED_RENEW}" == "true" && "${CACHE_RENEWED}" == "true" ]]; then
  DID_RENEW="true"
fi

log_msg "INFO" "签名完成（描述文件有效期至 ${PROFILE_EXPIRES_AT}，UUID：${NEW_PROFILE_UUID:-未知}），正在无线安装到 ${TARGET_NAME}..."
INSTALL_JSON="${TMP_DIR}/install.json"
if ! xcrun devicectl device install app --device "${TARGET_ID}" "${APP_PATH}" --timeout 180 --json-output "${INSTALL_JSON}" >>"${LOG_FILE}" 2>&1; then
  log_msg "WARN" "无线安装失败（可能是设备断开或处于锁屏未就绪状态），本次不推进手机已装到期时间，下次巡检自动重试。详见 ${LOG_FILE}"
  maybe_send_overdue_warning "Psyber 无线安装失败，请解锁手机并保持同 Wi-Fi 后重试" "${INSTALLED_EXP_EPOCH}" "${NOW_EPOCH}"
  exit 1
fi

DONE_EPOCH="$(date +%s)"
DONE_ISO="$(date '+%Y-%m-%d %H:%M:%S')"
STATE_UPDATES=(
  "last_install_at=${DONE_EPOCH}"
  "last_install_iso=${DONE_ISO}"
  "profile_expires_at=${PROFILE_EXPIRES_AT}"
  "profile_expires_epoch=${NEW_EXP_EPOCH}"
  "profile_uuid=${NEW_PROFILE_UUID}"
  "build_mode=${IOS_BUILD_MODE}"
  "device_id=${TARGET_ID}"
)
if [[ "${DID_RENEW}" == "true" ]]; then
  STATE_UPDATES+=(
    "last_success_at=${DONE_EPOCH}"
    "last_success_iso=${DONE_ISO}"
    "last_warn_at=0"
  )
fi
write_state_json "${STATE_UPDATES[@]}"

if [[ "${DID_RENEW}" == "true" ]]; then
  log_msg "INFO" "Psyber iOS 自动续签与无线安装成功！新描述文件有效期至：${PROFILE_EXPIRES_AT}"
  if [[ "${IOS_NOTIFY_ON_SUCCESS}" == "true" ]]; then
    notify_macos "Psyber iOS 续签成功" "已无线安装到 ${TARGET_NAME}，有效期至 ${PROFILE_EXPIRES_AT}"
  fi
elif [[ "${CACHE_RENEWED}" == "false" ]]; then
  log_msg "WARN" "Psyber 已无线安装到 ${TARGET_NAME}，但描述文件未能延长（仍将于 ${PROFILE_EXPIRES_AT} 到期），未重置续签记录。"
  if [[ "${IOS_NOTIFY_ON_FAILURE}" == "true" ]]; then
    notify_macos "Psyber 描述文件未延长" "代码已安装，但签名仍将于 ${PROFILE_EXPIRES_AT} 到期，请检查 Xcode 账号状态"
  fi
  if [[ "${RENEW}" == "true" ]]; then
    exit 1
  fi
else
  REMAIN_DESC="$(format_remaining "${NEW_EXP_EPOCH}" "${DONE_EPOCH}")"
  log_msg "INFO" "Psyber 已无线安装到 ${TARGET_NAME}（沿用现有描述文件，有效期至：${PROFILE_EXPIRES_AT}，${REMAIN_DESC}）。"
  if [[ "${IOS_NOTIFY_ON_SUCCESS}" == "true" ]]; then
    notify_macos "Psyber 已无线安装" "已安装到 ${TARGET_NAME}（沿用描述文件，有效期至 ${PROFILE_EXPIRES_AT}）"
  fi
fi
