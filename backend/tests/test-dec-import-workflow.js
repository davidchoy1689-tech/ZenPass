#!/usr/bin/env node
/** 十二月匯入 workflow 只可以手動啟動，deploy 同開機都唔會寫學生。 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const root = path.join(__dirname, "../..");
const workflow = fs.readFileSync(path.join(root, ".github/workflows/import-dec-2026.yml"), "utf8");
const ci = fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8");
const scriptPath = path.join(root, "deploy/import-dec-2026-once.sh");
const script = fs.readFileSync(scriptPath, "utf8");
const index = fs.readFileSync(path.join(root, "backend/src/index.js"), "utf8");
const deploy = fs.readFileSync(path.join(root, "deploy/deploy.sh"), "utf8");

ok(/workflow_dispatch:/.test(workflow) && !/^\s*push:/m.test(workflow) && !/pull_request:/.test(workflow) && !/schedule:/.test(workflow), "workflow 只可以手動 workflow_dispatch 啟動");
ok(workflow.includes("secrets.VPS_SSH_KEY") && workflow.includes("root@47.242.246.2") && workflow.includes("/var/www/zenpass"), "workflow 用現有 deploy SSH 同生產目錄");
ok(workflow.includes('echo "$SSH_KEY" > /tmp/deploy_key') && !workflow.includes('echo "$SSH_KEY"\n'), "SSH key 只寫入暫存檔，唔印出內容");
ok(script.includes("backend/data/zenpass.db") && script.includes("data/zenpass.db") && script.includes("DB_PATH="), "會從運行環境同候選路徑搵生產資料庫");
ok(script.includes("dry-run") && script.includes("--apply") && script.includes("WRITE-DEC-2026-MINDBODY") && script.includes("coach_count"), "先 dry-run，確認只有一個蔡振輝先至寫入");
ok(!/import-dec-2026/.test(ci) && !/import-dec-2026/.test(deploy) && !/import-dec-2026/.test(index), "deploy、CI deploy job 同 app startup 都唔會寫十二月學生");

function makeFakeRoot() {
  const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zenpass-dec-once-"));
  fs.mkdirSync(path.join(fakeRoot, "backend/scripts"), { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, "backend/scripts/import-dec-2026-mindbody-term.js"), "");
  return fakeRoot;
}

function runOnce(fakeRoot) {
  return spawnSync("bash", [scriptPath], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: fakeRoot,
      ZENPASS_ROOT: fakeRoot,
    },
  });
}

function visibleOutput(result) {
  return String(result.stdout || "") + String(result.stderr || "");
}

const missingRoot = makeFakeRoot();
const missing = runOnce(missingRoot);
ok(
  missing.status === 2 && /搵唔到生產資料庫。未寫入。/.test(visibleOutput(missing)),
  "resolve_db 搵唔到資料庫時，assignment 捕獲 stdout 之後停止原因仍然睇到",
  { status: missing.status, stdout: missing.stdout, stderr: missing.stderr }
);
ok(!/使用資料庫：/.test(visibleOutput(missing)) && !/=== dry-run ===/.test(visibleOutput(missing)), "搵唔到資料庫時唔會繼續 dry-run 或寫入");
fs.rmSync(missingRoot, { recursive: true, force: true });

const multiRoot = makeFakeRoot();
fs.mkdirSync(path.join(multiRoot, "backend/data"), { recursive: true });
fs.mkdirSync(path.join(multiRoot, "data"), { recursive: true });
fs.writeFileSync(path.join(multiRoot, "backend/data/zenpass.db"), "");
fs.writeFileSync(path.join(multiRoot, "data/zenpass.db"), "");
const multi = runOnce(multiRoot);
ok(
  multi.status === 2 && /找到多過一個生產資料庫候選，停止。未寫入。/.test(visibleOutput(multi)),
  "resolve_db 找到多過一個資料庫時，assignment 捕獲 stdout 之後停止原因仍然睇到",
  { status: multi.status, stdout: multi.stdout, stderr: multi.stderr }
);
ok(!/使用資料庫：/.test(visibleOutput(multi)) && !/=== dry-run ===/.test(visibleOutput(multi)), "多過一個資料庫時唔會繼續 dry-run 或寫入");
fs.rmSync(multiRoot, { recursive: true, force: true });

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);
