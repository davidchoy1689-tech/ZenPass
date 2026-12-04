#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/register.html"),"utf8");
let pass=0,fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("placeholder 寫 8 位",/placeholder="密碼（至少 8 位，含英文字母及數字）"/.test(src));
ok("冇再寫 6 位",!/至少 6 位/.test(src));
ok("驗證要求 8 位",/pw\.length < 8/.test(src));
ok("驗證要求英數",/\[A-Za-z\]/.test(src)&&/\[0-9\]/.test(src));
ok("有顯示密碼 toggle",src.includes('id="showPw"'));
ok("toggle 切換兩個欄位",/\["pw", "pw2"\]/.test(src));
console.log(`\n${fail===0?"✅":"❌"} P0-5a：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
