#!/usr/bin/env node
/**
 * fix-class-images.js — 課程封面配對（2026-12-01）
 *
 * 問題：示範班／部分真實班全部用同一張 generic 封面（emerging-sports / senior-fitness），
 *       同實際運動唔匹配；部分班冇圖。
 *
 * 做法：
 *  - 按 sport_slug（正規化 alias）配對專屬品牌圖
 *  - sport_slug 空白時按標題／分類推斷
 *  - 只覆寫「空圖」或「自家 assets 圖」；教練上載／外部 URL 一律保留
 *
 * 用法：
 *   node scripts/fix-class-images.js            # dry-run（預設，只列出會改咩）
 *   node scripts/fix-class-images.js --apply    # 真正寫入
 */
const { getDb } = require("../src/services/database");

const APPLY = process.argv.includes("--apply");

const SPORT_IMAGE = {
  molkky: "assets/img/photos/molkky.jpg",
  "floor-curling": "assets/img/photos/floor-curling.jpg",
  cornhole: "assets/img/sports/cornhole.svg",
  "air-storm": "assets/img/sports/air-storm.svg",
  roundnet: "assets/img/sports/roundnet.svg",
  rouliqiu: "assets/img/sports/rouliqiu.svg",
  "flexi-bar": "assets/img/sports/flexi-bar.svg",
  "nordic-walking": "assets/img/sports/nordic-walking.svg",
  badminton: "assets/img/sports/badminton.svg",
  tennis: "assets/img/sports/tennis.svg",
  stretch: "assets/img/covers/stretch.jpg",
  yoga: "assets/img/covers/yoga.jpg",
  "aerial-yoga": "assets/img/covers/yoga.jpg",
  pilates: "assets/img/covers/yoga.jpg",
  postnatal: "assets/img/covers/yoga.jpg",
  mindfulness: "assets/img/covers/meditation.jpg",
  "kids-fitness": "assets/img/covers/kids-fitness.jpg",
  dance: "assets/img/covers/dance.jpg",
  zumba: "assets/img/covers/dance.jpg",
  strength: "assets/img/covers/fitness.jpg",
  hiit: "assets/img/covers/fitness.jpg",
  trx: "assets/img/covers/trx.jpg",
  "table-tennis": "assets/img/covers/table-tennis.jpg",
};

const SLUG_ALIAS = {
  moelkkyla: "molkky",
  molekky: "molkky",
  floor_curling: "floor-curling",
  "floorcurling": "floor-curling",
  "aerial_yoga": "aerial-yoga",
  "nordic_walking": "nordic-walking",
  "table_tennis": "table-tennis",
  "kids_fitness": "kids-fitness",
  "flexi_bar": "flexi-bar",
  "air_storm": "air-storm",
};

const BY_CAT = {
  新興運動: "assets/img/covers/emerging-sports.jpg",
  身心伸展: "assets/img/covers/yoga.jpg",
  伸展: "assets/img/covers/stretch.jpg",
  兒童體適能: "assets/img/covers/kids-fitness.jpg",
  健體及新興: "assets/img/covers/fitness.jpg",
  舞蹈文化: "assets/img/covers/dance.jpg",
  球類及其他: "assets/img/covers/table-tennis.jpg",
  戶外活動: "assets/img/covers/senior-fitness.jpg",
};

function inferSlug(title, category) {
  const t = String(title || "");
  if (/木柱|mölkky|molkky/i.test(t)) return "molkky";
  if (/冰壺|curling/i.test(t)) return "floor-curling";
  if (/布袋|cornhole/i.test(t)) return "cornhole";
  if (/穿雲箭|air ?storm/i.test(t)) return "air-storm";
  if (/圓網|roundnet/i.test(t)) return "roundnet";
  if (/柔力球|rouliqiu/i.test(t)) return "rouliqiu";
  if (/flexi/i.test(t)) return "flexi-bar";
  if (/北歐|健走|nordic/i.test(t)) return "nordic-walking";
  if (/羽毛球|badminton/i.test(t)) return "badminton";
  if (/網球|tennis/i.test(t) && !/乒乓|table/i.test(t)) return "tennis";
  if (/乒乓|table ?tennis/i.test(t)) return "table-tennis";
  if (/瑜伽|yoga/i.test(t)) return "yoga";
  if (/普拉提|pilates/i.test(t)) return "pilates";
  if (/伸展|stretch/i.test(t)) return "stretch";
  if (/兒童|kids|親子/i.test(t)) return "kids-fitness";
  if (/跳舞|舞蹈|zumba|dance/i.test(t)) return "dance";
  if (/健身|體能|hiit|strength/i.test(t)) return "strength";
  if (/靜觀|冥想|mindful/i.test(t)) return "mindfulness";
  if (category === "身心伸展") return "stretch";
  return null;
}

/** 只可以覆寫自家 asset；教練上載／外部圖不動 */
function isOwnAsset(url) {
  const u = String(url || "").trim();
  if (!u) return true;
  if (/^https?:\/\//i.test(u)) return false;
  return /^\/?assets\/img\//.test(u);
}

function main() {
  const db = getDb();
  const rows = db
    .prepare("SELECT id,title,category,sport_slug,image_url,is_demo FROM classes")
    .all();

  const changes = [];
  for (const c of rows) {
    let slug = String(c.sport_slug || "").replace(/_/g, "-").trim();
    if (SLUG_ALIAS[c.sport_slug]) slug = SLUG_ALIAS[c.sport_slug];
    if (!slug) slug = inferSlug(c.title, c.category) || "";
    const desired = SPORT_IMAGE[slug] || "";
    if (!desired) continue;

    const cur = String(c.image_url || "").split("?")[0];
    const curClean = cur.replace(/^\//, "");
    const generic = /covers\/(emerging-sports|senior-fitness|generic|default)\.jpg$/.test(curClean);
    const own = isOwnAsset(c.image_url);
    const missing = !cur;
    const mismatch =
      (slug === "badminton" || slug === "tennis") && /table-tennis\.jpg$/.test(curClean) ||
      slug === "dance" && /senior-fitness\.jpg$/.test(curClean) ||
      slug === "strength" && /senior-fitness\.jpg$/.test(curClean);

    if (!(missing || (own && (generic || mismatch)))) continue;
    if (curClean === desired) continue;

    changes.push({
      id: c.id,
      title: c.title,
      demo: c.is_demo ? "demo" : "real",
      from: c.image_url || "(none)",
      to: desired,
      slug,
      slugUpdate: slug && slug !== c.sport_slug ? slug : null,
    });
  }

  console.log(`\n=== 課程封面配對（${APPLY ? "APPLY" : "DRY-RUN"}）===`);
  console.log(`檢查 ${rows.length} 班，需要更新 ${changes.length} 班\n`);
  for (const ch of changes.slice(0, 60)) {
    console.log(
      `- [${ch.demo}] ${ch.id} ${ch.title}\n    ${ch.from}\n →  ${ch.to}${ch.slugUpdate ? `  (slug: ${ch.slugUpdate})` : ""}`,
    );
  }
  if (changes.length > 60) console.log(`… 另有 ${changes.length - 60} 班`);

  if (!APPLY) {
    console.log("\n（dry-run，未寫入；加 --apply 執行）");
    return;
  }

  const updImg = db.prepare(
    "UPDATE classes SET image_url=?, updated_at=datetime('now') WHERE id=?",
  );
  const updSlug = db.prepare(
    "UPDATE classes SET sport_slug=?, updated_at=datetime('now') WHERE id=?",
  );
  const run = db.transaction(() => {
    let n = 0;
    for (const ch of changes) {
      updImg.run(ch.to + "?v=3", ch.id);
      if (ch.slugUpdate) updSlug.run(ch.slugUpdate, ch.id);
      n++;
    }
    return n;
  });
  const n = run.immediate();
  console.log(`\n✅ 已更新 ${n} 班封面`);
}

try {
  main();
} catch (e) {
  console.error("❌ fix-class-images 失敗:", e.message);
  process.exit(1);
}
