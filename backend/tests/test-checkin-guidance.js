#!/usr/bin/env node
/* P1-5：成功頁簽到時間窗／地點指示 */
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/booking.html"),"utf8");
let pass=0, fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("有 checkinWindow 卡",src.includes('id="checkinWindow"'));
ok("寫明上堂前 15 分鐘",/上堂前 15 分鐘/.test(src));
ok("寫明落堂後 60 分鐘",/落堂後 60 分鐘/.test(src));
ok("寫明 100 米",/100 米範圍內/.test(src));
ok("寫明 QR／電話尾 4 位",/出示 QR/.test(src)&&/電話尾 4 位/.test(src));
ok("字級 ≥13",/id="checkinWindow"[\s\S]{0,600}font-size:13\.5px/.test(src));
console.log(`\n${fail===0?"✅":"❌"} P1-5：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
