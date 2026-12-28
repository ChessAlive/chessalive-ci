#!/usr/bin/env bash
# Promote the verified Hyderabad Pre-Prod release to Mumbai Production via
# ZERO-DISRUPTION chessgate live-game handoff (active games are NEVER interrupted).
set -euo pipefail
CI_ROOT="${CI_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
[[ "$#" -eq 0 ]] || { echo 'Usage: promote-chessd.sh' >&2; exit 64; }

OCI_HOST="${DEPLOY_HOST:-${OCI_HOST:-161.118.175.12}}"
OCI_USER="${DEPLOY_USER:-${OCI_USER:-ubuntu}}"
SSH_KEY="${DEPLOY_SSH_KEY:-${SSH_KEY:-}}"
REMOTE_ROOT="${REMOTE_ROOT:-/opt/chessalive}"
SOURCE_ROOT="${SOURCE_DIR:-/opt/chessalive/repo}"
SERVICE="${SERVICE:-chessd}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8079/health}"
HEALTH_RETRIES="${HEALTH_RETRIES:-30}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-1}"
[[ "${OCI_USER}" =~ ^[a-zA-Z0-9_.-]+$ && "${OCI_HOST}" =~ ^[a-zA-Z0-9_.:-]+$ ]] || exit 64
[[ -n "${CHESSALIVE_APPROVAL_PROOF:-}" ]] || { echo 'Promotion blocked: missing 2-of-3 admin approval or Lakshmi override proof (CHESSALIVE_APPROVAL_PROOF)' >&2; exit 64; }

CONTROL_PATH="${BUILD_SSH_CONTROL_PATH:-${TMPDIR:-/tmp}/chessalive-ci-ssh-%C}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new -o ControlMaster=auto -o "ControlPath=${CONTROL_PATH}" -o ControlPersist=300)
[[ -z "${SSH_KEY}" ]] || SSH_OPTS+=(-i "${SSH_KEY}")

source "${CI_ROOT}/release/progress.sh"
PROMOTE_PROGRESS_LOG="$(mktemp "${TMPDIR:-/tmp}/chessalive-promote-progress.XXXXXX")"
STAGE=""
WEB_BASELINE=""
DATA_TAR=""
promote_exit() {
  local status=$?
  rm -f "${WEB_BASELINE}" "${DATA_TAR}" 2>/dev/null || true
  if [[ -n "${STAGE}" ]]; then
    ssh -n "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "rm -rf '${STAGE}'" >/dev/null 2>&1 || true
  fi
  if [[ -f "${PROMOTE_PROGRESS_LOG}" ]]; then
    progress_adopt_log "${PROMOTE_PROGRESS_LOG}"
    rm -f "${PROMOTE_PROGRESS_LOG}"
  fi
  progress_on_exit "${status}"
}
trap promote_exit EXIT

progress_mark promote_verify running

# 1. Resolve & cryptographically verify approval proof against the local Hyderabad Pre-Prod release
REL_ID="$(sudo -n env CHESSALIVE_APPROVAL_PROOF="${CHESSALIVE_APPROVAL_PROOF}" python3 - "${CI_ROOT}" "${REMOTE_ROOT}" <<'PY_VERIFY'
import json, os, sys
from pathlib import Path
ci_root, root = Path(sys.argv[1]), Path(sys.argv[2])
sys.path.insert(0, str(ci_root / "release"))
import runtime_transaction as rt
state = json.loads((root / "releases" / "deployment.json").read_text())
pp = state.get("preprod") or {}
rel_id = pp.get("id")
if not rel_id:
    raise SystemExit("No verified Pre-Prod release found on Hyderabad")
rel_dir = root / "releases" / rel_id
if not (rel_dir / "chessd").is_file() or not (rel_dir / "web" / "index.html").is_file():
    raise SystemExit(f"Pre-Prod release {rel_id} is incomplete")
rt.verify_promote_approval(rel_id, os.environ.get("CHESSALIVE_APPROVAL_PROOF", ""))
print(rel_id)
PY_VERIFY
)"
echo "Verified approval proof for Hyderabad Pre-Prod release: ${REL_ID}"
REL_DIR="${REMOTE_ROOT}/releases/${REL_ID}"

# 2. Stage verified release on Mumbai in runtime_transaction.py layout for zero-disruption chessgate handoff
STAGE="$(ssh -n "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" 'mktemp -d /tmp/chessd-deploy-XXXXXXXX')"
[[ "${STAGE}" =~ ^/tmp/chessd-deploy-[a-zA-Z0-9._-]+$ ]] || { echo "Invalid Mumbai stage dir: ${STAGE}" >&2; exit 1; }

echo "Staging verified release ${REL_ID} on Mumbai (${OCI_HOST}:${STAGE}) for zero-disruption handoff..."
scp "${SSH_OPTS[@]}" -q \
  "${REL_DIR}/chessd" \
  "${REL_DIR}/chessd-migrate" \
  "${CI_ROOT}/release/runtime_transaction.py" \
  "${CI_ROOT}/release/release_store.py" \
  "${CI_ROOT}/release/handoff.py" \
  "${CI_ROOT}/release/web_archive.py" \
  "${CI_ROOT}/production/chessgate.service" \
  "${CI_ROOT}/production/chessalive-runtime.conf" \
  "${OCI_USER}@${OCI_HOST}:${STAGE}/"

# Ship updated 10k+-tuned blue/green slot unit as chessd.service
scp "${SSH_OPTS[@]}" -q "${CI_ROOT}/production/chessd@.service" "${OCI_USER}@${OCI_HOST}:${STAGE}/chessd.service"

# Ship chessgate binary (from Hyderabad build output if present, else copy existing Mumbai binary)
GATE_BIN="${SOURCE_ROOT}/apps/go-server/chessgate-linux-arm64"
if [[ -f "${GATE_BIN}" ]]; then
  scp "${SSH_OPTS[@]}" -q "${GATE_BIN}" "${OCI_USER}@${OCI_HOST}:${STAGE}/chessgate"
else
  ssh -n "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "cp -f '${REMOTE_ROOT}/bin/chessgate' '${STAGE}/chessgate'"
fi

# Pack puzzle catalog
DATA_TAR="$(mktemp "${TMPDIR:-/tmp}/chessd-promote-data.XXXXXX.tar.gz")"
tar --no-xattrs -czf "${DATA_TAR}" -C "${REL_DIR}/packages/data" .
scp "${SSH_OPTS[@]}" -q "${DATA_TAR}" "${OCI_USER}@${OCI_HOST}:${STAGE}/data.tar.gz"
rm -f "${DATA_TAR}"
DATA_TAR=""

# Stamp release.json carrying the verified Pre-Prod releaseId + git build metadata
python3 - "${REL_DIR}" "${REL_ID}" <<'PY_META' \
  | ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "cat > '${STAGE}/release.json'"
import json, sys
from pathlib import Path
rel_dir, rel_id = Path(sys.argv[1]), sys.argv[2]
meta = {}
for f in ("release.json", "manifest.json"):
    p = rel_dir / f
    if p.is_file():
        d = json.loads(p.read_text())
        if isinstance(d.get("build"), dict):
            meta.update(d["build"])
        else:
            meta.update({k: v for k, v in d.items() if k in ("commitHash", "commitMessage", "commitDate", "version")})
meta["releaseId"] = rel_id
print(json.dumps(meta))
PY_META

# Delta-stream changed web assets using Mumbai's retained release baseline
WEB_BASELINE="$(mktemp "${TMPDIR:-/tmp}/chessalive-web-baseline.XXXXXX")"
ssh -n "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "python3 '${STAGE}/web_archive.py' baseline '${REMOTE_ROOT}'" > "${WEB_BASELINE}"
python3 "${CI_ROOT}/release/web_archive.py" pack "${REL_DIR}/web" "${WEB_BASELINE}" \
  | ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "cat > '${STAGE}/web.tar.gz'"
rm -f "${WEB_BASELINE}"
WEB_BASELINE=""

progress_mark promote_verify done

# New pieces must be live before the site switches to the code that names them.
progress_mark promote_content running
env CI_ROOT="${CI_ROOT}" SOURCE_ROOT="${SOURCE_ROOT}" OCI_HOST="${OCI_HOST}" OCI_USER="${OCI_USER}" \
  SSH_KEY="${SSH_KEY}" bash "${CI_ROOT}/release/promote-content.sh" "${REL_DIR}"
progress_mark promote_content done
progress_mark promote_handoff running

# 3. Execute ZERO-DISRUPTION chessgate blue/green live-game handoff on Mumbai
#    Map runtime_transaction.py's deploy/health markers to the Promote UI's promote_handoff/promote_health IDs.
printf -v remote_cmd 'sudo -n env MODE=deploy STAGE=%q REMOTE_ROOT=%q SERVICE=%q HEALTH_URL=%q HEALTH_INTERVAL=%q HEALTH_RETRIES=%q SKIP_WEB=no CHESSALIVE_PROGRESS=%q bash -s' \
  "${STAGE}" "${REMOTE_ROOT}" "${SERVICE}" "${HEALTH_URL}" "${HEALTH_INTERVAL}" "${HEALTH_RETRIES}" "${CHESSALIVE_PROGRESS:-}"
ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "${remote_cmd}" < "${CI_ROOT}/release/runtime-transaction.sh" \
  | sed -u \
      -e 's/@@CHESSALIVE_STEP {"id":"deploy"/@@CHESSALIVE_STEP {"id":"promote_handoff"/g' \
      -e 's/@@CHESSALIVE_STEP {"id":"health"/@@CHESSALIVE_STEP {"id":"promote_health"/g' \
  | tee "${PROMOTE_PROGRESS_LOG}"
