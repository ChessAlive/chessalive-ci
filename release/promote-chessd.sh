#!/usr/bin/env bash
# Promote the verified Hyderabad Pre-Prod release to Mumbai pure single-slot Production.
set -euo pipefail
CI_ROOT="${CI_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
[[ "$#" -eq 0 ]] || { echo 'Usage: promote-chessd.sh' >&2; exit 64; }

OCI_HOST="${DEPLOY_HOST:-${OCI_HOST:-161.118.175.12}}"
OCI_USER="${DEPLOY_USER:-${OCI_USER:-ubuntu}}"
SSH_KEY="${DEPLOY_SSH_KEY:-${SSH_KEY:-}}"
REMOTE_ROOT="${REMOTE_ROOT:-/opt/chessalive}"
SOURCE_ROOT="${SOURCE_DIR:-/opt/chessalive/repo}"
SERVICE="${SERVICE:-chessd}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:8080/health}"
HEALTH_RETRIES="${HEALTH_RETRIES:-30}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-1}"
[[ "${OCI_USER}" =~ ^[a-zA-Z0-9_.-]+$ && "${OCI_HOST}" =~ ^[a-zA-Z0-9_.:-]+$ ]] || exit 64
[[ -n "${CHESSALIVE_APPROVAL_PROOF:-}" ]] || { echo 'Promotion blocked: missing 2-of-3 admin approval or Lakshmi override proof (CHESSALIVE_APPROVAL_PROOF)' >&2; exit 64; }

CONTROL_PATH="${BUILD_SSH_CONTROL_PATH:-${TMPDIR:-/tmp}/chessalive-ci-ssh-%C}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new -o ControlMaster=auto -o "ControlPath=${CONTROL_PATH}" -o ControlPersist=300)
[[ -z "${SSH_KEY}" ]] || SSH_OPTS+=(-i "${SSH_KEY}")

source "${CI_ROOT}/release/progress.sh"
PROMOTE_PROGRESS_LOG="$(mktemp "${TMPDIR:-/tmp}/chessalive-promote-progress.XXXXXX")"
promote_exit() {
  local status="$?"
  progress_adopt_log "${PROMOTE_PROGRESS_LOG}"
  rm -f "${PROMOTE_PROGRESS_LOG}"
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
echo "Verified approval proof for Pre-Prod release: ${REL_ID}"
REL_DIR="${REMOTE_ROOT}/releases/${REL_ID}"

# 2. Stream verified Pre-Prod release + single_slot_controller.py + chessd.service to Mumbai
STAGE="$(ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" 'mktemp -d /tmp/chessd-deploy-XXXXXXXX')"
[[ "${STAGE}" =~ ^/tmp/chessd-deploy-[a-zA-Z0-9._-]+$ ]] || { echo "Invalid Mumbai stage dir: ${STAGE}" >&2; exit 1; }

echo "Streaming verified release ${REL_ID} to Mumbai (${OCI_HOST}:${STAGE})..."
tar -C "${REL_DIR}" -czf - . \
  | ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "tar -C '${STAGE}' -xzf -"

# Stamp releaseId inside release.json on Mumbai stage and ship unit + controller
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

if [[ -f "${SOURCE_ROOT}/infra/oci/chessd.service" ]]; then
  scp "${SSH_OPTS[@]}" -q "${SOURCE_ROOT}/infra/oci/chessd.service" "${OCI_USER}@${OCI_HOST}:${STAGE}/chessd.service"
fi

ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" \
  "sudo -n install -d -m 0755 /opt/chessalive-release-tools && sudo -n install -m 0755 /dev/stdin /opt/chessalive-release-tools/single_slot_controller.py" \
  < "${CI_ROOT}/release/single_slot_controller.py"

progress_mark promote_verify done

# 3. Execute atomic single-slot deploy + health verification (+ auto-rollback on error) on Mumbai
printf -v remote_cmd 'sudo -n env REMOTE_ROOT=%q SERVICE=%q HEALTH_URL=%q HEALTH_RETRIES=%q HEALTH_INTERVAL=%q CHESSALIVE_PROGRESS=%q python3 /opt/chessalive-release-tools/single_slot_controller.py deploy --stage %q' \
  "${REMOTE_ROOT}" "${SERVICE}" "${HEALTH_URL}" "${HEALTH_RETRIES}" "${HEALTH_INTERVAL}" "${CHESSALIVE_PROGRESS:-}" "${STAGE}"
ssh "${SSH_OPTS[@]}" "${OCI_USER}@${OCI_HOST}" "${remote_cmd}" | tee "${PROMOTE_PROGRESS_LOG}"
