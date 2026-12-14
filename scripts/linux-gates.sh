#!/usr/bin/env bash
# Server phase 8a: the phase 4 isolation gates (G1-G4) and a Chrome render, on Linux, inside the server image.
#
#   scripts/linux-gates.sh                          # the pinned security options (below)
#   scripts/linux-gates.sh none                     # no security option at all (the Docker defaults)
#   scripts/linux-gates.sh --security-opt apparmor=unconfined
#   MS_GATES_SECURITY_OPTS="--security-opt …" scripts/linux-gates.sh
#
# Builds the Dockerfile's `gates` target (the server image plus the repository's dev dependencies and tests) and runs, in
# one container started with the given security options:
#   1. the bubblewrap probe (the same no-op the core's sandbox detection runs) and a sandboxed Chrome page load;
#   2. the core's real-Chrome test (composition-server.chrome.test.ts, MS_REQUIRE_CHROME=1: no Chrome is a failure);
#   3. MS_LIVE=1 platform-agent-e2e.test.ts (the live gates G1-G4) and platform-agent-isolation.test.ts.
# Exit 0 only when every step passed. Chrome's own sandbox stays on (never --no-sandbox).
#
# The test token: the line CLAUDE_TEST_OAUTH_TOKEN=… of MS_GATES_ENV_FILE (default: the .env of the repository's main
# checkout). Only that line is copied, into a temporary file of mode 600 that is deleted on exit, and it reaches the
# container on its standard input, where it is written to /repo/.env (mode 600) for the live test. It is never an
# argument, an environment variable (-e) or a mount, so neither `ps` nor `docker inspect` shows it; nothing prints it.
# This token is for the gates only: the server's Claude accounts are added in the Admin UI.
#   MS_GATES_NO_LIVE=1     skip the live test (no token needed)
#   MS_GATES_SKIP_BUILD=1  reuse the image already built
#   MS_GATES_IMAGE=…       the image to build and run (default motion-studio:gates)
set -euo pipefail

# The least option set with which bubblewrap and Chrome's sandbox both work (each option measured as needed; the AppArmor
# profile must be loaded on the host first): docs/superpowers/notes/2026-12-11-claude-server-probe.md, "Linux gates".
PINNED_OPTS=(--security-opt seccomp=deploy/docker/seccomp-bwrap.json --security-opt apparmor=motion-studio-bwrap --security-opt systempaths=unconfined --security-opt no-new-privileges:true)

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
IMAGE="${MS_GATES_IMAGE:-motion-studio:gates}"

if [[ $# -gt 0 ]]; then
  if [[ "$1" == none ]]; then OPTS=(); else OPTS=("$@"); fi
elif [[ -n "${MS_GATES_SECURITY_OPTS+x}" ]]; then
  # shellcheck disable=SC2206 # word splitting is the point: "--security-opt a --security-opt b"
  OPTS=(${MS_GATES_SECURITY_OPTS})
else
  OPTS=("${PINNED_OPTS[@]}")
fi
# Docker reads a seccomp profile path on the client side: a relative one is taken from the repository root.
for i in "${!OPTS[@]}"; do
  case "${OPTS[$i]}" in seccomp=*.json) [[ "${OPTS[$i]#seccomp=}" = /* ]] || OPTS[$i]="seccomp=$ROOT/${OPTS[$i]#seccomp=}" ;; esac
done
for o in "${OPTS[@]+"${OPTS[@]}"}"; do
  case "$o" in --privileged|--cap-add*|*SYS_ADMIN*) echo "linux-gates: refused option $o (never --privileged nor --cap-add)" >&2; exit 2 ;; esac
done
echo "linux-gates: security options: ${OPTS[*]:-(none)}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/ms-linux-gates.XXXXXX")"
cleanup() { rm -rf "$TMP"; }
trap cleanup EXIT
chmod 700 "$TMP"
TOKEN_FILE="$TMP/token.env"
( umask 077; : > "$TOKEN_FILE" )
LIVE=1
if [[ "${MS_GATES_NO_LIVE:-}" == 1 ]]; then
  LIVE=0
else
  ENV_FILE="${MS_GATES_ENV_FILE:-$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")/.env}"
  if [[ ! -f "$ENV_FILE" ]] || ! grep -q '^CLAUDE_TEST_OAUTH_TOKEN=.' "$ENV_FILE"; then
    echo "linux-gates: no CLAUDE_TEST_OAUTH_TOKEN in $ENV_FILE (set MS_GATES_ENV_FILE, or MS_GATES_NO_LIVE=1 to skip the live gates)" >&2
    exit 2
  fi
  grep -m1 '^CLAUDE_TEST_OAUTH_TOKEN=' "$ENV_FILE" > "$TOKEN_FILE"
fi

if [[ "${MS_GATES_SKIP_BUILD:-}" != 1 ]]; then
  echo "linux-gates: building $IMAGE"
  docker build --target gates -t "$IMAGE" . > "$TMP/build.log" 2>&1 || { tail -40 "$TMP/build.log" >&2; exit 1; }
fi

# Inside the container (as the image's user, node). Every step runs; the exit code says whether all passed.
read -r -d '' IN_CONTAINER <<'SH' || true
set -u
umask 077
fail=0
step() { echo; echo "==== $1"; }
if [ "$MS_GATES_LIVE" = 1 ]; then cat > /repo/.env; fi
echo "kernel $(uname -r), uid $(id -u), $(bwrap --version), $(claude --version 2>/dev/null)"
for f in /proc/sys/kernel/apparmor_restrict_unprivileged_userns /proc/sys/kernel/unprivileged_userns_clone /proc/sys/user/max_user_namespaces; do
  [ -r "$f" ] && echo "$f = $(cat "$f")"
done
echo "apparmor: $(cat /proc/self/attr/current 2>/dev/null || echo n/a); seccomp: $(grep -E '^Seccomp:' /proc/self/status | tr -s '\t ' ' ')"

step "bubblewrap probe (the core's sandbox detection)"
if bwrap --new-session --die-with-parent --unshare-net --unshare-pid --ro-bind / / --dev /dev --proc /proc -- true; then
  echo "bubblewrap: namespaces OK"
else
  echo "bubblewrap: FAILED"; fail=1
fi

step "Chrome page load, Chrome's own sandbox on"
if bash scripts/ci-chrome-probe.sh "$CHROME_PATH" 60; then echo "chrome probe: OK"; else echo "chrome probe: FAILED"; fail=1; fi

step "Chrome render tests (composition-server.chrome.test.ts)"
MS_REQUIRE_CHROME=1 pnpm vitest run packages/core/test/composition-server.chrome.test.ts || fail=1

step "isolation gates (platform-agent-e2e live: $MS_GATES_LIVE, platform-agent-isolation)"
if [ "$MS_GATES_LIVE" = 1 ]; then
  SECRET_KEY="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')" MS_LIVE=1 \
    pnpm vitest run packages/core/test/platform-agent-e2e.test.ts packages/core/test/platform-agent-isolation.test.ts || fail=1
else
  pnpm vitest run packages/core/test/platform-agent-isolation.test.ts || fail=1
fi
rm -f /repo/.env
echo
if [ "$fail" = 0 ]; then echo "linux-gates: ALL PASSED"; else echo "linux-gates: SOME STEP FAILED"; fi
exit "$fail"
SH

# --init: tini reaps the programs the tests start (claude, chrome), as compose's `init: true` does for the server.
docker run --rm -i --init "${OPTS[@]+"${OPTS[@]}"}" -e MS_GATES_LIVE="$LIVE" "$IMAGE" bash -c "$IN_CONTAINER" < "$TOKEN_FILE"
