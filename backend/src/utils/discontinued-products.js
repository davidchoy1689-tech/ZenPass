/**
 * 已停售的學生產品（通行證堂數、公開套餐、月費會籍）。
 * 歷史資料保留；新購買與新扣堂在入口拒絕。
 */

const CODE = "PRODUCT_DISCONTINUED";

const MESSAGES = {
  pass: "通行證已停售，不能再購買，新預約也不可以扣堂。請改用 Credits（堂費 ÷ 10，保留兩位小數）。",
  pack: "點數包同預設套餐已停售。請在增值頁輸入自訂金額，按購買價值 HK$10 = 1 Credit（保留兩位小數）入賬。",
  membership: "月費會籍已停售，不會再開通，也不會再送每月 Credits。請改用 Credits 自訂金額增值。",
  buddy: "二人同行 Buddy Pass 已停售。請改用 Credits。",
  generic: "此產品已停售。學生請用 Credits（自訂金額增值，1 Credit = HK$10，保留兩位小數）。",
};

function discontinuedBody(kind) {
  return { success: false, code: CODE, error: MESSAGES[kind] || MESSAGES.generic };
}

function refuseDiscontinued(res, kind) {
  return res.status(410).json(discontinuedBody(kind));
}

module.exports = { CODE, MESSAGES, discontinuedBody, refuseDiscontinued };
