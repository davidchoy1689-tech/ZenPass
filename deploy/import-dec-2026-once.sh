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

find_pm2_bin() {
  local candidate=""
  for candidate in \
    "$(command -v pm2 2>/dev/null || true)" \
    /usr/bin/pm2 \
    /usr/local/bin/pm2 \
    "${HOME:-}/.npm-global/bin/pm2" \
    /root/.npm-global/bin/pm2
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

find_api_pid() {
  local pid=""
  local pm2_bin=""
  local proc=""
  local cwd=""
  local cmd=""

  pm2_bin="$(find_pm2_bin || true)"
  if [ -n "${pm2_bin:-}" ]; then
    pid="$("$pm2_bin" pid zenpass-api 2>/dev/null || true)"
    pid="$(printf '%s' "$pid" | tr -d '[:space:]')"
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ -d "/proc/$pid" ]; then
      printf '%s\n' "$pid"
      return 0
    fi
  fi

  # Non-interactive SSH often has a short PATH, so pm2 may be missing even
  # when zenpass-api is running. Fall back to the live process list.
  for proc in /proc/[0-9]*; do
    pid="${proc#/proc/}"
    cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
    [ "$cwd" = "$ROOT/backend" ] || continue
    cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    case "$cmd" in
      *src/index.js*|*zenpass-api*)
        printf '%s\n' "$pid"
        return 0
        ;;
    esac
  done
  return 1
}

read_env_db_path() {
  local file="$1"
  local line=""
  [ -f "$file" ] || return 0
  line="$(awk -F= '/^DB_PATH=/{print substr($0,9); exit}' "$file" | tr -d '\r' | tr -d '"' | tr -d "'")"
  printf '%s\n' "$line"
}

resolve_against_cwd() {
  local raw="$1"
  local cwd="$2"
  if [[ "$raw" == /* ]]; then
    printf '%s\n' "$raw"
  else
    printf '%s\n' "$cwd/${raw#./}"
  fi
}

identify_running_api_db() {
  local pid=""
  local cwd=""
  local env_path=""

  pid="$(find_api_pid || true)"
  if [ -z "${pid:-}" ] || [ ! -d "/proc/$pid" ]; then
    return 1
  fi

  cwd="$(readlink "/proc/$pid/cwd" 2>/dev/null || true)"
  if [ -z "${cwd:-}" ]; then
    cwd="$ROOT/backend"
  fi

  if [ -r "/proc/$pid/environ" ]; then
    env_path="$(tr '\0' '\n' < "/proc/$pid/environ" | awk -F= '/^DB_PATH=/{print substr($0,9); exit}')"
  fi
  # dotenv loads backend/.env after start, and those keys may be absent from
  # /proc/$pid/environ. PM2 ecosystem DB_PATH still wins when it is present.
  if [ -z "${env_path:-}" ]; then
    env_path="$(read_env_db_path "$ROOT/backend/.env")"
  fi
  if [ -z "${env_path:-}" ]; then
    env_path="./data/zenpass.db"
  fi

  resolve_against_cwd "$env_path" "$cwd"
}

resolve_db() {
  local found=""
  local candidate=""
  local identified=""
  local count=0

  identified="$(identify_running_api_db || true)"
  if [ -n "${identified:-}" ]; then
    if [ -f "$identified" ]; then
      printf '%s\n' "$identified"
      return 0
    fi
    echo "運行中的 zenpass-api 資料庫不存在：$identified。未寫入。" >&2
    exit 2
  fi

  for candidate in \
    "$ROOT/backend/data/zenpass.db" \
    "$ROOT/data/zenpass.db"
  do
    if [ -f "$candidate" ]; then
      count=$((count + 1))
      found="$candidate"
    fi
  done

  if [ "$count" -gt 1 ]; then
    echo "搵唔到運行中的 zenpass-api 資料庫，而且有多過一個候選檔，停止。未寫入。" >&2
    echo "candidate=$ROOT/backend/data/zenpass.db" >&2
    echo "candidate=$ROOT/data/zenpass.db" >&2
    exit 2
  fi
  if [ "$count" -eq 0 ]; then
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
