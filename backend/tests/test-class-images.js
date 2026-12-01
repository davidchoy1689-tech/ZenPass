#!/usr/bin/env node
/** test-class-images.js — 課程封面配對（2026-12-01） */
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const FV = path.join(ROOT, "frontend-v2");

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : String(x)));

const fixSrc = fs.readFileSync(
  path.join(__dirname, "../scripts/fix-class-images.js"),
  "utf8",
);
const demoSrc = fs.readFileSync(
  path.join(__dirname, "../scripts/demo-data.js"),
  "utf8",
);

console.log("🧪 課程封面配對");

const mapBlock = fixSrc.slice(
  fixSrc.indexOf("const SPORT_IMAGE"),
  fixSrc.indexOf("const SLUG_ALIAS"),
);
const entries = [...mapBlock.matchAll(/(["']?[\w-]+["']?):\s*"([^"]+)"/g)].map((m) => [
  m[1].replace(/["']/g, ""),
  m[2],
]);

ok(entries.length >= 15, `SPORT_IMAGE 有 ${entries.length} 個運動`, entries.length);

const missing = [];
for (const [slug, p] of entries) {
  const abs = path.join(FV, p.replace(/^\//, ""));
  if (!fs.existsSync(abs)) missing.push(`${slug} → ${p}`);
}
ok(missing.length === 0, "所有配對圖檔案存在", missing);

const sports = ["molkky", "floor-curling", "cornhole", "air-storm", "roundnet", "rouliqiu", "flexi-bar", "nordic-walking", "badminton", "tennis"];
for (const s of sports) {
  const hit = entries.find(([k]) => k === s);
  ok(!!hit, `${s} 有專屬圖`, hit && hit[1]);
}

// 示範班唔可以再用 emerging-sports 做所有新興運動嘅圖
const demoMap = demoSrc.slice(demoSrc.indexOf("const SPORT_IMAGE"), demoSrc.indexOf("function coverFor"));
for (const s of ["molkky", "floor-curling", "cornhole", "air-storm", "roundnet", "rouliqiu", "flexi-bar", "nordic-walking"]) {
  ok(
    new RegExp(`["']?${s}["']?\\s*:\\s*"assets/img/(sports|photos)/`).test(demoMap),
    `demo-data：${s} 用專屬圖`,
  );
}
ok(/badminton:\s*"assets\/img\/sports\/badminton\.svg"/.test(demoMap), "demo-data：badminton 專屬圖");
ok(/tennis:\s*"assets\/img\/sports\/tennis\.svg"/.test(demoMap), "demo-data：tennis 專屬圖");

// 新 SVG 基本格式
for (const f of ["badminton.svg", "tennis.svg"]) {
  const s = fs.readFileSync(path.join(FV, "assets/img/sports", f), "utf8");
  ok(/<svg[\s\S]*<\/svg>/.test(s) && /viewBox="0 0 800 500"/.test(s), `${f} 格式正確`);
}

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);
