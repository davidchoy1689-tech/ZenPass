#!/bin/bash
# Classify a main deploy as full (pm2 restart) or static (files only).
#
# Compare the version currently on production with HEAD, not just the latest
# merge. A test-only merge must still full-deploy when production is behind
# backend changes that already landed on main.
#
# Production version:
#   1. Last successful VPS deploy recorded by ZenPass CI on main
#      (full or static SSH step succeeded). That is the server git checkout.
#   2. Last successful FULL deploy on main. That is the running API, because
#      static deploy updates files without restarting pm2.
#   3. Public site fingerprint of frontend-v2 pages, used to confirm (1).
# If the production version cannot be determined, fail safe to full.
#
# Prints mode=full or mode=static. Optional GITHUB_OUTPUT is written when set.
set -euo pipefail

PROD_BASE_URL="${PROD_BASE_URL:-https://zenpass.hk}"
REPO="${GITHUB_REPOSITORY:-davidchoy1689-tech/ZenPass}"
WORKFLOW_FILE="${CLASSIFY_WORKFLOW_FILE:-ci.yml}"
HEAD_SHA="$(git rev-parse HEAD)"
API_ROOT="${GITHUB_API_URL:-https://api.github.com}"

log() { echo "$*" >&2; }

emit_mode() {
  local mode="$1"
  echo "mode=${mode}"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "mode=${mode}" >> "$GITHUB_OUTPUT"
  fi
}

fail_safe_full() {
  log "⚠️  $1"
  log "🛠 未能確定生產版本，安全起見完整部署"
  emit_mode full
  exit 0
}

github_get() {
  local url="$1"
  local out="$2"
  local args=(-sS --connect-timeout 10 --max-time 30 -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28")
  if [ -n "${GITHUB_TOKEN:-}" ]; then
    args+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  curl "${args[@]}" -o "$out" -w "%{http_code}" "$url" || true
}

# Sets LAST_FILE_SHA and LAST_FULL_SHA from successful main CI deploys.
resolve_from_actions() {
  LAST_FILE_SHA=""
  LAST_FULL_SHA=""
  local runs_json jobs_json http page run_id run_sha
  runs_json="$(mktemp)"
  jobs_json="$(mktemp)"

  for page in 1 2 3; do
    http="$(github_get "${API_ROOT}/repos/${REPO}/actions/workflows/${WORKFLOW_FILE}/runs?branch=main&event=push&status=success&per_page=30&page=${page}" "$runs_json")"
    if [ "$http" != "200" ]; then
      log "GitHub Actions runs HTTP ${http}"
      rm -f "$runs_json" "$jobs_json"
      return 1
    fi

    while IFS=$'\t' read -r run_id run_sha; do
      [ -n "$run_id" ] || continue
      if [ -n "${GITHUB_RUN_ID:-}" ] && [ "$run_id" = "$GITHUB_RUN_ID" ]; then
        continue
      fi
      http="$(github_get "${API_ROOT}/repos/${REPO}/actions/runs/${run_id}/jobs?per_page=100" "$jobs_json")"
      if [ "$http" != "200" ]; then
        log "GitHub Actions jobs HTTP ${http} for run ${run_id}"
        continue
      fi

      local deploy_kind
      deploy_kind="$(python3 - "$jobs_json" <<'PY'
import json, sys
jobs = json.load(open(sys.argv[1], encoding="utf-8")).get("jobs") or []
full = static = False
for job in jobs:
    if job.get("name") != "deploy":
        continue
    for step in job.get("steps") or []:
        name = step.get("name") or ""
        conclusion = step.get("conclusion")
        if conclusion != "success":
            continue
        if name.startswith("Deploy to VPS (full"):
            full = True
        elif name.startswith("Deploy to VPS (static"):
            static = True
if full:
    print("full")
elif static:
    print("static")
PY
)"
      if [ "$deploy_kind" = "full" ]; then
        [ -z "$LAST_FILE_SHA" ] && LAST_FILE_SHA="$run_sha"
        [ -z "$LAST_FULL_SHA" ] && LAST_FULL_SHA="$run_sha"
      elif [ "$deploy_kind" = "static" ]; then
        [ -z "$LAST_FILE_SHA" ] && LAST_FILE_SHA="$run_sha"
      fi

      if [ -n "$LAST_FILE_SHA" ] && [ -n "$LAST_FULL_SHA" ]; then
        rm -f "$runs_json" "$jobs_json"
        return 0
      fi
    done < <(python3 - "$runs_json" <<'PY'
import json, sys
runs = json.load(open(sys.argv[1], encoding="utf-8")).get("workflow_runs") or []
for run in runs:
    print(f"{run.get('id')}\t{run.get('head_sha')}")
PY
)
  done

  rm -f "$runs_json" "$jobs_json"
  [ -n "$LAST_FILE_SHA" ] || [ -n "$LAST_FULL_SHA" ]
}

# Prints a unique matching commit SHA, or empty if none/ambiguous.
resolve_from_public() {
  local tmp files f sha matches count
  tmp="$(mktemp -d)"
  files=(coach-term.html coach-dashboard.html my-bookings.html)
  for f in "${files[@]}"; do
    if ! curl -sS --connect-timeout 10 --max-time 20 -H "Cache-Control: no-cache" \
      -o "${tmp}/${f}" "${PROD_BASE_URL}/${f}"; then
      log "公開站下載失敗：${f}"
      rm -rf "$tmp"
      return 1
    fi
    if [ ! -s "${tmp}/${f}" ]; then
      log "公開站檔案空白：${f}"
      rm -rf "$tmp"
      return 1
    fi
  done

  matches=""
  count=0
  while read -r sha; do
    local ok=1
    for f in "${files[@]}"; do
      if ! git cat-file -e "${sha}:frontend-v2/${f}" 2>/dev/null; then
        ok=0
        break
      fi
      if ! git show "${sha}:frontend-v2/${f}" | cmp -s - "${tmp}/${f}"; then
        ok=0
        break
      fi
    done
    if [ "$ok" = "1" ]; then
      matches="${matches}${sha}"$'\n'
      count=$((count + 1))
    fi
  done < <(git rev-list --first-parent HEAD)

  rm -rf "$tmp"
  if [ "$count" -eq 1 ]; then
    printf '%s\n' "$matches" | head -n 1
    return 0
  fi
  log "公開站指紋對應 ${count} 個 commit"
  return 1
}

needs_full_deploy() {
  local base="$1"
  local changed runtime
  if ! git cat-file -e "${base}^{commit}" 2>/dev/null; then
    return 0
  fi
  if ! git merge-base --is-ancestor "$base" "$HEAD_SHA"; then
    log "生產版本 ${base} 不是 HEAD 的祖先"
    return 0
  fi
  log "Comparing ${base}..HEAD"
  changed="$(git diff --name-only "$base" "$HEAD_SHA" || true)"
  printf '%s\n' "$changed" >&2
  # 測試檔唔影響 runtime → 唔計入「需要重啟」
  runtime="$(printf '%s\n' "$changed" | grep -vE '^backend/tests/' || true)"
  if printf '%s\n' "$runtime" | grep -qE '^(backend/|migrations/|deploy/|scripts/|package\.json|package-lock\.json)'; then
    return 0
  fi
  return 1
}

LAST_FILE_SHA=""
LAST_FULL_SHA=""
PUBLIC_SHA=""

if resolve_from_actions; then
  log "CI 上次成功寫入生產檔案：${LAST_FILE_SHA:-unknown}"
  log "CI 上次成功完整部署（pm2 restart）：${LAST_FULL_SHA:-unknown}"
else
  log "未能從 GitHub Actions 讀取上次成功部署"
fi

if PUBLIC_SHA="$(resolve_from_public)"; then
  log "公開站前端指紋：${PUBLIC_SHA}"
else
  PUBLIC_SHA=""
  log "未能用公開站指紋唯一確定生產版本"
fi

if [ -n "$PUBLIC_SHA" ] && [ -n "$LAST_FILE_SHA" ] && [ "$PUBLIC_SHA" != "$LAST_FILE_SHA" ]; then
  fail_safe_full "公開站指紋 ${PUBLIC_SHA} 與 CI 記錄的生產檔案版本 ${LAST_FILE_SHA} 不一致"
fi

# 重啟決定以最後一次完整部署為準：靜態部署只更新檔案，不會載入已合併的後端。
BASE_SHA=""
if [ -n "$LAST_FULL_SHA" ]; then
  BASE_SHA="$LAST_FULL_SHA"
elif [ -n "$PUBLIC_SHA" ]; then
  BASE_SHA="$PUBLIC_SHA"
elif [ -n "$LAST_FILE_SHA" ]; then
  BASE_SHA="$LAST_FILE_SHA"
fi

if [ -z "$BASE_SHA" ]; then
  fail_safe_full "生產版本無法確定"
fi

if [ -n "$PUBLIC_SHA" ] && [ -z "$LAST_FILE_SHA" ] && [ -z "$LAST_FULL_SHA" ]; then
  log "只用公開站指紋作為生產版本：${PUBLIC_SHA}"
fi

log "生產比較基準：${BASE_SHA}"
if needs_full_deploy "$BASE_SHA"; then
  log "🛠 需要完整部署（生產之後有後端／依賴／migration／deploy 腳本改動）"
  emit_mode full
else
  log "📄 靜態部署（生產之後冇未啟用的後端改動）"
  emit_mode static
fi
