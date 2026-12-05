#!/usr/bin/env node
/**
 * test-coach-hub-p0.js — 教練中心 P0-1 / P0-3 回歸
 *  - 「下一堂」必須最早未開始（有學生只做 badge，不影響排序）
 *  - 名冊抽屜：簽到／關閉 ≥44px、核銷碼放大、已到 X／Y
 */
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-hub.html"), "utf8");

let pass = 0, bad = 0;
const ok = (c, m, x) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))));

console.log("🧪 P0-1 下一堂＝最早未開始");
const m = src.match(/function pickNext\(list\) \{[\s\S]*?\n    \}/);
ok(!!m, "找到 pickNext()");
let pickNext = null;
try { pickNext = new Function("return (" + m[0] + ")")(); } catch (e) {}
ok(typeof pickNext === "function", "pickNext 可執行");
if (pickNext) {
  const list = [
    { id: "later-booked", start_time: "2026-12-12T02:30:00.000Z", booked: 1, status: "available" },
    { id: "earlier-empty", start_time: "2026-12-07T02:00:00.000Z", booked: 0, status: "available" },
    { id: "cancelled", start_time: "2026-12-06T02:00:00.000Z", booked: 5, status: "cancelled" },
  ];
  ok(pickNext(list).id === "earlier-empty", "有學生的後班不搶佔下一堂", pickNext(list).id);
  ok(pickNext([{ id: "x", start_time: "bad", status: "available" }, { id: "ok", start_time: "2026-12-09T00:00:00Z" }]).id === "ok", "無效時間排後");
  ok(pickNext([]) === null, "空列表回 null");
}
ok(!/Number\(x\.booked\) > 0 \? 50/.test(src), "不再用 booked 加權排序");
ok(src.includes("位已報</span>"), "有學生改用 badge 顯示");

console.log("\n🧪 P0-3 點名抽屜");
ok(/\.tog\{[^}]*min-height:44px/.test(src), "簽到類按鈕 ≥44px");
ok(/\.stl \.x\{[^}]*width:44px;height:44px/.test(src), "結算彈窗關閉 ≥44px");
ok(/\.stu \.code\{font-size:16px/.test(src), "核銷碼 16px");
ok(src.includes("核銷碼 <span class=\"code\">"), "名冊使用放大核銷碼");
ok(src.includes("已到 <b style=\"color:#34d399\" id=\"rDone\">"), "顯示已到 X／Y");
ok(src.includes("/attend\", { checkin_method: \"coach\" }"), "簽到 API 未改");

console.log(`\n${bad === 0 ? "✅" : "❌"} P0-1/P0-3：${pass} 通過，${bad} 失敗`);
process.exit(bad ? 1 : 0);
