#!/usr/bin/env bash
# 起一個「完全隔離」的 ZenPass server 給 E2E 用：
#   - DB：/tmp/zp-e2e/e2e.db（schema 快照 + fixture，唔會碰 backend/data/zenpass.db）
#   - Port：3199（預設；可用 E2E_PORT 覆寫）
#   - 關掉 SMTP（唔會寄真 email）
#
# 用法：
#   bash scripts/e2e-server.sh            # 重用現有 DB
#   bash scripts/e2e-server.sh --reset    # 重建 DB（乾淨 fixture）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export DB_PATH="${E2E_DB_PATH:-/tmp/zp-e2e/e2e.db}"
export PORT="${E2E_PORT:-3199}"
export HOST="127.0.0.1"
export NODE_ENV="test"   # 放寬限流（auth 1000/min），畀 E2E 重複登入
export SMTP_HOST="" SMTP_USER="" SMTP_PASS="" REDIS_URL=""
export B2B_OTP_DEBUG=1   # 企業 OTP dev_code 回傳（只限隔離測試 server）

if [ ! -f "$DB_PATH" ] || [ "${1:-}" = "--reset" ]; then
  echo "[e2e] 建立隔離 DB：$DB_PATH"
  node "$ROOT/backend/scripts/e2e-db-reset.js" > /dev/null
fi

mkdir -p "$(dirname "$DB_PATH")"
cd "$ROOT/backend"
# 同時寫 log（CI 失敗時上傳）
node src/index.js 2>&1 | tee "$(dirname "$DB_PATH")/server.log"
