#!/usr/bin/env node
/* P0-1：教練入口統一 /c/<slug>，舊頁 redirect／fallback 有 CTA */
const fs=require("fs"),path=require("path");
const root=path.resolve(__dirname,"../../frontend-v2");
const coaches=fs.readFileSync(path.join(root,"coaches.html"),"utf8");
const legacy=fs.readFileSync(path.join(root,"coach-profile.html"),"utf8");
const detail=fs.readFileSync(path.join(root,"detail.html"),"utf8");
const index=fs.readFileSync(path.join(root,"index.html"),"utf8");
let pass=0;
let fail=0;
const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("coaches 優先 /c/slug",coaches.includes('"/c/" + encodeURIComponent(slug)'));
ok("coaches 排除 demo slug",coaches.includes('slug.startsWith("demo-")'));
ok("legacy 有 redirect",/location\.replace\("\/c\/" \+ encodeURIComponent\(slug\)\)/.test(legacy));
ok("legacy 只 redirect 非 demo",/!slug\.startsWith\("demo-"\)/.test(legacy));
ok("legacy 有預約 CTA",legacy.includes("查看可預約班次"));
ok("legacy 課程去 detail",legacy.includes('href="detail.html?id='));
ok("legacy 冇再用 class-detail",!/class-detail\.html/.test(legacy));
ok("detail 教練連結 /c",detail.includes('"/c/" + encodeURIComponent(rawSlug)'));
ok("index 教練連結 /c",index.includes('"/c/" + encodeURIComponent(slug)'));
console.log(`\n${fail===0?"✅":"❌"} P0-1：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
