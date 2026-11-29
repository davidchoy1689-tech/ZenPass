/* admin-dark.js — 全後台深色切換（記住 zp_admin_theme，預設深色）*/
(function () {
  try {
    var t = localStorage.getItem("zp_admin_theme");
    if (t !== "light") document.documentElement.classList.add("zp-dark");
  } catch (e) {}
  function mount() {
    if (document.getElementById("zpDarkBtn")) return;
    var b = document.createElement("button");
    b.id = "zpDarkBtn";
    b.className = "zp-dark-toggle";
    b.type = "button";
    var sync = function () { b.textContent = document.documentElement.classList.contains("zp-dark") ? "☀️ 淺色" : "🌙 深色"; };
    sync();
    b.onclick = function () {
      var dark = document.documentElement.classList.toggle("zp-dark");
      try { localStorage.setItem("zp_admin_theme", dark ? "dark" : "light"); } catch (e) {}
      sync();
    };
    document.body.appendChild(b);
  }
  if (document.body) mount(); else document.addEventListener("DOMContentLoaded", mount);
})();
