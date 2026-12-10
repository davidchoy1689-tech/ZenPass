/**
 * 場地加盟：文案對齊待批核、客人簽署寫入申請、管理員可睇審批資料。
 * 直接呼叫 service，唔使起伺服器，亦唔會改 partner.auto_approve。
 *
 * 運行：node backend/tests/test-partner-apply-agreement.js
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.JWT_SECRET = "partner-apply-agreement-test-secret-01";
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-partner-apply-" + Date.now() + ".db");
for (const k of [
  "LEAD_WEBHOOK_URL", "ADMIN_EMAIL", "WHATSAPP_CALLMEBOT_KEY", "WHATSAPP_CALLMEBOT_TO",
  "TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID", "SMTP_HOST", "SMTP_USER", "SMTP_PASS",
]) {
  delete process.env[k];
}

let fail = 0;
const ok = (c, m, extra) => {
  if (c) console.log("  ✅ " + m);
  else {
    fail++;
    console.log("  ❌ " + m + (extra != null ? " " + extra : ""));
  }
};

const root = path.join(__dirname, "..");
const web = path.join(root, "..", "frontend-v2");
const VERSION = "v2026.1_partner_b2b";

function agreement(name, title) {
  return {
    agreed: true,
    terms_version: VERSION,
    signed_name: name,
    signer_title: title,
    agreed_at: "2001-01-01T00:00:00.000Z",
    user_agent: "guest-test",
  };
}

console.log("🧪 場地申請文案 / 簽署 / 審批資料");

const page = fs.readFileSync(path.join(web, "partner-apply.html"), "utf8");
ok(!page.includes("登記即開通"), "申請頁唔再寫「登記即開通」");
ok(!page.includes("即時開通"), "申請頁唔再寫「即時開通」");
ok(page.includes("待管理員批核"), "申請頁寫明要等管理員批核");
ok(page.includes("body.partner_agreement = agreementRecord"), "申請仍然把簽署放進申請 body");
ok(page.includes('terms_version: "v2026.1_partner_b2b"'), "申請頁條款版本係 v2026.1_partner_b2b");
const applyIdx = page.indexOf('api.post("/partner/apply"');
const loginIdx = page.indexOf("api.isLoggedIn()");
ok(applyIdx > 0 && loginIdx > applyIdx, "先提交申請，登入先先打 agreements 接口");
ok(!page.includes("requireLogin("), "申請頁唔要求登入");

const admin = fs.readFileSync(path.join(web, "admin.html"), "utf8");
ok(admin.includes("function partnerReviewHtml"), "管理員有申請審批詳情");
for (const label of ["電話", "聯絡人", "地址", "地區", "簡介", "網站", "商戶編號", "保險聲明", "保單到期", "保單文件", "相片", "簽署人", "職銜", "條款版本", "同意時間"]) {
  ok(admin.includes(label), "審批詳情有「" + label + "」");
}
ok(admin.includes('data-pa="accept"') && admin.includes('data-pa="reject"'), "批准／拒絕按鈕仍然喺名單");
ok(admin.includes("data-pd="), "待審批可以打開詳情");

const route = fs.readFileSync(path.join(root, "src/routes/partner.js"), "utf8");
ok(/router\.post\("\/apply",\s*formLimiter,\s*optionalAuth/.test(route), "POST /partner/apply 仍然係 optionalAuth，唔強制登入");

const serviceSrc = fs.readFileSync(path.join(root, "src/services/partner-service.js"), "utf8");
ok(serviceSrc.includes("agreement_signed_name"), "申請寫入簽署人姓名");
ok(/insurance_declared \? 1 : 0, insurance_doc_url/.test(serviceSrc), "保險聲明仍然寫入");
ok(serviceSrc.includes("VALUES ('partner.auto_approve', '0')"), "auto_approve 預設仍然寫 0");
ok(!/partner\.auto_approve',\s*'1'/.test(serviceSrc), "唔會把 auto_approve 設成 1");

const updateDatabase = require(path.join(root, "src/config/update-db"));
const initDatabase = require(path.join(root, "src/config/init-db"));
updateDatabase();
initDatabase();
// update-db 嘅 bookings 欄位要等 init-db 建表之後先加得到
updateDatabase();
require(path.join(root, "src/services/migrate-schema")).runMigrations();

const { getDb } = require(path.join(root, "src/services/database"));
const partner = require(path.join(root, "src/services/partner-service"));
const db = getDb();

const guest = partner.applyPartner({
  body: {
    name: "觀塘瑜伽室",
    category: "瑜伽 / 伸展",
    district: "觀塘",
    contact_person: "陳大文",
    phone: "91234567",
    email: "guest-venue@example.com",
    address: "觀塘道 1 號",
    website: "https://venue.example.com",
    description: "有鏡同地墊",
    insurance_declared: true,
    insurance_expiry: "2027-06-01",
    insurance_doc_url: "/uploads/policy.pdf",
    photos: ["/uploads/a.jpg", "/uploads/b.jpg"],
    partner_agreement: agreement("陳大文", "場地董事"),
  },
});
ok(guest.status === 201 && guest.body.success && guest.body.status === "pending", "客人免登入申請係 pending", JSON.stringify(guest.body).slice(0, 180));
ok(guest.body.agreement && guest.body.agreement.signed_name === "陳大文", "回傳簽署人");
ok(guest.body.agreement && guest.body.agreement.signer_title === "場地董事", "回傳職銜");
ok(guest.body.agreement && guest.body.agreement.terms_version === VERSION, "回傳條款版本");
const agreedAt = guest.body.agreement && Date.parse(guest.body.agreement.agreed_at);
ok(Number.isFinite(agreedAt) && Math.abs(Date.now() - agreedAt) < 2 * 60 * 1000, "同意時間係伺服器收到申請嘅時間");

const row = db.prepare("SELECT * FROM partner_venues WHERE id = ?").get(guest.body.id);
ok(!!row && row.user_id == null, "客人申請冇 user_id");
ok(row && row.agreement_signed_name === "陳大文" && row.agreement_signer_title === "場地董事", "DB 有簽署人同職銜");
ok(row && row.agreement_terms_version === VERSION && row.agreement_agreed_at === guest.body.agreement.agreed_at, "DB 有版本同同意時間");
ok(row && row.phone === "91234567" && row.contact_person === "陳大文" && row.address === "觀塘道 1 號", "電話、聯絡人、地址有存");
ok(row && row.district === "觀塘" && row.description === "有鏡同地墊" && row.website === "https://venue.example.com", "地區、簡介、網站有存");
ok(row && row.insurance_declared === 1 && row.insurance_expiry === "2027-06-01" && row.insurance_doc_url === "/uploads/policy.pdf", "保險聲明、到期日、文件有存");
ok(row && row.photos_gallery && row.photos_gallery.includes("/uploads/b.jpg"), "相片有存");
ok(row && /^PT-\d+$/.test(row.partner_reference || ""), "有商戶編號", row && row.partner_reference);

const setting = db.prepare("SELECT value FROM platform_settings WHERE key = 'partner.auto_approve'").get();
ok(setting && setting.value === "0", "申請之後 auto_approve 仍然係 0", setting && setting.value);

const listed = partner.adminListApplications("pending");
const found = (listed.body || []).find((v) => v.id === guest.body.id);
ok(!!found && found.agreement && found.agreement.signed_name === "陳大文", "待審批名單帶簽署");
ok(found && found.phone === "91234567" && found.partner_reference === row.partner_reference, "待審批名單帶電話同編號");
ok(found && Array.isArray(found.photos) && found.photos.length === 2, "待審批名單帶相片");

const report = partner.adminRevenueReport(guest.body.id);
const venue = report.body && report.body.venue;
ok(report.status === 200 && venue && venue.phone === "91234567", "商戶詳情有電話");
ok(venue && venue.contact_person === "陳大文" && venue.address === "觀塘道 1 號" && venue.district === "觀塘", "商戶詳情有聯絡人、地址、地區");
ok(venue && venue.description === "有鏡同地墊" && venue.website === "https://venue.example.com", "商戶詳情有簡介同網站");
ok(venue && venue.insurance_declared === 1 && venue.insurance_expiry === "2027-06-01" && venue.insurance_doc_url === "/uploads/policy.pdf", "商戶詳情有保險資料");
ok(venue && venue.photos && venue.photos[0] === "/uploads/a.jpg", "商戶詳情有相片");
ok(venue && venue.partner_reference === row.partner_reference, "商戶詳情有商戶編號");
ok(venue && venue.agreement && venue.agreement.signer_title === "場地董事" && venue.agreement.terms_version === VERSION && venue.agreement.agreed_at, "商戶詳情有簽署");

const approved = partner.adminApprovePartner({ venue_id: guest.body.id, action: "accept" }, { id: "admin-1", email: "admin@test.com" });
ok(approved.status === 200 && approved.body.status === "active", "批准之後先變 active", JSON.stringify(approved.body).slice(0, 160));
const after = db.prepare("SELECT status, agreement_signed_name, agreement_signer_title, agreement_terms_version, agreement_agreed_at FROM partner_venues WHERE id = ?").get(guest.body.id);
ok(after && after.status === "active" && after.agreement_signed_name === "陳大文" && after.agreement_agreed_at === row.agreement_agreed_at, "批准唔會改簽署");

const lead = partner.applyPartner({
  body: { name: "短表單場地", category: "其他", phone: "61111111", email: "lead-venue@example.com" },
});
ok(lead.status === 201 && lead.body.status === "pending" && lead.body.agreement == null, "冇簽署嘅舊表單仍然可以申請，狀態 pending");

const bad = partner.applyPartner({
  body: {
    name: "缺簽署", category: "其他", phone: "62222222", email: "bad-sign@example.com",
    partner_agreement: { agreed: true, terms_version: VERSION, signed_name: "只有名" },
  },
});
ok(bad.status === 400, "簽署不完整會拒絕", bad.body && bad.body.error);
ok(!db.prepare("SELECT id FROM partner_venues WHERE email = ?").get("bad-sign@example.com"), "不完整簽署唔會入庫");

const wrong = partner.applyPartner({
  body: {
    name: "錯版本", category: "其他", phone: "63333333", email: "bad-ver@example.com",
    partner_agreement: { agreed: true, terms_version: "v0", signed_name: "某人", signer_title: "董事" },
  },
});
ok(wrong.status === 400, "條款版本不符會拒絕");

db.prepare("INSERT INTO users (id, name, email, password_hash) VALUES (?,?,?,?)").run(
  "user-owner-1", "林小美", "logged-in-venue@example.com", "x",
);
const logged = partner.applyPartner({
  user: { id: "user-owner-1", email: "logged-in-venue@example.com" },
  body: {
    name: "已登入場地", category: "健身室", phone: "64444444", email: "logged-in-venue@example.com",
    partner_agreement: agreement("林小美", "持牌教練"),
  },
});
const loggedRow = db.prepare("SELECT user_id, agreement_signed_name, status FROM partner_venues WHERE id = ?").get(logged.body && logged.body.id);
ok(logged.status === 201 && loggedRow && loggedRow.user_id === "user-owner-1" && loggedRow.agreement_signed_name === "林小美" && loggedRow.status === "pending", "已登入申請同樣寫入簽署，而且仍然 pending");

const rejectId = lead.body.id;
const rejected = partner.adminApprovePartner({ venue_id: rejectId, action: "reject" }, { id: "admin-1" });
ok(rejected.status === 200 && rejected.body.status === "rejected", "拒絕仍然係 rejected");

console.log(fail ? "❌ " + fail + " failed" : "✅ partner apply agreement tests passed");
if (fail) process.exit(1);
