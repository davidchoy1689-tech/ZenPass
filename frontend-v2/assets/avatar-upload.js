/* ZenPass — 頭像上載元件（2026-12-01）
 * 用法：
 *   <div id="avMount"></div>
 *   <script src="assets/avatar-upload.js?v=1"></script>
 *   const av = zpMountAvatar({ mount:"avMount", value:"/uploads/..jpg", onChange:(url)=>{} });
 *   av.getUrl()
 */
(function () {
  var CSS_ID = "zp-av-css";
  function injectCss() {
    if (document.getElementById(CSS_ID)) return;
    var st = document.createElement("style");
    st.id = CSS_ID;
    st.textContent = [
      ".zp-av{display:flex;gap:14px;align-items:center;flex-wrap:wrap}",
      ".zp-av-pic{width:88px;height:88px;border-radius:50%;overflow:hidden;background:linear-gradient(135deg,#f97316,#c2410c);display:grid;place-items:center;color:#fff;font-weight:900;font-size:30px;flex:0 0 auto;box-shadow:0 4px 14px rgba(0,0,0,.12)}",
      ".zp-av-pic img{width:100%;height:100%;object-fit:cover;display:block}",
      ".zp-av-btns{display:flex;gap:8px;flex-wrap:wrap}",
      ".zp-av-btn{min-height:40px;padding:0 14px;border-radius:10px;border:1px solid #e2e8f0;background:#fff;font:inherit;font-size:13px;font-weight:700;cursor:pointer}",
      ".zp-av-btn.primary{background:#0f766e;border-color:#0f766e;color:#fff}",
      ".zp-av-btn:disabled{opacity:.6}",
      ".zp-av-msg{font-size:12px;color:#64748b;width:100%}",
      ".zp-av-msg.bad{color:#b91c1c}",
    ].join("");
    document.head.appendChild(st);
  }

  function compress(file, maxDim, quality) {
    return new Promise(function (resolve, reject) {
      var img = new Image();
      var url = URL.createObjectURL(file);
      img.onload = function () {
        try {
          var w = img.width, h = img.height;
          var scale = Math.min(1, maxDim / Math.max(w, h));
          w = Math.round(w * scale); h = Math.round(h * scale);
          var c = document.createElement("canvas");
          c.width = w; c.height = h;
          c.getContext("2d").drawImage(img, 0, 0, w, h);
          c.toBlob(function (blob) {
            URL.revokeObjectURL(url);
            if (!blob) return reject(new Error("壓縮失敗"));
            resolve(new File([blob], "avatar.webp", { type: "image/webp" }));
          }, "image/webp", quality || 0.86);
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("圖片讀取失敗")); };
      img.src = url;
    });
  }

  window.zpMountAvatar = function (opts) {
    injectCss();
    var o = opts || {};
    var host = document.getElementById(o.mount);
    var url = o.value || "";
    var onChange = typeof o.onChange === "function" ? o.onChange : function () {};
    if (!host) return { getUrl: function () { return url; }, set: function () {} };

    host.innerHTML =
      '<div class="zp-av">' +
      '<div class="zp-av-pic" id="zpAvPic"></div>' +
      '<div class="zp-av-btns">' +
      '<button type="button" class="zp-av-btn primary" id="zpAvUp">📷 上載頭像</button>' +
      '<button type="button" class="zp-av-btn" id="zpAvRm">移除</button>' +
      "</div>" +
      '<input type="file" id="zpAvFile" accept="image/jpeg,image/png,image/webp" hidden />' +
      '<div class="zp-av-msg" id="zpAvMsg">JPG／PNG／WebP，≤5MB；系統自動壓縮成 512px。</div>' +
      "</div>";

    var pic = host.querySelector("#zpAvPic");
    var fileInput = host.querySelector("#zpAvFile");
    var btnUp = host.querySelector("#zpAvUp");
    var btnRm = host.querySelector("#zpAvRm");
    var msg = host.querySelector("#zpAvMsg");

    function paint() {
      if (url) {
        pic.innerHTML = '<img src="' + url.replace(/"/g, "&quot;") + '" alt="頭像">';
        btnRm.style.display = "";
      } else {
        pic.textContent = "🧑‍🏫";
        btnRm.style.display = "none";
      }
    }
    paint();

    btnUp.onclick = function () { fileInput.click(); };
    btnRm.onclick = function () {
      url = "";
      paint();
      onChange(url);
      msg.className = "zp-av-msg";
      msg.textContent = "已移除頭像（記得儲存）";
    };

    fileInput.onchange = async function (e) {
      var f = e.target.files && e.target.files[0];
      e.target.value = "";
      if (!f) return;
      if (!["image/jpeg", "image/png", "image/webp"].includes(f.type)) {
        msg.className = "zp-av-msg bad";
        msg.textContent = "只接受 JPG／PNG／WebP";
        return;
      }
      if (f.size > 5 * 1024 * 1024) {
        msg.className = "zp-av-msg bad";
        msg.textContent = "圖片超過 5MB，請先縮小";
        return;
      }
      btnUp.disabled = true;
      btnUp.textContent = "⏳ 上載中…";
      msg.className = "zp-av-msg";
      msg.textContent = "壓縮及上載中…";
      try {
        var small = await compress(f, 512, 0.86);
        var r = await window.api.upload([small]);
        var files = (r.data && r.data.files) || [];
        if (!r.ok || !files.length) {
          throw new Error((r.data && r.data.error) || "上載失敗");
        }
        url = files[0].url;
        paint();
        onChange(url);
        msg.textContent = "✅ 已上載（記得撳儲存）";
      } catch (err) {
        msg.className = "zp-av-msg bad";
        msg.textContent = err.message || "上載失敗";
      } finally {
        btnUp.disabled = false;
        btnUp.textContent = "📷 上載頭像";
      }
    };

    return {
      getUrl: function () { return url; },
      set: function (u) { url = u || ""; paint(); },
    };
  };
})();
