/* 教練課前提醒設定（#6）
 * - 開關：Push 通知（站內通知永遠保留作營運紀錄）
 * - 瀏覽器訂閱：Notification.requestPermission → SW → /api/push/subscribe
 */
(function () {
  "use strict";

  var card = document.getElementById("reminderCard");
  if (!card) return;
  var toggle = document.getElementById("reminderToggle");
  var enableBtn = document.getElementById("reminderEnable");
  var subText = document.getElementById("reminderSub");
  var state = { push_enabled: true, subscription_count: 0 };
  var started = false;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function toast(msg) {
    var t = document.createElement("div");
    t.className = "toast4";
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () {
      t.remove();
    }, 2400);
  }

  function render() {
    toggle.classList.toggle("on", !!state.push_enabled);
    toggle.setAttribute("aria-pressed", state.push_enabled ? "true" : "false");
    toggle.textContent = state.push_enabled ? "開啟" : "關閉";

    var perm = typeof Notification !== "undefined" ? Notification.permission : "unsupported";
    if (state.subscription_count > 0 && perm === "granted") {
      enableBtn.textContent = "✅ 已開啟（" + state.subscription_count + " 部裝置）";
      enableBtn.disabled = true;
    } else if (perm === "unsupported") {
      enableBtn.textContent = "此瀏覽器不支援通知";
      enableBtn.disabled = true;
    } else if (perm === "denied") {
      enableBtn.textContent = "瀏覽器已封鎖通知（請去設定開啟）";
      enableBtn.disabled = false;
    } else {
      enableBtn.textContent = "開啟瀏覽器通知";
      enableBtn.disabled = false;
    }

    subText.textContent = state.push_enabled
      ? "開課前 1 日／1 小時通知你（只計有學生嘅班）"
      : "Push 已關閉；站內通知仍會保留紀錄";
  }

  async function load() {
    try {
      var r = await api.get("/coach/reminder-settings");
      if (r && r.ok && r.data) {
        state.push_enabled = r.data.push_enabled !== false;
        state.subscription_count = Number(r.data.subscription_count || 0);
      }
    } catch (e) {}
    card.hidden = false;
    render();
  }

  function urlBase64ToUint8Array(base64String) {
    var padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    var raw = atob(base64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  async function enablePush() {
    if (!("Notification" in window) || !("PushManager" in window)) {
      toast("此瀏覽器不支援通知");
      return;
    }
    if (Notification.permission === "denied") {
      toast("瀏覽器已封鎖通知，請去瀏覽器設定開啟");
      return;
    }
    var perm = await Notification.requestPermission();
    if (perm !== "granted") {
      toast("未取得通知權限");
      render();
      return;
    }
    try {
      var keyRes = await api.get("/push/vapid-public-key");
      var key = keyRes && keyRes.data && keyRes.data.key;
      if (!key) {
        toast("Push 未配置（VAPID）");
        return;
      }
      var reg = await navigator.serviceWorker.register("/sw.js");
      await navigator.serviceWorker.ready;
      var sub = await reg.pushManager.getSubscription();
      if (!sub) {
        sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(key),
        });
      }
      var saved = await api.post("/push/subscribe", {
        subscription: sub.toJSON(),
        userAgent: navigator.userAgent,
      });
      if (!saved || !saved.ok) throw new Error((saved && saved.data && saved.data.error) || "訂閱失敗");
      toast("✅ 已開啟瀏覽器通知");
      await load();
    } catch (e) {
      console.error("[coach-reminders] subscribe:", e);
      toast("訂閱失敗，請再試一次");
    }
  }

  toggle.addEventListener("click", async function () {
    var next = !state.push_enabled;
    state.push_enabled = next;
    render();
    try {
      var r = await api.put("/coach/reminder-settings", { push_enabled: next });
      if (!r || !r.ok) throw new Error("save failed");
      toast(next ? "🔔 已開啟課前提醒" : "🔕 已關閉 Push 提醒");
    } catch (e) {
      state.push_enabled = !next;
      render();
      toast("儲存失敗，請再試");
    }
  });

  enableBtn.addEventListener("click", enablePush);

  // 等教練身分載入完成（app 由 guard script 控制 hidden）
  var tries = 0;
  var timer = setInterval(function () {
    var app = document.getElementById("app");
    if (!app || !app.hidden) {
      clearInterval(timer);
      if (started) return;
      started = true;
      if (!api.getUser()) {
        card.hidden = true; // 示範／未登入模式唔顯示
        return;
      }
      load();
    } else if (++tries > 40) {
      clearInterval(timer);
    }
  }, 500);
})();
