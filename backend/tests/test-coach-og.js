#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const og=fs.readFileSync(path.resolve(__dirname,"../src/routes/og-coach.js"),"utf8");
const pub=fs.readFileSync(path.resolve(__dirname,"../src/routes/coach-public.js"),"utf8");
const idx=fs.readFileSync(path.resolve(__dirname,"../src/index.js"),"utf8");
let pass = 0;
let fail = 0;
const ok = (n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("動態 OG meta",pub.includes('`${base}/api/og/coach/${encodeURIComponent(p.coach.slug)}.png`'));
ok("OG route 掛載",idx.includes('app.use("/api/og", require("./routes/og-coach"))'));
ok("mount 在 static 前",idx.indexOf('app.use("/api/og"')<idx.indexOf('app.use(express.static'));
ok("1200x630",og.includes("--window-size=1200,630"));
ok("24h 快取",og.includes("TTL_MS = 24 * 3600e3")&&og.includes('"Cache-Control", "public, max-age=86400"'));
ok("slug 驗證",og.includes('/^[a-z0-9-]{1,64}$/i.test(slug)'));
ok("fallback OG",og.includes("/assets/og/zenpass-og.jpg"));
ok("Chrome headless",og.includes("--headless=new")&&og.includes("--screenshot="));
ok("不含學員資料",!og.includes("student_name")&&!og.includes("phone"));
console.log(`\n${fail===0?"✅":"❌"} P2 OG：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
