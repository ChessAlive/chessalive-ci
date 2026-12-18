#!/usr/bin/env bash
# Zero-disruption Mumbai chessgate rollback & unified (Mumbai Prod + Hyderabad Pre-Prod) status probe.
set -euo pipefail
CI_ROOT="${CI_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
MODE=rollback
case "${1:-}" in
  "") ;;
  --status) MODE=status ;;
  *) echo 'Usage: rollback-chessd.sh [--status]' >&2; exit 64 ;;
esac
[[ "$#" -le 1 ]] || exit 64

OCI_HOST="${DEPLOY_HOST:-${OCI_HOST:-161.118.175.12}}"
OCI_USER="${DEPLOY_USER:-${OCI_USER:-ubuntu}}"
SSH_KEY="${DEPLOY_SSH_KEY:-${SSH_KEY:-}}"
REMOTE_ROOT="${REMOTE_ROOT:-/opt/chessalive}"
SERVICE="${SERVICE:-chessd}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8079/health}"
HEALTH_RETRIES="${HEALTH_RETRIES:-30}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-1}"
[[ "${OCI_USER}" =~ ^[a-zA-Z0-9_.-]+$ && "${OCI_HOST}" =~ ^[a-zA-Z0-9_.:-]+$ ]] || exit 64

CONTROL_PATH="${BUILD_SSH_CONTROL_PATH:-${TMPDIR:-/tmp}/chessalive-ci-ssh-%C}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new -o ControlMaster=auto -o "ControlPath=${CONTROL_PATH}" -o ControlPersist=300)
[[ -z "${SSH_KEY}" ]] || SSH_OPTS+=(-i "${SSH_KEY}")

if [[ "${MODE}" == status ]]; then
  printf -v status_cmd 'sudo -n env MODE=status REMOTE_ROOT=%q SERVICE=%q HEALTH_URL=%q HEALTH_RETRIES=%q HEALTH_INTERVAL=%q bash -s' \
    "${REMOTE_ROOT}" "${SERVICE}" "${HEALTH_URL}" "${HEALTH_RETRIES}" "${HEALTH_INTERVAL}"
  PROD_JSON="$(ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "${status_cmd}" < "${CI_ROOT}/release/runtime-transaction.sh" 2>/dev/null \
    || printf '%s\n' '{"available":false,"reason":"mumbai_unreachable","current":null,"previous":null}')"

  python3 - "${PROD_JSON}" "${REMOTE_ROOT}" <<'PY_MERGE'
import json, subprocess, sys, urllib.request
from pathlib import Path

prod = json.loads(sys.argv[1])
root = Path(sys.argv[2])
releases = root / "releases"

def read_json(p):
    try:
        return json.loads(Path(p).read_text())
    except (OSError, ValueError):
        return {}

def parse_uint(v):
    try:
        n = int(v)
        return n if 0 <= n < (1 << 62) else None
    except (TypeError, ValueError):
        return None

try:
    raw_state = subprocess.run(["sudo", "-n", "cat", str(releases / "deployment.json")], capture_output=True, text=True, timeout=2, check=False).stdout
    local_state = json.loads(raw_state) if raw_state.strip() else {}
except Exception:
    local_state = {}
pp = local_state.get("preprod") if isinstance(local_state.get("preprod"), dict) else None
rel_id = pp.get("id") if pp else None
rel_dir = releases / rel_id if rel_id else None
manifest = read_json(rel_dir / "manifest.json") if rel_dir else {}
complete = bool(rel_dir and (rel_dir / "chessd").is_file() and (manifest.get("complete") is True or (rel_dir / "web" / "index.html").is_file()))
build = manifest.get("build") if isinstance(manifest.get("build"), dict) and manifest.get("build") else {
    k: manifest.get(k) for k in ("commitHash", "commitMessage", "commitDate", "version") if manifest.get(k) is not None
}

sys_active = "inactive"
mem_bytes = None
peak_bytes = None
cpu_sec = None
try:
    out = subprocess.run(
        ["systemctl", "show", "chessd-preprod.service", "--property=ActiveState,MemoryCurrent,MemoryPeak,CPUUsageNSec"],
        capture_output=True, text=True, timeout=2, check=False
    ).stdout
    props = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    sys_active = props.get("ActiveState", "inactive")
    mem_bytes = parse_uint(props.get("MemoryCurrent"))
    peak_bytes = parse_uint(props.get("MemoryPeak"))
    cpu_ns = parse_uint(props.get("CPUUsageNSec"))
    if cpu_ns is not None:
        cpu_sec = round(cpu_ns / 1e9, 2)
except Exception:
    pass

healthy = False
if sys_active == "active":
    try:
        with urllib.request.urlopen("http://127.0.0.1:8083/health", timeout=2) as resp:
            healthy = json.loads(resp.read().decode("utf-8")).get("ok") is True
    except Exception:
        healthy = False

prod_cur = prod.get("current") or {}
prod_rel_id = prod_cur.get("releaseId") or prod_cur.get("id")
if not prod_rel_id:
    pods = (prod.get("topology") or {}).get("pods") or []
    active_pod = next((p for p in pods if p.get("role") == "active"), None) or next((p for p in pods if p.get("writer") is True), None)
    if active_pod:
        prod_rel_id = active_pod.get("releaseId")
needs_recovery = prod.get("reason") == "recovery_required"
in_sync = bool(rel_id and prod_rel_id and rel_id == prod_rel_id)
promotable = bool(complete and healthy and not in_sync and not needs_recovery)
reason = (
    "recovery_required" if needs_recovery else
    "ready_to_promote" if promotable else
    "already_live" if (in_sync and complete) else
    "no_preprod_release" if not rel_id else
    "incomplete_release" if not complete else
    "preprod_unhealthy"
)

preprod_obj = {
    "releaseId": rel_id,
    "slot": "preprod",
    "port": 8083,
    "endpoint": "hyderabad:8083",
    "complete": complete,
    "healthy": healthy,
    "systemdState": sys_active,
    "inSyncWithProd": in_sync,
    "promotable": promotable,
    "reason": reason,
    "build": build,
    "version": manifest.get("clientVersion") or manifest.get("version") or build.get("version") or rel_id,
    "commitHash": build.get("commitHash"),
    "commitMessage": build.get("commitMessage"),
    "commitDate": build.get("commitDate"),
    "traffic": {"webSockets": 0, "chatSockets": 0},
    "resources": {
        "memoryBytes": mem_bytes,
        "peakMemoryBytes": peak_bytes,
        "cpuSeconds": cpu_sec,
        "dbPoolMax": 12,
    },
}

prod["preprod"] = preprod_obj
if isinstance(prod.get("topology"), dict):
    prod["topology"]["preprod"] = preprod_obj
print(json.dumps(prod))
PY_MERGE
  exit 0
fi

source "${CI_ROOT}/release/progress.sh"
ROLLBACK_PROGRESS_LOG="$(mktemp "${TMPDIR:-/tmp}/chessalive-rollback-progress.XXXXXX")"
rollback_exit() {
  local status=$?
  if [[ -f "${ROLLBACK_PROGRESS_LOG}" ]]; then
    progress_adopt_log "${ROLLBACK_PROGRESS_LOG}"
    rm -f "${ROLLBACK_PROGRESS_LOG}"
  fi
  progress_on_exit "${status}"
}
trap rollback_exit EXIT

progress_mark rollback_prepare running
printf -v remote_cmd 'sudo -n env MODE=rollback REMOTE_ROOT=%q SERVICE=%q HEALTH_URL=%q HEALTH_RETRIES=%q HEALTH_INTERVAL=%q CHESSALIVE_PROGRESS=%q bash -s' \
  "${REMOTE_ROOT}" "${SERVICE}" "${HEALTH_URL}" "${HEALTH_RETRIES}" "${HEALTH_INTERVAL}" "${CHESSALIVE_PROGRESS:-}"
ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "${remote_cmd}" < "${CI_ROOT}/release/runtime-transaction.sh" | tee "${ROLLBACK_PROGRESS_LOG}"
