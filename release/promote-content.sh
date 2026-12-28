#!/usr/bin/env bash
# Publish the content (pieces and catalog) of the approved Pre-Prod release.
#
#   promote-content.sh <release dir>
#
# Pre-Prod never writes to production, so this is where new pieces reach players: during Promote,
# before the site switches to the code that names them. The content comes from the commit recorded
# in the release, not from the source checkout, which a later build may have moved on.
# Nothing is written when production already carries it.
set -euo pipefail
CI_ROOT="${CI_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
[[ "$#" -eq 1 ]] || { echo 'Usage: promote-content.sh <release dir>' >&2; exit 64; }
REL_DIR="$1"
SOURCE_ROOT="${SOURCE_ROOT:?SOURCE_ROOT is required}"
PUBLIC_URL="${PUBLIC_URL:-https://chessalive.com}"
die() { printf '✖ %s\n' "$*" >&2; exit 1; }

commit="$(node -e 'const m = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(m.commitHash || "")' "${REL_DIR}/manifest.json")"
[[ "${commit}" =~ ^[a-f0-9]{40,64}$ ]] || die "the release records no source commit; content cannot be published"

work="$(mktemp -d "${TMPDIR:-/tmp}/chessalive-content.XXXXXX")"
trap 'rm -rf "${work}"' EXIT
mkdir "${work}/source"
if [[ -n "${SOURCE_SSH_KEY:-}" ]]; then
  export GIT_SSH_COMMAND="ssh -i ${SOURCE_SSH_KEY} -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new"
fi
git -C "${SOURCE_ROOT}" cat-file -e "${commit}^{commit}" 2>/dev/null \
  || git -C "${SOURCE_ROOT}" fetch --quiet --depth=1 origin "${commit}" \
  || die "cannot fetch the release commit ${commit}"
git -C "${SOURCE_ROOT}" archive --output="${work}/content.tar" "${commit}" \
  content scripts/content scripts/publish-ivory-combos/run-migrate.sh
tar -xf "${work}/content.tar" -C "${work}/source"

if env SOURCE_ROOT="${work}/source" PUBLIC_URL="${PUBLIC_URL}" CONTENT_NOOP_CHECK=yes \
     node "${CI_ROOT}/release/content-readiness.mjs"; then
  echo "content of ${commit:0:12} is already live; nothing to publish"
  exit 0
fi

echo "publishing the content of ${commit:0:12}"
# Old files are kept (report): the previous release and Rollback still name them.
env SOURCE_ROOT="${work}/source" PUBLIC_URL="${PUBLIC_URL}" \
  OCI_HOST="${OCI_HOST:?}" OCI_USER="${OCI_USER:?}" SSH_KEY="${SSH_KEY:-}" LOCAL_DEPLOY=no \
  MIGRATE_BIN="${REL_DIR}/chessd-migrate" CONTENT_PRUNE=report \
  bash "${CI_ROOT}/content/publish-content.sh"
env SOURCE_ROOT="${work}/source" PUBLIC_URL="${PUBLIC_URL}" node "${CI_ROOT}/release/content-readiness.mjs"
