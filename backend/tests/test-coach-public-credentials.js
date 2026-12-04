#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/coach-public.html"),"utf8");
let pass=0,fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("有資歷與安全 section",src.includes("資歷與安全"));
ok("顯示專業認證",src.includes("專業認證")&&src.includes("cr.license_type"));
ok("牌照用 masked",src.includes("cr.license_masked"));
ok("顯示急救",src.includes("急救資格")&&src.includes("first_aid.type"));
ok("顯示 PLI",src.includes("PLI 已核驗"));
ok("語言／年資有先顯示",src.includes("教學語言")&&src.includes("教學年資"));
ok("只顯示已有資料",src.includes("credRows.length"));
ok("cred row 13/14px",src.includes(".cp-cred-row .k { font-size: 13px;")&&src.includes(".cp-cred-row .v { font-size: 14px;"));
console.log(`\n${fail===0?"✅":"❌"} P0-3：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
