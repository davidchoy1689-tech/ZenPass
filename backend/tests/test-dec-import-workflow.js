#!/usr/bin/env node
/** 十二月匯入 workflow 只可以手動啟動，deploy 同開機都唔會寫學生。 */
const fs = require("fs");
const path = require("path");

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const root = path.join(__dirname, "../..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/import-dec-2026.yml"), "utf8");
const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
const script = fs.readFileSync(path.join(root, "deploy/import-dec-2026-once.sh"), "utf8");
const index = fs.readFileSync(path.join(root, "backend/src/index.js"), "utf8");
const deploy = fs.readFileSync(path.join(root, "deploy/deploy.sh"), "utf8");

ok(/workflow_dispatch:/.test(workflow) && !/^\s*push:/m.test(workflow) && !/pull_request:/.test(workflow) && !/schedule:/.test(workflow), "workflow 只可以手動 workflow_dispatch 啟動");
ok(workflow.includes("secrets.VPS_SSH_KEY") && workflow.includes("root@47.242.246.2") && workflow.includes("/var/www/zenpass"), "workflow 用現有 deploy SSH 同生產目錄");
ok(workflow.includes('echo "$SSH_KEY" > /tmp/deploy_key') && !workflow.includes('echo "$SSH_KEY"\n'), "SSH key 只寫入暫存檔，唔印出內容");
ok(script.includes("backend/data/zenpass.db") && script.includes("data/zenpass.db") && script.includes("DB_PATH="), "會從運行環境同候選路徑搵生產資料庫");
ok(script.includes("dry-run") && script.includes("--apply") && script.includes("WRITE-DEC-2026-MINDBODY") && script.includes("coach_count"), "先 dry-run，確認只有一個蔡振輝先至寫入");
ok(!/import-dec-2026/.test(ci) && !/import-dec-2026/.test(deploy) && !/import-dec-2026/.test(index), "deploy、CI deploy job 同 app startup 都唔會寫十二月學生");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);
