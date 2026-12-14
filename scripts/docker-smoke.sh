#!/usr/bin/env bash
# Smoke test of the Motion Studio server image (`pnpm docker:smoke`): build, start, admin invite, accept + create a project,
# restart on the same volume, restore on an empty volume from the bucket, volume owner, wrong environment (no SECRET_KEY,
# refused S3 credentials, no ADMIN_EMAIL while there is no admin).
# Uses the local S3 test server (scripts/minio-test.sh) and TEST-ONLY S3 credentials; nothing it generates is printed.
# The agent sandbox is not exercised here (no custom security options): the server starts and reports no sandbox.
set -uo pipefail
cd "$(dirname "$0")/.."

IMAGE=ms-smoke-image
NET=ms-smoke-net
S3_HOST=ms-minio-test            # the S3 test server's container name (scripts/minio-test.sh), reached over $NET
PORT="${SMOKE_PORT:-4400}"
URL="http://127.0.0.1:$PORT"
ORIGIN=https://smoke.example.test   # the production entry refuses http: origins; requests send it as their Origin
EMAIL=smoke@example.com
RUN="$$"
C1=ms-smoke-1-$RUN C2=ms-smoke-2-$RUN C3=ms-smoke-3-$RUN C4=ms-smoke-4-$RUN C5=ms-smoke-5-$RUN
V1=ms-smoke-vol1-$RUN V2=ms-smoke-vol2-$RUN V3=ms-smoke-vol3-$RUN V4=ms-smoke-vol4-$RUN V5=ms-smoke-vol5-$RUN
TMP="$(mktemp -d)"; chmod 700 "$TMP"
SECRET_KEY="$(openssl rand -hex 32)"
PASSWORD="$(openssl rand -hex 16)"
COOKIE=""
FAILED=0

cleanup() {
  docker rm -f "$C1" "$C2" "$C3" "$C4" "$C5" >/dev/null 2>&1
  docker volume rm -f "$V1" "$V2" "$V3" "$V4" "$V5" >/dev/null 2>&1
  scripts/minio-test.sh down >/dev/null 2>&1
  docker network rm "$NET" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1${2:+: $2}"; FAILED=1; exit 1; }

# The environment goes to the container through a 0600 file, never the command line.
write_env() { # file, SECRET_KEY, S3 secret, [extra lines]
  : > "$1"; chmod 600 "$1"
  {
    echo "SECRET_KEY=$2"
    echo "PLATFORM_ORIGIN=$ORIGIN"
    echo "PREVIEW_ORIGIN=https://preview.smoke.example.test"
    echo "ADMIN_EMAIL=$EMAIL"
    echo "S3_ENDPOINT=http://$S3_HOST:9000"
    echo "S3_BUCKET=ms-test"
    echo "S3_ACCESS_KEY=ms-test-access"
    echo "S3_SECRET_KEY=$3"
    echo "S3_REGION=us-east-1"
  } >> "$1"
}
write_env "$TMP/env" "$SECRET_KEY" "ms-test-secret-key"

run_server() { # name, volume, envfile, [publish]
  local publish=()
  [ "${4:-}" = publish ] && publish=(-p "127.0.0.1:$PORT:4400")
  docker run -d --name "$1" --network "$NET" -v "$2:/data" --env-file "$3" ${publish[@]+"${publish[@]}"} "$IMAGE" >/dev/null
}
wait_healthy() { # container
  for _ in $(seq 1 120); do
    case "$(docker inspect --format '{{.State.Health.Status}}' "$1" 2>/dev/null)" in
      healthy) return 0 ;;
      unhealthy) return 1 ;;
    esac
    [ "$(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null)" = true ] || return 1
    sleep 2
  done
  return 1
}
# The password, the invite token and the session cookie reach curl through 0600 files in $TMP, never its command line (ps).
secret_file() { : > "$1"; chmod 600 "$1"; printf '%s' "$2" > "$1"; }
secret_file "$TMP/login.json" "{\"email\":\"$EMAIL\",\"password\":\"$PASSWORD\"}"
set_cookie() { COOKIE="$1"; secret_file "$TMP/cookie.h" "Cookie: $COOKIE"; }
session_from() { printf '%s' "$1" | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \(ms_session=[^;]*\).*/\1/p' | head -1; }

jq_() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=(process.argv[1]).split(".").reduce((a,k)=>a?.[k],j);process.stdout.write(typeof v==="object"?JSON.stringify(v):String(v??""))})' "$1"; }
api() { # method path [json body]: prints the body, fails on HTTP >= 400
  local out
  out="$(curl -sS -w '\n%{http_code}' -X "$1" "$URL$2" -H "Origin: $ORIGIN" -H 'Content-Type: application/json' \
    ${COOKIE:+-H @"$TMP/cookie.h"} ${3:+--data "$3"})" || return 1
  local code="${out##*$'\n'}"; out="${out%$'\n'*}"
  [ "$code" -lt 400 ] || { echo "HTTP $code on $1 $2: ${out:0:200}" >&2; return 1; }
  printf '%s' "$out"
}
login() { # the session cookie from Set-Cookie (a Secure cookie is not resent by tools over http: pass it by hand)
  local headers
  headers="$(curl -sS -D - -o /dev/null -X POST "$URL/api/auth/login" -H "Origin: $ORIGIN" -H 'Content-Type: application/json' \
    --data-binary @"$TMP/login.json")" || return 1
  local c; c="$(session_from "$headers")"
  [ -n "$c" ] && set_cookie "$c"
}
wait_synced() { # until the storage status shows units uploaded with nothing pending or failing
  local s
  for _ in $(seq 1 60); do
    s="$(api GET /api/admin/storage)" || return 1
    [ "$(echo "$s" | jq_ units)" -ge 1 ] && [ "$(echo "$s" | jq_ pending)" = 0 ] && [ "$(echo "$s" | jq_ failing)" = 0 ] && return 0
    sleep 1
  done
  return 1
}

echo "== build"
docker build --target runtime -t "$IMAGE" . >"$TMP/build.log" 2>&1 || { tail -20 "$TMP/build.log"; fail "build" "docker build failed"; }
scripts/minio-test.sh up >/dev/null || fail "S3 test server"
docker network create "$NET" >/dev/null || fail "network"
docker network connect "$NET" "$S3_HOST" || fail "network" "S3 server not connectable"

# 1. Start
docker volume create "$V1" >/dev/null
run_server "$C1" "$V1" "$TMP/env" publish
wait_healthy "$C1" || { docker logs "$C1" 2>&1 | tail -15; fail "start" "container not healthy"; }
VERSION="$(curl -sS "$URL/api/server-info" | jq_ version)"
[ -n "$VERSION" ] || fail "start" "/api/server-info has no version"
pass "start: healthy, version $VERSION"

# 2. Admin invite
LINK="$(docker logs "$C1" 2>&1 | sed -n 's/.*First admin invite: \(.*\)$/\1/p' | head -1)"
case "$LINK" in "$ORIGIN"/invite/?*) ;; *) fail "admin invite" "no invite line for $EMAIL in the logs" ;; esac
TOKEN="${LINK##*/invite/}"
pass "admin invite: link logged"

# 3. Accept, create a workspace and a project, wait for the bucket
secret_file "$TMP/accept.json" "{\"name\":\"Smoke Admin\",\"password\":\"$PASSWORD\"}"
secret_file "$TMP/accept.curl" "url = \"$URL/api/auth/invite/$TOKEN\""
headers="$(curl -sS -D - -o /dev/null -K "$TMP/accept.curl" -X POST -H "Origin: $ORIGIN" -H 'Content-Type: application/json' \
  --data-binary @"$TMP/accept.json")" || fail "accept"
c="$(session_from "$headers")"
[ -n "$c" ] || fail "accept" "the invite gave no session"
set_cookie "$c"
WS="$(api POST /api/admin/workspaces '{"name":"Smoke"}' | jq_ id)" || fail "create" "workspace"
[ -n "$WS" ] || fail "create" "no workspace id"
SLUG="$(api POST "/api/w/$WS/projects" '{"name":"Smoke Project"}' | jq_ slug)" || fail "create" "project"
[ -n "$SLUG" ] || fail "create" "no project slug"
wait_synced || fail "storage" "the project unit did not reach the bucket"
api POST /api/admin/storage/backup "{}" >/dev/null || fail "storage" "database backup"
pass "accept and create: project $SLUG uploaded"

has_project() { api GET "/api/w/$WS/projects" | grep -q "\"$SLUG\""; }

# 4. Restart on the same volume (Review Focus 2)
docker stop -t 70 "$C1" >/dev/null && docker rm "$C1" >/dev/null || fail "restart" "stop"
run_server "$C1" "$V1" "$TMP/env" publish
wait_healthy "$C1" || { docker logs "$C1" 2>&1 | tail -15; fail "restart" "not healthy after restart"; }
# The logs go to a file first: `docker logs | grep -q` under pipefail fails when grep exits before docker logs is done.
docker logs "$C1" >"$TMP/restart.log" 2>&1 || fail "restart" "docker logs"
grep -q "restored from the bucket" "$TMP/restart.log" && fail "restart" "the database was restored from the bucket on a volume that has it"
login || fail "restart" "the admin cannot sign in after the restart"
has_project || fail "restart" "the project is gone"
pass "restart: user and project survive on the same volume"

# 5. Restore on an empty volume from the bucket (Review Focus 2)
docker stop -t 70 "$C1" >/dev/null && docker rm "$C1" >/dev/null || fail "restore" "stop"
docker volume create "$V2" >/dev/null
run_server "$C2" "$V2" "$TMP/env" publish
wait_healthy "$C2" || { docker logs "$C2" 2>&1 | tail -15; fail "restore" "not healthy on the empty volume"; }
docker logs "$C2" >"$TMP/restore.log" 2>&1 || fail "restore" "docker logs"
grep -q "restored from the bucket" "$TMP/restore.log" || fail "restore" "no restore line in the logs"
COOKIE=""; rm -f "$TMP/cookie.h"; login || fail "restore" "the admin cannot sign in on the restored server"
has_project || fail "restore" "the project is missing after the restore"
pass "restore: empty volume + same SECRET_KEY and bucket brings back user and project"

# 6. Volume owner (Review Focus 5): no manual chown
owner="$(docker run --rm -v "$V2:/data" --entrypoint sh "$IMAGE" -c 'stat -c %U /data; id -un')"
[ "$(echo "$owner" | sed -n 1p)" = node ] || fail "volume owner" "/data is owned by $(echo "$owner" | sed -n 1p)"
[ "$(echo "$owner" | sed -n 2p)" = node ] || fail "volume owner" "the container runs as $(echo "$owner" | sed -n 2p)"
pass "volume owner: /data is owned by node, the container runs as node"
docker rm -f "$C2" >/dev/null

# 7. Wrong environment (Review Focus 1): one clear line, non-zero exit, no half-started server
expect_refused() { # step name, container, volume, envfile, text the log line holds
  docker volume create "$3" >/dev/null
  run_server "$2" "$3" "$4"
  local code
  for _ in $(seq 1 60); do
    [ "$(docker inspect --format '{{.State.Running}}' "$2")" = false ] && break
    sleep 2
  done
  [ "$(docker inspect --format '{{.State.Running}}' "$2")" = false ] || fail "$1" "the container did not stop"
  code="$(docker inspect --format '{{.State.ExitCode}}' "$2")"
  [ "$code" != 0 ] || fail "$1" "exit code 0"
  local log="$TMP/$2.log" lines
  docker logs "$2" >"$log" 2>&1 || fail "$1" "docker logs"
  grep -q "$5" "$log" || fail "$1" "no '$5' in the log"
  lines="$(grep -c . "$log")"
  [ "$lines" = 1 ] || fail "$1" "the log is not one line ($lines lines)"
  for secret in "$SECRET_KEY" ms-test-secret-key bad-secret-value; do grep -qF "$secret" "$log" && fail "$1" "a secret is in the log"; done
  pass "$1: exit $code, one log line"
}
grep -v '^SECRET_KEY=' "$TMP/env" > "$TMP/env-nokey"; chmod 600 "$TMP/env-nokey"
expect_refused "wrong env: SECRET_KEY missing" "$C3" "$V3" "$TMP/env-nokey" "SECRET_KEY is required"
write_env "$TMP/env-badS3" "$SECRET_KEY" "bad-secret-value"
expect_refused "wrong env: bad S3 secret" "$C4" "$V4" "$TMP/env-badS3" "the bucket refused the credentials"
# No ADMIN_EMAIL on a server with no admin (an empty volume and no bucket to restore from): nobody could ever be admin.
grep -v -e '^ADMIN_EMAIL=' -e '^S3_' "$TMP/env" > "$TMP/env-noadmin"; chmod 600 "$TMP/env-noadmin"
expect_refused "wrong env: ADMIN_EMAIL missing with no admin" "$C5" "$V5" "$TMP/env-noadmin" "ADMIN_EMAIL is required until the server has an admin"

echo "ALL PASS"
