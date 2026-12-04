#!/usr/bin/env node
/* P0-3：step 2 inline 驗證 + summary */
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.resolve(__dirname, "../../frontend-v2/booking.html"), "utf8");
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };
ok("有 step2Errors", src.includes('id="step2Errors"'));
ok("summary role=alert", /id="step2Errors"[^>]*role="alert"/.test(src));
ok("有 validateStep2()", src.includes("function validateStep2()"));
ok("有 inline 紅字", src.includes("step2-field-err"));
ok("summary 顯示尚欠項目", /請完成以下/.test(src));
ok("自動 focus 第一個錯誤", /first\.focus\(\{ preventScroll: true \}\)/.test(src));
ok("自動 scroll 第一個錯誤", /first\.scrollIntoView/.test(src));
ok("toStep3 先 validate", /\$\("toStep3"\)\.onclick = \(\) => \{\s*if \(!validateStep2\(\)\) return;/.test(src));
ok("validGuest 唔再用 alert", !/function validGuest\(\)[\s\S]{0,300}alert\(/.test(src));
ok("同意書 alert 已移除", !/if \(!\$\("consent"\)\.checked\) \{ alert/.test(src));
ok("揀堂 alert 改 toast", !/alert\("請(先)?揀最少一堂"\)/.test(src));
ok("step2 欄位有 aria-invalid", src.includes('setAttribute("aria-invalid"'));
console.log(`\n${fail === 0 ? "✅" : "❌"} P0-3：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
