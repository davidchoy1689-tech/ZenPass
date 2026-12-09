#!/usr/bin/env node
/**
 * 我的預約：確認取消要送出 POST /bookings/:id/cancel。
 * 返回、點外面、Escape 唔可以取消。提示窗同「更多」對話框仍然關得返。
 *
 * 直接執行 my-bookings.html 入面嘅 bindDialog / uiConfirm / uiAlert / cancelBk。
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const file = path.join(__dirname, "../../frontend-v2/my-bookings.html");
const src = fs.readFileSync(file, "utf8");

let pass = 0;
let fail = 0;
const ok = (c, m, extra) => {
  if (c) { pass++; console.log("  ✅ " + m); }
  else { fail++; console.log("  ❌ " + m, extra == null ? "" : extra); }
};

function sliceBetween(from, to) {
  const a = src.indexOf(from);
  const b = src.indexOf(to);
  if (a < 0 || b < 0 || b <= a) throw new Error("搵唔到 " + from + " … " + to);
  return src.slice(a, b);
}

function parseButtons(html) {
  const buttons = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let m;
  while ((m = re.exec(html))) {
    const btn = {
      tag: "button",
      textContent: m[2].replace(/<[^>]+>/g, ""),
      dataset: {},
      onclick: null,
      isConnected: true,
      focus() {},
    };
    const dr = /data-([A-Za-z0-9_-]+)/g;
    let d;
    while ((d = dr.exec(m[1]))) btn.dataset[d[1]] = "";
    buttons.push(btn);
  }
  return buttons;
}

function createDocument() {
  const listeners = [];
  function makeEl(tag) {
    const el = {
      tag,
      className: "",
      isConnected: false,
      parent: null,
      children: [],
      _buttons: [],
      onclick: null,
      dataset: {},
      focus() {},
      remove() {
        el.isConnected = false;
        if (el.parent) el.parent.children = el.parent.children.filter((c) => c !== el);
      },
      appendChild(child) {
        child.parent = el;
        child.isConnected = true;
        el.children.push(child);
        return child;
      },
      querySelector(sel) {
        if (sel === "button") return el._buttons[0] || null;
        const attr = /^\[data-([^\]]+)\]$/.exec(sel);
        if (!attr) return null;
        return el._buttons.find((b) => Object.prototype.hasOwnProperty.call(b.dataset, attr[1])) || null;
      },
    };
    let html = "";
    Object.defineProperty(el, "innerHTML", {
      get() { return html; },
      set(v) {
        html = String(v);
        el._buttons = parseButtons(html);
      },
    });
    return el;
  }
  const body = makeEl("body");
  body.isConnected = true;
  return {
    body,
    createElement: (tag) => makeEl(tag),
    addEventListener(type, fn) { if (type === "keydown") listeners.push(fn); },
    removeEventListener(type, fn) {
      if (type !== "keydown") return;
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    },
    dispatchKey(key) {
      const e = { key, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      listeners.slice().forEach((fn) => fn(e));
      return e;
    },
    listenerCount() { return listeners.length; },
  };
}

function boot() {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    posts: [],
    loads: 0,
    toasts: [],
    all: [{
      id: "bk1",
      title: "晨操",
      start_time: "2099-01-01 02:00:00",
      venue_name: "公園",
      payment_type: "single",
      status: "confirmed",
    }],
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  sandbox.fmtTime = () => "1月1日 10:00";
  sandbox.uiToast = (msg) => { sandbox.toasts.push(msg); };
  sandbox.load = async () => { sandbox.loads++; };
  sandbox.api = {
    post: async (url, body) => {
      sandbox.posts.push({ url, body });
      return { ok: true, data: { message: "預約已取消" } };
    },
  };
  sandbox.document = createDocument();
  vm.createContext(sandbox);
  const dialogSrc = sliceBetween("function bindDialog", "function holdLeft");
  const cancelSrc = sliceBetween("window.cancelBk", "window.closeModal");
  vm.runInContext(dialogSrc + "\n" + cancelSrc, sandbox, { filename: "my-bookings.html" });
  return sandbox;
}

function overlay(sandbox) {
  return sandbox.document.body.children.filter((el) => el.isConnected).pop() || null;
}

async function settle() {
  await new Promise((r) => setTimeout(r, 60));
}

(async () => {
  console.log("\n🧪 我的預約取消對話框\n");

  ok(src.includes("function bindDialog") && src.includes("function uiConfirm") && src.includes("window.cancelBk"), "頁面有 bindDialog / uiConfirm / cancelBk");
  ok(/bindDialog\(o, done\)/.test(src), "提示窗用 bindDialog");
  ok(/bindDialog\(o, close\)/.test(src), "確認窗用 bindDialog");
  ok(/bindDialog\(o, \(\) => o\.remove\(\)\)/.test(src), "更多操作窗用 bindDialog");

  {
    const s = boot();
    const pending = s.cancelBk("bk1", 0);
    const box = overlay(s);
    ok(!!box, "撳取消後出現對話框");
    const yes = box && box.querySelector("[data-yes]");
    const no = box && box.querySelector("[data-no]");
    ok(yes && yes.textContent === "確認取消", "有確認取消按鈕", yes && yes.textContent);
    ok(no && no.textContent === "返回", "有返回按鈕", no && no.textContent);
    no.onclick();
    await pending;
    ok(s.posts.length === 0, "返回唔送取消請求");
    ok(s.loads === 0, "返回唔重新載入");
    ok(!overlay(s), "返回之後對話框關閉");
    await settle();
  }

  {
    const s = boot();
    const pending = s.cancelBk("bk1", 0);
    const box = overlay(s);
    box.onclick({ target: { tag: "dialog-panel" } });
    ok(s.posts.length === 0 && box.isConnected, "撳對話框入面唔會取消");
    box.onclick({ target: box });
    await pending;
    ok(s.posts.length === 0, "撳外面遮罩唔送取消請求");
    ok(!overlay(s), "遮罩關閉對話框");
    await settle();
  }

  {
    const s = boot();
    const pending = s.cancelBk("bk1", 0);
    const ev = s.document.dispatchKey("Escape");
    ok(ev.defaultPrevented, "Escape 會 preventDefault");
    await pending;
    ok(s.posts.length === 0, "Escape 唔送取消請求");
    ok(!overlay(s), "Escape 關閉確認窗");
    await settle();
  }

  {
    const s = boot();
    const pending = s.cancelBk("bk1", 0);
    const box = overlay(s);
    box.querySelector("[data-yes]").onclick();
    await pending;
    ok(s.posts.length === 1 && s.posts[0].url === "/bookings/bk1/cancel", "確認取消會 POST /bookings/:id/cancel", s.posts[0] && s.posts[0].url);
    ok(s.posts[0] && JSON.stringify(s.posts[0].body) === "{}", "取消請求 body 仍然係空物件");
    ok(s.loads === 1, "成功之後重新載入預約");
    ok(s.toasts[0] === "預約已取消", "成功之後有提示", s.toasts[0]);
    ok(!overlay(s), "確認之後對話框關閉");
    await settle();
  }

  {
    const s = boot();
    const pending = s.uiAlert("測試提示", "提示");
    const box = overlay(s);
    const know = box && box.querySelector("[data-ok]");
    ok(know && know.textContent === "知道", "提示窗有「知道」");
    know.onclick();
    ok(await pending === true, "知道會關閉提示窗");
    ok(!overlay(s), "提示窗已移除");
    const pending2 = s.uiAlert("再試", "提示");
    overlay(s).onclick({ target: overlay(s) });
    ok(await pending2 === true, "點外面都可以關閉提示窗");
    const pending3 = s.uiAlert("鍵盤", "提示");
    s.document.dispatchKey("Escape");
    ok(await pending3 === true, "Escape 可以關閉提示窗");
    ok(s.posts.length === 0, "提示窗唔會當成取消");
    await settle();
  }

  {
    const s = boot();
    const o = s.document.createElement("div");
    o.className = "modal-overlay";
    o.innerHTML = `<div class="modal bk2-dialog"><button type="button">關閉</button></div>`;
    s.document.body.appendChild(o);
    let removed = 0;
    const close = s.bindDialog(o, () => { removed++; o.remove(); });
    o.onclick = (e) => { if (e.target === o) close(); };
    s.document.dispatchKey("Escape");
    ok(removed === 1 && !o.isConnected, "更多操作：Escape 關閉視窗");
    ok(s.posts.length === 0, "更多操作 Escape 唔取消預約");

    const o2 = s.document.createElement("div");
    o2.innerHTML = `<div class="modal"><button type="button">關閉</button></div>`;
    s.document.body.appendChild(o2);
    const close2 = s.bindDialog(o2, () => o2.remove());
    o2.onclick = (e) => { if (e.target === o2) close2(); };
    o2.onclick({ target: o2 });
    ok(!o2.isConnected, "更多操作：點外面關閉視窗");
    close2(true);
    ok(s.posts.length === 0, "更多操作關閉唔會帶出取消請求");
    await settle();
  }

  console.log(`\n${fail === 0 ? "✅" : "❌"} 取消對話框：${pass} 通過，${fail} 失敗\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
