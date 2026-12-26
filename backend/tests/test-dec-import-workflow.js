#!/usr/bin/env node
/** 十二月匯入 workflow 只可以手動啟動，deploy 同開機都唔會寫學生。 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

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
  fs.mkdirSync(path.join(fakeRoot, "backend/data"), { recursive: true });
  fs.mkdirSync(path.join(fakeRoot, "data"), { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, "backend/scripts/import-dec-2026-mindbody-term.js"), "");
  return fakeRoot;
}

function runOnce(fakeRoot, extraEnv) {
  return spawnSync("bash", [scriptPath], {
    encoding: "utf8",
    env: Object.assign({
      PATH: "/usr/bin:/bin",
      HOME: fakeRoot,
      ZENPASS_ROOT: fakeRoot,
    }, extraEnv || {}),
  });
}

function visibleOutput(result) {
  return String(result.stdout || "") + String(result.stderr || "");
}

function writeFakePm2(binDir, pid) {
  fs.mkdirSync(binDir, { recursive: true });
  const pm2Path = path.join(binDir, "pm2");
  fs.writeFileSync(pm2Path, `#!/bin/bash
if [ "$1" = "pid" ] && [ "$2" = "zenpass-api" ]; then
  echo "${pid}"
  exit 0
fi
exit 1
`);
  fs.chmodSync(pm2Path, 0o755);
  return pm2Path;
}

function startApiProcess(fakeRoot, dbPath) {
  return spawn("sleep", ["60"], {
    cwd: path.join(fakeRoot, "backend"),
    env: {
      PATH: "/usr/bin:/bin",
      HOME: fakeRoot,
      DB_PATH: dbPath,
    },
    stdio: "ignore",
  });
}

function startProcApi(fakeRoot, dbPath) {
  const srcDir = path.join(fakeRoot, "backend/src");
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, "index.js"), "setInterval(() => {}, 1000);\n");
  return spawn(process.execPath, ["src/index.js"], {
    cwd: path.join(fakeRoot, "backend"),
    env: {
      PATH: "/usr/bin:/bin",
      HOME: fakeRoot,
      DB_PATH: dbPath,
    },
    stdio: "ignore",
  });
}

function waitForProc(pid) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (pid && fs.existsSync("/proc/" + pid + "/cwd") && fs.existsSync("/proc/" + pid + "/environ")) {
      return true;
    }
    spawnSync("sleep", ["0.05"]);
  }
  return false;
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
fs.writeFileSync(path.join(multiRoot, "backend/data/zenpass.db"), "");
fs.writeFileSync(path.join(multiRoot, "data/zenpass.db"), "");
const multi = runOnce(multiRoot);
ok(
  multi.status === 2 && /搵唔到運行中的 zenpass-api 資料庫，而且有多過一個候選檔，停止。未寫入。/.test(visibleOutput(multi)),
  "未能識別運行中 API 資料庫時，多過一個候選檔會停止，而且原因睇得到",
  { status: multi.status, stdout: multi.stdout, stderr: multi.stderr }
);
ok(!/使用資料庫：/.test(visibleOutput(multi)) && !/=== dry-run ===/.test(visibleOutput(multi)), "未能識別 API 資料庫而且有多個候選時唔會繼續 dry-run 或寫入");
fs.rmSync(multiRoot, { recursive: true, force: true });

const singleRoot = makeFakeRoot();
const singleDb = path.join(singleRoot, "backend/data/zenpass.db");
fs.writeFileSync(singleDb, "");
const single = runOnce(singleRoot);
ok(
  /使用資料庫：/.test(single.stdout) && single.stdout.includes(singleDb),
  "未能識別運行中 API 時，只有一個候選檔就可以用嗰個檔",
  { status: single.status, stdout: single.stdout, stderr: single.stderr }
);
fs.rmSync(singleRoot, { recursive: true, force: true });

const apiRoot = makeFakeRoot();
const apiDb = path.join(apiRoot, "backend/data/zenpass.db");
const unusedDb = path.join(apiRoot, "data/zenpass.db");
fs.writeFileSync(apiDb, "");
fs.writeFileSync(unusedDb, "");
const apiProc = startApiProcess(apiRoot, "./data/zenpass.db");
ok(waitForProc(apiProc.pid), "測試用 API process 已啟動", apiProc.pid);
const apiBin = path.join(apiRoot, "bin");
writeFakePm2(apiBin, apiProc.pid);
const apiRun = runOnce(apiRoot, { PATH: apiBin + ":/usr/bin:/bin" });
ok(
  /使用資料庫：/.test(apiRun.stdout) && apiRun.stdout.includes(apiDb) && !apiRun.stdout.includes("使用資料庫：" + unusedDb),
  "識別到運行中 API 資料庫時，即使另一個未使用檔存在都會用 API 嗰個",
  { status: apiRun.status, stdout: apiRun.stdout, stderr: apiRun.stderr }
);
ok(!/有多過一個候選檔/.test(visibleOutput(apiRun)), "未使用嘅另一個資料庫檔唔會令匯入停止");
apiProc.kill("SIGTERM");
fs.rmSync(apiRoot, { recursive: true, force: true });

const procRoot = makeFakeRoot();
const procDb = path.join(procRoot, "backend/data/zenpass.db");
fs.writeFileSync(procDb, "");
fs.writeFileSync(path.join(procRoot, "data/zenpass.db"), "");
const procApi = startProcApi(procRoot, "./data/zenpass.db");
ok(waitForProc(procApi.pid), "PATH 冇 pm2 時測試用 API process 已啟動", procApi.pid);
const procRun = runOnce(procRoot);
ok(
  /使用資料庫：/.test(procRun.stdout) && procRun.stdout.includes(procDb),
  "pm2 唔喺 PATH 時，仍然可以用運行中 API 嘅相對 DB_PATH 同工作目錄揀庫",
  { status: procRun.status, stdout: procRun.stdout, stderr: procRun.stderr }
);
procApi.kill("SIGTERM");
fs.rmSync(procRoot, { recursive: true, force: true });

const missingApiDbRoot = makeFakeRoot();
fs.writeFileSync(path.join(missingApiDbRoot, "data/zenpass.db"), "");
const missingApiProc = startApiProcess(missingApiDbRoot, "./data/zenpass.db");
ok(waitForProc(missingApiProc.pid), "API 資料庫檔唔存在時測試 process 已啟動", missingApiProc.pid);
const missingApiBin = path.join(missingApiDbRoot, "bin");
writeFakePm2(missingApiBin, missingApiProc.pid);
const missingApiRun = runOnce(missingApiDbRoot, { PATH: missingApiBin + ":/usr/bin:/bin" });
ok(
  missingApiRun.status === 2 && /運行中的 zenpass-api 資料庫不存在：/.test(visibleOutput(missingApiRun)),
  "運行中 API 資料庫檔唔存在時停止，唔會改用另一個候選檔",
  { status: missingApiRun.status, stdout: missingApiRun.stdout, stderr: missingApiRun.stderr }
);
ok(!/使用資料庫：/.test(visibleOutput(missingApiRun)) && !/=== dry-run ===/.test(visibleOutput(missingApiRun)), "API 資料庫檔唔存在時唔會繼續 dry-run 或寫入");
missingApiProc.kill("SIGTERM");
fs.rmSync(missingApiDbRoot, { recursive: true, force: true });

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);
