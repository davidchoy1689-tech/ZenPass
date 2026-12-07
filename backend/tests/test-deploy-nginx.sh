#!/bin/bash
# deploy.sh 必須把 repo nginx 裝上 /etc/nginx/conf.d/zenpass.conf。
# nginx -t 失敗要還原備份、唔好 reload，並且失敗離場。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=../../deploy/deploy.sh
source "$ROOT/deploy/deploy.sh"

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

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/etc/nginx/conf.d" "$TMP/repo"

cat > "$TMP/bin/nginx" <<'EOF'
#!/bin/bash
if [ "${1:-}" != "-t" ]; then
  echo "unexpected nginx args: $*" >&2
  exit 2
fi
if [ -n "${NGINX_LIVE_PATH:-}" ] && grep -q 'NGINX_TEST_FAIL' "$NGINX_LIVE_PATH"; then
  echo "nginx: configuration test failed" >&2
  exit 1
fi
echo "nginx: configuration test is successful"
exit 0
EOF

cat > "$TMP/bin/systemctl" <<'EOF'
#!/bin/bash
printf '%s\n' "$*" >> "${SYSTEMCTL_LOG:?}"
exit 0
EOF
chmod +x "$TMP/bin/nginx" "$TMP/bin/systemctl"

export PATH="$TMP/bin:$PATH"
export NGINX_SRC_PATH="$TMP/repo/nginx.conf"
export NGINX_LIVE_PATH="$TMP/etc/nginx/conf.d/zenpass.conf"
export SYSTEMCTL_LOG="$TMP/systemctl.log"

echo "🧪 1. 通過測試就安裝並 reload"
printf '%s\n' 'OLD LIVE CONFIG' > "$NGINX_LIVE_PATH"
printf '%s\n' 'server { server_name www.zenpass.hk; return 301 https://zenpass.hk$request_uri; }' > "$NGINX_SRC_PATH"
: > "$SYSTEMCTL_LOG"
install_nginx_config
ok "$(grep -c 'return 301 https://zenpass.hk' "$NGINX_LIVE_PATH")" "live 檔已換成 repo 設定"
backup="$(ls "$NGINX_LIVE_PATH".bak.* | head -1)"
ok "$(grep -c 'OLD LIVE CONFIG' "$backup")" "舊檔先備份"
ok "$(grep -c 'reload nginx' "$SYSTEMCTL_LOG")" "nginx -t 通過後先 reload"

echo "🧪 2. nginx -t 失敗就還原，而且唔 reload"
printf '%s\n' 'PREVIOUS GOOD CONFIG' > "$NGINX_LIVE_PATH"
printf '%s\n' 'NGINX_TEST_FAIL' > "$NGINX_SRC_PATH"
: > "$SYSTEMCTL_LOG"
if install_nginx_config; then
  ok 0 "失敗時應回傳非 0"
else
  ok 1 "失敗時回傳非 0"
fi
ok "$(grep -c 'PREVIOUS GOOD CONFIG' "$NGINX_LIVE_PATH")" "live 檔已還原成舊設定"
if grep -q 'NGINX_TEST_FAIL' "$NGINX_LIVE_PATH"; then
  ok 0 "未通過的設定冇留低"
else
  ok 1 "未通過的設定冇留低"
fi
if [ -s "$SYSTEMCTL_LOG" ]; then
  ok 0 "nginx -t 失敗唔會 reload"
else
  ok 1 "nginx -t 失敗唔會 reload"
fi

echo "🧪 3. 沒有 repo 設定時唔改 live 檔"
printf '%s\n' 'UNTOUCHED' > "$NGINX_LIVE_PATH"
rm -f "$NGINX_SRC_PATH"
if install_nginx_config; then
  ok 0 "缺來源應失敗"
else
  ok 1 "缺來源應失敗"
fi
ok "$(grep -c 'UNTOUCHED' "$NGINX_LIVE_PATH")" "缺來源時 live 檔維持不變"

echo "🧪 4. 部署腳本仍有 pm2 重啟同健康檢查，而且 nginx 安裝排在前面"
deploy_src="$(cat "$ROOT/deploy/deploy.sh")"
if printf '%s' "$deploy_src" | grep -q 'restart zenpass-api'; then ok 1 "仍會重啟 pm2"; else ok 0 "仍會重啟 pm2"; fi
if printf '%s' "$deploy_src" | grep -q 'http://localhost:3001/api/health'; then ok 1 "仍有健康檢查"; else ok 0 "仍有健康檢查"; fi
if printf '%s' "$deploy_src" | grep -q 'JWT_SECRET'; then ok 1 "仍檢查 JWT_SECRET"; else ok 0 "仍檢查 JWT_SECRET"; fi
if python3 - <<PY
from pathlib import Path
text = Path("$ROOT/deploy/deploy.sh").read_text()
install_at = text.find("install_nginx_config")
# the call in the deploy body is the second occurrence (first is the function)
call_at = text.find("install_nginx_config", install_at + 1)
pm2_at = text.find("restart zenpass-api")
raise SystemExit(0 if 0 < call_at < pm2_at else 1)
PY
then
  ok 1 "nginx 安裝在 pm2 重啟之前"
else
  ok 0 "nginx 安裝在 pm2 重啟之前"
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "✅ deploy nginx 測試：${pass} 通過"
  exit 0
fi
echo "❌ deploy nginx 測試：${pass} 通過，${fail} 失敗"
exit 1
