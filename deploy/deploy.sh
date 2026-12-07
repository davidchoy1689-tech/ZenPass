#!/bin/bash
# ZenPass 禪流 — Auto Deploy Script
# Called by GitHub Actions after git pull
set -e

# Copy deploy/nginx.conf onto the live file, test, then reload.
# Live path is /etc/nginx/conf.d/zenpass.conf, not a sites-available symlink.
# nginx -t failure restores the backup and returns 1. It does not reload.
install_nginx_config() {
  local src="${NGINX_SRC_PATH:-/var/www/zenpass/deploy/nginx.conf}"
  local live="${NGINX_LIVE_PATH:-/etc/nginx/conf.d/zenpass.conf}"
  local live_dir backup=""

  echo "🔧 Installing nginx config..."
  echo "    source: $src"
  echo "    live:   $live"

  if [ ! -f "$src" ]; then
    echo "❌ 找不到 repo nginx 設定：$src"
    return 1
  fi

  live_dir="$(dirname "$live")"
  if [ ! -d "$live_dir" ]; then
    echo "❌ nginx 設定目錄不存在：$live_dir"
    return 1
  fi

  if [ -f "$live" ]; then
    backup="${live}.bak.$(date +%Y%m%d%H%M%S).$$"
    cp -a "$live" "$backup"
    echo "📦 已備份現有 nginx 設定到 $backup"
  fi

  if ! cp "$src" "$live"; then
    echo "❌ 無法寫入 $live"
    if [ -n "$backup" ]; then
      cp -a "$backup" "$live" || echo "❌ 還原備份亦失敗：$backup"
    fi
    return 1
  fi

  if nginx -t; then
    if systemctl reload nginx; then
      echo "✅ nginx 設定已安裝並重新載入"
      return 0
    fi
    echo "❌ nginx -t 已通過，但 systemctl reload nginx 失敗。新設定留在 $live（未還原）。"
    return 1
  fi

  echo "❌ nginx -t 失敗，還原先前設定，不會 reload"
  if [ -n "$backup" ]; then
    if cp -a "$backup" "$live"; then
      echo "✅ 已還原 $live（備份仍在 $backup）"
    else
      echo "❌ 還原失敗。$live 可能仍是未通過測試的新設定。備份：$backup"
    fi
  else
    rm -f "$live"
    echo "✅ 原本沒有 $live，已移除剛複製的設定"
  fi
  return 1
}

# Sourced by tests. The deploy body below runs only when this file is executed.
if [ "${BASH_SOURCE[0]}" != "$0" ]; then
  return 0
fi

echo "🚀 ZenPass Deploy Starting..."
echo "===================="

# ——— Pre-flight checks ———

# Check JWT_SECRET — fallback to backend/.env if not in env
# ⚠️ 唔用 `source`：.env 內某啲值含特殊字元，`source` 會被當 shell 執行 → set -e 令 deploy 中止
if [ -z "$JWT_SECRET" ] || [ ${#JWT_SECRET} -lt 32 ]; then
  if [ -f /var/www/zenpass/backend/.env ]; then
    JWT_SECRET="$(grep -E '^JWT_SECRET=' /var/www/zenpass/backend/.env 2>/dev/null | head -1 | cut -d= -f2- | tr -d '\r\"')"
  fi
  if [ -z "$JWT_SECRET" ] || [ ${#JWT_SECRET} -lt 32 ]; then
    echo "❌ JWT_SECRET 未設定或太短（需要 ≥32 字元）"
    exit 1
  fi
fi

# Install backend dependencies
echo "📦 Installing backend dependencies..."
cd /var/www/zenpass/backend
npm ci --production || npm ci

# Install repo nginx onto /etc/nginx/conf.d/zenpass.conf, then reload.
# 唔依賴 sites-available symlink（舊 step 曾因 symlink 唔存在而中止，pm2 永遠唔重啟）。
# nginx -t 失敗會還原備份並中止；通過後先 reload，之後先重啟 pm2。
install_nginx_config

# Restart app with PM2（確保一定有重啟）
echo "🔄 Restarting ZenPass API..."
PM2_BIN="$(command -v pm2 || echo /usr/bin/pm2)"
if [ -x "$PM2_BIN" ]; then
  "$PM2_BIN" restart zenpass-api --update-env || "$PM2_BIN" start src/index.js --name zenpass-api
else
  echo "❌ pm2 搵唔到 — 無法重啟"
  exit 1
fi

# Health check
echo "🏥 Running health check..."
# 等新 process 真正接手（PM2 restart 會先返回，舊 process 仍可能短暫回應）
sleep 6
# PM2 restart 會先殺舊 process；新 process 完成 migration 前可能未監聽。
# 用 retry 等真正新 process ready，避免誤判失敗而 rollback。
HEALTH=000
for i in $(seq 1 30); do
  HEALTH=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:3001/api/health)
  [ "$HEALTH" = "200" ] && break
  sleep 1
done
if [ "$HEALTH" != "200" ]; then
  echo "❌ 健康檢查失敗（HTTP $HEALTH）"
  exit 1
fi

echo "✅ Deploy complete — API is healthy (HTTP 200)"

# 記錄部署後 PM2 restart baseline（監控用：避免計劃性重啟被當 crash loop）
mkdir -p /var/log/zenpass 2>/dev/null || true
RC=$(pm2 jlist 2>/dev/null | jq -r '.[] | select(.name=="zenpass-api") | .pm2_env.restart_time' 2>/dev/null | head -1)
case "$RC" in
  ''|*[!0-9]*) : ;;
  *) echo "$(date +%s) $RC" > /var/log/zenpass/pm2-deploy-baseline 2>/dev/null || true ;;
esac
