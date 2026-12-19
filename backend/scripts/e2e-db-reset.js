#!/usr/bin/env node
/**
 * 建立／重設 E2E 隔離測試 DB（schema 快照 + fixture seed）
 *
 * 用法：
 *   DB_PATH=/tmp/zp-e2e/e2e.db node backend/scripts/e2e-db-reset.js
 *
 * Schema 來源：tests/e2e/fixtures/schema.sql（由生產 DB 匯出的純 schema，冇任何資料）
 * 更新快照：
 *   sqlite3 "file:backend/data/zenpass.db?mode=ro" ".schema" | grep -v sqlite_sequence > tests/e2e/fixtures/schema.sql
 */
const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const DB_PATH = process.env.DB_PATH || "";
if (!DB_PATH) {
  console.error("❌ 要設定 DB_PATH");
  process.exit(1);
}
if (!/e2e|test|tmp/i.test(DB_PATH)) {
  console.error(`❌ 拒絕執行：DB_PATH (${DB_PATH}) 唔似測試 DB`);
  process.exit(1);
}

const SCHEMA = path.resolve(__dirname, "../../tests/e2e/fixtures/schema.sql");
if (!fs.existsSync(SCHEMA)) {
  console.error(`❌ 找不到 schema 快照：${SCHEMA}`);
  process.exit(1);
}

for (const suffix of ["", "-wal", "-shm"]) {
  const f = DB_PATH + suffix;
  if (fs.existsSync(f)) fs.unlinkSync(f);
}
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
const sql = fs.readFileSync(SCHEMA, "utf8")
  .split("\n")
  .filter((l) => !/sqlite_sequence/.test(l))
  .join("\n");
db.exec(sql);
db.close();

console.log(`✅ schema 已套用：${DB_PATH}`);

// seed
require("./e2e-seed.js");
