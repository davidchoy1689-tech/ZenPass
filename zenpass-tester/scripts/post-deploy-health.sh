#!/bin/bash
# Post-deploy check of the API the public site actually serves.
#
# nginx proxies https://zenpass.hk/api/ to 127.0.0.1:3001. That port is not
# open to the internet, and GitHub-hosted runners cannot reach it. deploy.sh
# already curls localhost:3001 on the VPS before this runs.
#
# /api/health returns HTTP 200 even when SQLite is down (status "degraded"),
# so a 200 by itself is not enough. Pass only when the JSON says the API and
# the database are healthy.
#
# Do not append a fallback code onto curl's -w output. A failed connection
# already writes 000; `$(curl … || echo 000)` becomes 000000.
set -euo pipefail

URL="${HEALTH_URL:-https://zenpass.hk/api/health}"
ATTEMPTS="${HEALTH_ATTEMPTS:-3}"
INITIAL_SLEEP="${HEALTH_INITIAL_SLEEP:-3}"
RETRY_SLEEP="${HEALTH_RETRY_SLEEP:-3}"
CONNECT_TIMEOUT="${HEALTH_CONNECT_TIMEOUT:-10}"
MAX_TIME="${HEALTH_MAX_TIME:-20}"

if ! [[ "$ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "❌ HEALTH_ATTEMPTS must be a positive integer" >&2
  exit 1
fi

health_body_ok() {
  python3 - "$1" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        payload = json.load(handle)
except (OSError, json.JSONDecodeError):
    sys.exit(1)

data = payload.get("data") if isinstance(payload, dict) else None
database = data.get("database") if isinstance(data, dict) else None
healthy = (
    isinstance(payload, dict)
    and payload.get("success") is True
    and isinstance(data, dict)
    and data.get("status") == "ok"
    and isinstance(database, dict)
    and database.get("connected") is True
)
sys.exit(0 if healthy else 1)
PY
}

if [ "$INITIAL_SLEEP" != "0" ]; then
  sleep "$INITIAL_SLEEP"
fi

for i in $(seq 1 "$ATTEMPTS"); do
  body="$(mktemp)"
  # Transport failures still print 000 via -w and exit non-zero. `|| true`
  # keeps the retry loop alive under `set -e` without adding another 000.
  status="$(curl -sS --connect-timeout "$CONNECT_TIMEOUT" --max-time "$MAX_TIME" \
    -o "$body" -w '%{http_code}' \
    -H 'Accept: application/json' \
    -H 'Cache-Control: no-cache' \
    "$URL" || true)"
  status="${status:-000}"

  if [ "$status" = "200" ] && health_body_ok "$body"; then
    rm -f "$body"
    echo "✅ Post-deploy health check passed (${URL} HTTP 200, status ok, database connected)"
    exit 0
  fi

  rm -f "$body"
  echo "Retry ${i}/${ATTEMPTS} — health check returned HTTP ${status}, waiting..."
  if [ "$i" -lt "$ATTEMPTS" ] && [ "$RETRY_SLEEP" != "0" ]; then
    sleep "$RETRY_SLEEP"
  fi
done

echo "❌ Post-deploy health check failed after ${ATTEMPTS} retries (${URL})"
exit 1
