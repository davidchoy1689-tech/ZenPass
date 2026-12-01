#!/usr/bin/env node
/** test-coach-avatar.js — 教練頭像上載（2026-12-01） */
const fs = require("fs");
const path = require("path");
const FV = path.join(__dirname, "..", "..", "frontend-v2");
const read = (p) => fs.readFileSync(path.join(FV, p), "utf8");
const be = (p) => fs.readFileSync(path.join(__dirname, "..", p), "utf8");

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : String(x)));

console.log("🧪 教練頭像上載");

const api = read("assets/api.js");
ok(/upload:\s*async/.test(api), "api.upload() 存在");
ok(/FormData\(\)/.test(api) && /\/upload/.test(api), "用 multipart 上載 /api/upload");
ok(/x-csrf-token/.test(api), "上載帶 CSRF header");

const comp = read("assets/avatar-upload.js");
ok(/zpMountAvatar/.test(comp), "zpMountAvatar 元件存在");
ok(/maxDim|512/.test(comp), "前端壓縮至 512px");
ok(/image\/jpeg/.test(comp) && /image\/webp/.test(comp), "限制 JPG／PNG／WebP");
ok(/5 \* 1024 \* 1024/.test(comp), "限制 5MB");

const apply = read("coach-apply.html");
ok(/avatar-upload\.js/.test(apply), "coach-apply 載入元件");
ok(/p-avMount/.test(apply) && /zpMountAvatar/.test(apply), "教練資料編輯器有頭像上載");
ok(/avatar_url:\s*av\.getUrl\(\)/.test(apply), "儲存用上載後 URL");
ok(!/id="p-avatar"/.test(apply), "舊『貼連結』輸入已移除");

const consolePage = read("coach-console.html");
ok(/ccAvMount/.test(consolePage) && /ccAvSave/.test(consolePage), "教練中心有頭像卡");
ok(/coach\/public-profile/.test(consolePage), "儲存走 /coach/public-profile");

const route = be("src/routes/coach.js");
ok(/avatar_url/.test(route), "後端支援 avatar_url");
ok(/avatar_url === ""/.test(route), "可以清空頭像");

const my = read("my.html");
ok(/u\.avatar_url/.test(my) && /avatar img/.test(my), "會員中心顯示頭像");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);
