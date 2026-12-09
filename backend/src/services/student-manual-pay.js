/**
 * 學員轉數快／PayMe 已暫停。
 * 舊單、參考編號、待核實列保留；呢度只拒絕新提交，唔刪資料、唔自動退款。
 */

const CODE = "FPS_PAYME_PAUSED";
const MESSAGE =
  "轉數快 FPS 同 PayMe 已暫停，學員請用信用卡付款。已提交嘅舊單仍然保留，唔會自動取消或退款。";

function pausedBody() {
  return { success: false, code: CODE, error: MESSAGE };
}

function rejectPaused(res) {
  return res.status(403).json(pausedBody());
}

module.exports = { CODE, MESSAGE, pausedBody, rejectPaused };
