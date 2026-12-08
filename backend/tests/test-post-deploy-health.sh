#!/bin/bash
# The post-deploy probe must hit the public API and reject an unhealthy body.
# It must not curl the Node listen port, which is closed to GitHub runners.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/zenpass-tester/scripts/post-deploy-health.sh"
WF="$ROOT/.github/workflows/ci.yml"
FIXTURE="$(mktemp)"
PIDS=()

pass=0
fail=0
ok() {
  if [ "$1" = "1" ]; then
    pass=$((pass + 1))
    echo "  ✅ $2"
  else
    fail=$((fail + 1))
    echo "  ❌ $2"
  fi
}

cleanup() {
  local pid
  for pid in "${PIDS[@]+"${PIDS[@]}"}"; do
    kill "$pid" 2>/dev/null || true
  done
  rm -f "$FIXTURE"
}
trap cleanup EXIT

cat > "$FIXTURE" <<'PY'
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

mode = sys.argv[1]
state = {"n": 0}

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        state["n"] += 1
        if mode == "bad" or (mode == "flaky" and state["n"] == 1):
            self._send(502, b"bad gateway")
            return
        if mode == "html":
            self._send(200, b"<!doctype html><title>ZenPass</title>")
            return
        if mode == "degraded":
            body = {
                "success": True,
                "data": {"status": "degraded", "database": {"connected": False}},
            }
        elif mode == "unsuccessful":
            body = {
                "success": False,
                "data": {"status": "ok", "database": {"connected": True}},
            }
        elif mode in ("ok", "flaky"):
            body = {
                "success": True,
                "data": {"status": "ok", "database": {"connected": True}},
            }
        else:
            self._send(500, b"unknown mode")
            return
        self._send(200, json.dumps(body).encode(), "application/json")

    def _send(self, code, raw, content_type="text/plain"):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, fmt, *args):
        return

server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(server.server_address[1], flush=True)
server.serve_forever()
PY

start_server() {
  local mode="$1"
  local out pid port
  out="$(mktemp)"
  PYTHONUNBUFFERED=1 python3 "$FIXTURE" "$mode" >"$out" &
  pid=$!
  PIDS+=("$pid")
  port=""
  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    if [ -s "$out" ]; then
      port="$(tr -cd '0-9' <"$out")"
      break
    fi
    sleep 0.05
  done
  rm -f "$out"
  if [ -z "$port" ]; then
    echo "fixture server ($mode) did not start" >&2
    exit 1
  fi
  echo "$port"
}

run_check() {
  local url="$1"
  local attempts="${2:-1}"
  set +e
  HEALTH_URL="$url" \
    HEALTH_ATTEMPTS="$attempts" \
    HEALTH_INITIAL_SLEEP=0 \
    HEALTH_RETRY_SLEEP=0 \
    HEALTH_CONNECT_TIMEOUT=2 \
    HEALTH_MAX_TIME=3 \
    bash "$SCRIPT" >"$RUN_OUT" 2>"$RUN_ERR"
  RUN_CODE=$?
  set -e
}

RUN_OUT="$(mktemp)"
RUN_ERR="$(mktemp)"
trap 'cleanup; rm -f "$RUN_OUT" "$RUN_ERR"' EXIT

echo "🧪 post-deploy health verification"

bash -n "$SCRIPT"
ok 1 "post-deploy-health.sh syntax OK"

python3 - "$WF" "$SCRIPT" <<'PY'
import sys
from pathlib import Path

workflow = Path(sys.argv[1]).read_text()
script = Path(sys.argv[2]).read_text()
start = workflow.find("name: Post-deploy health verification")
if start < 0:
    sys.exit("missing post-deploy step")
step = workflow[start:]
problems = []
if "zenpass-tester/scripts/post-deploy-health.sh" not in step:
    problems.append("workflow step does not run post-deploy-health.sh")
if "47.242.246.2" in step or ":3001" in step:
    problems.append("workflow step still targets the closed Node port")
if 'HEALTH_URL:-https://zenpass.hk/api/health' not in script:
    problems.append("default URL is not https://zenpass.hk/api/health")
for line in script.splitlines():
    stripped = line.strip()
    if stripped.startswith("#"):
        continue
    if "curl" in stripped and ("3001" in stripped or "47.242.246.2" in stripped):
        problems.append("script curls the closed Node port: " + stripped)
    if "|| echo" in stripped and "000" in stripped:
        problems.append("script appends a fallback status onto curl output")
if problems:
    sys.exit("\n".join(problems))
PY
ok 1 "workflow checks the public API and does not probe port 3001"

expect_pass() {
  local label="$1"
  if [ "$RUN_CODE" -eq 0 ] && grep -q "status ok, database connected" "$RUN_OUT"; then
    ok 1 "$label"
  else
    ok 0 "$label"
    echo "    exit=$RUN_CODE" >&2
    sed 's/^/    /' "$RUN_OUT" "$RUN_ERR" >&2
  fi
}

expect_fail() {
  local label="$1"
  if [ "$RUN_CODE" -ne 0 ]; then
    ok 1 "$label"
  else
    ok 0 "$label"
    sed 's/^/    /' "$RUN_OUT" >&2
  fi
}

port="$(start_server ok)"
run_check "http://127.0.0.1:${port}/api/health"
expect_pass "HTTP 200 with status ok and database connected passes"

port="$(start_server degraded)"
run_check "http://127.0.0.1:${port}/api/health"
expect_fail "HTTP 200 with status degraded fails"

port="$(start_server unsuccessful)"
run_check "http://127.0.0.1:${port}/api/health"
expect_fail "success false fails"

port="$(start_server html)"
run_check "http://127.0.0.1:${port}/api/health"
expect_fail "HTTP 200 HTML page fails"

port="$(start_server bad)"
run_check "http://127.0.0.1:${port}/api/health"
expect_fail "HTTP 502 fails"

port="$(start_server flaky)"
run_check "http://127.0.0.1:${port}/api/health" 2
if [ "$RUN_CODE" -eq 0 ] && grep -q "Retry 1/2 — health check returned HTTP 502" "$RUN_OUT"; then
  ok 1 "a failed attempt is retried, then a healthy response passes"
else
  ok 0 "a failed attempt is retried, then a healthy response passes"
  echo "    exit=$RUN_CODE" >&2
  sed 's/^/    /' "$RUN_OUT" "$RUN_ERR" >&2
fi

run_check "http://127.0.0.1:1/api/health"
if [ "$RUN_CODE" -ne 0 ] \
  && grep -q "HTTP 000" "$RUN_OUT" \
  && ! grep -q "000000" "$RUN_OUT"; then
  ok 1 "closed port reports HTTP 000 and does not concatenate 000000"
else
  ok 0 "closed port reports HTTP 000 and does not concatenate 000000"
  echo "    exit=$RUN_CODE" >&2
  sed 's/^/    /' "$RUN_OUT" "$RUN_ERR" >&2
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "✅ post-deploy health 測試：${pass} 通過"
  exit 0
fi
echo "❌ post-deploy health 測試：${pass} 通過，${fail} 失敗"
exit 1
