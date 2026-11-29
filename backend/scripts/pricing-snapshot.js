#!/usr/bin/env node
/** 每日定價快照＋補結果（cron: 15 0 * * *） */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const { getDb } = require("../src/services/database");
const pe = require("../src/services/pricing-events");
const db = getDb();
const a = pe.snapshotUpcoming(db);
const b = pe.finalizeEnded(db);
console.log(JSON.stringify({ at: new Date().toISOString(), ...a, ...b, stats: pe.stats(db) }));
