#!/bin/bash
# One-time December internal class import.
# Started only by the manual GitHub Actions workflow. Not used by deploy or app startup.
set -euo pipefail

ROOT="${ZENPASS_ROOT:-/var/www/zenpass}"
COACH_ID="${COACH_ID:-803c0fdf-a45d-41a5-a341-9c6248f1da48}"
CONFIRM="${CONFIRM_PRODUCTION_WRITE:-}"
SCRIPT="$ROOT/backend/scripts/import-dec-2026-mindbody-term.js"

if [ ! -f "$SCRIPT" ]; then
  echo "找不到匯入腳本：$SCRIPT。未寫入。"
  exit 2
fi

resolve_db() {
  local found=""
  local candidate=""
  local pid=""
  local env_path=""

  if command -v pm2 >/dev/null 2>&1; then
    pid="$(pm2 pid zenpass-api 2>/dev/null || true)"
  fi
  if [ -n "${pid:-}" ] && [ -r "/proc/$pid/environ" ]; then
    env_path="$(tr '\0' '\n' < "/proc/$pid/environ" | awk -F= '/^DB_PATH=/{print substr($0,9); exit}')"
  fi
  if [ -z "${env_path:-}" ] && [ -f "$ROOT/backend/.env" ]; then
    env_path="$(awk -F= '/^DB_PATH=/{print substr($0,9); exit}' "$ROOT/backend/.env" | tr -d '"' | tr -d "'")"
  fi
  if [ -n "${env_path:-}" ]; then
    if [[ "$env_path" != /* ]]; then
      env_path="$ROOT/backend/${env_path#./}"
    fi
    if [ -f "$env_path" ]; then
      found="$env_path"
    fi
  fi

  for candidate in \
    "$ROOT/backend/data/zenpass.db" \
    "$ROOT/data/zenpass.db"
  do
    if [ -f "$candidate" ]; then
      if [ -z "$found" ]; then
        found="$candidate"
      elif [ "$found" != "$candidate" ]; then
        echo "找到多過一個生產資料庫候選，停止。未寫入。" >&2
        echo "running_or_env=$found" >&2
        echo "also=$candidate" >&2
        exit 2
      fi
    fi
  done

  if [ -z "$found" ]; then
    echo "搵唔到生產資料庫。未寫入。" >&2
    exit 2
  fi
  printf '%s\n' "$found"
}

DB="$(resolve_db)"
echo "使用資料庫：$DB"

cd "$ROOT/backend"
echo "=== dry-run ==="
DRY="$(NODE_ENV=production node scripts/import-dec-2026-mindbody-term.js --db "$DB" --coach-id "$COACH_ID")"
echo "$DRY"

node -e '
  const plan = JSON.parse(process.argv[1]);
  if (!plan.ok) {
    console.error("dry-run 失敗：" + (plan.error || "unknown"));
    process.exit(2);
  }
  if (Number(plan.coach_count) !== 1) {
    console.error("蔡振輝教練帳號不是剛好一個，停止寫入。");
    process.exit(2);
  }
  if (!plan.coach || plan.coach.id !== process.argv[2]) {
    console.error("dry-run 教練 id 與指定 coach-id 不符，停止寫入。");
    process.exit(2);
  }
  console.log("dry-run coach_count=1 class_exists=" + !!plan.class_exists);
' "$DRY" "$COACH_ID"

if [ "$CONFIRM" != "WRITE-DEC-2026-MINDBODY" ]; then
  echo "未提供確認字串，只完成 dry-run，未寫入。"
  exit 2
fi

echo "=== write once ==="
NODE_ENV=production node scripts/import-dec-2026-mindbody-term.js \
  --db "$DB" \
  --coach-id "$COACH_ID" \
  --apply \
  --confirm-production-write WRITE-DEC-2026-MINDBODY

echo "=== verify ==="
NODE_ENV=production node -e '
  const Database = require("better-sqlite3");
  const importer = require("./scripts/import-dec-2026-mindbody-term");
  const db = new Database(process.argv[1], { readonly: true });
  const coaches = db.prepare("SELECT id FROM users WHERE name=? AND COALESCE(is_coach,0)=1").all("蔡振輝");
  if (coaches.length !== 1) {
    console.error("核對失敗：蔡振輝教練帳號不是剛好一個");
    process.exit(1);
  }
  const cls = db.prepare("SELECT id, booking_open FROM classes WHERE coach_id=? AND title=? AND COALESCE(status,\"active\") <> \"deleted\"").get(coaches[0].id, importer.CLASS_TITLE);
  if (!cls) {
    console.error("核對失敗：找不到十二月班");
    process.exit(1);
  }
  const verified = importer.verifyWrite(db, cls.id);
  console.log(JSON.stringify(verified, null, 2));
  db.close();
  if (!verified.ok) process.exit(1);
' "$DB"

echo "十二月內部班已核對。備份同匯入資料都保留。"
