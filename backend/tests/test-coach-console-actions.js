#!/usr/bin/env node
/** test-coach-console-actions.js — P1-4 班卡動作收斂 */
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-console.html"), "utf8");
let pass = 0, bad = 0;
const ok = (c, m) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m)));

console.log("🧪 P1-4 班卡：一個管理時段＋⋯選單");
ok(src.includes("📅 管理時段"), "主按鈕文字＝管理時段");
ok((src.match(/data-sess=/g) || []).length === 1, "每張卡只有一個管理時段按鈕");
ok(/class="btn btn-secondary cls-more"/.test(src) && /data-more=/.test(src), "有 ⋯ 更多操作按鈕");
ok(/class="cls-menu"[\s\S]{0,220}👁 預覽/.test(src), "預覽收進 ⋯ 選單");
ok(/\.cls-more\{[^}]*width:44px/.test(src), "⋯ 按鈕 44px");
ok(/\.cls-menu-item\{[^}]*min-height:44px/.test(src) && /\.cls-menu-item\{[^}]*font-size:13px/.test(src), "預覽選單 44px／13px");
ok(src.includes('btn.textContent = "📅 管理時段"'), "收起後回復同一文字");

console.log(`\n${bad === 0 ? "✅" : "❌"} P1-4：${pass} 通過，${bad} 失敗`);
process.exit(bad ? 1 : 0);
