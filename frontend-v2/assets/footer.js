/**
 * ZenPass 統一頁腳 footer.js (v3)
 * 由 DOMContentLoaded 自動注入，全站一致。
 * 用法：<script src="assets/footer.js?v=9" defer></script>（放 </body> 之前）
 * 可用 <body data-no-footer> 或頁面加 class="no-footer" 停用。
 *
 * v3（2026-12-04）：
 * - 移除深紫→橙漸變，改用品牌深綠實色（符合 UI 鐵律：唔用無理由漸變）
 * - 全部文字 ≥13px、連結觸控高度 ≥44px（長者可用）
 * - 聯絡資料可撳（WhatsApp / 電話 / 電郵 / 地圖）
 * - 社交圖示改為統一線性 SVG，棄用 emoji
 * - 新增 18 區地圖、運動項目、使用指南、家庭成員、場地租用、學校計劃等入口
 */
(function markImagesLoaded(){
  function mark(img){ try { img.classList.add("zp-loaded"); } catch(e){} }
  document.addEventListener("load", (e) => { if (e.target && e.target.tagName === "IMG") mark(e.target); }, true);
  document.addEventListener("DOMContentLoaded", () => {
    document.querySelectorAll("img").forEach((img) => { if (img.complete) mark(img); });
  });
})();

(function () {
  'use strict';

  var css =
    '.zp-footer{background:#064e3b;color:#fff;margin-top:32px;padding-bottom:calc(88px + env(safe-area-inset-bottom));border-top:3px solid #10b981}' +
    '@media(min-width:768px){.zp-footer{padding-bottom:calc(88px + env(safe-area-inset-bottom))}}' +
    '.zp-footer-inner{max-width:1040px;margin:0 auto;padding:36px 20px 8px}' +
    '.zp-footer-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 24px}' +
    '@media(min-width:860px){.zp-footer-grid{grid-template-columns:1.7fr 1fr 1fr 1fr 1.25fr;gap:28px}}' +
    '.zp-footer-brandcol{grid-column:1 / -1}' +
    '@media(min-width:860px){.zp-footer-brandcol{grid-column:auto}}' +
    '.zp-footer-brand{color:#fff;font-weight:800;font-size:17px;margin-bottom:10px;letter-spacing:.01em}' +
    '.zp-footer-desc{font-size:14px;line-height:1.75;color:rgba(255,255,255,.8)}' +
    '.zp-footer-addr{margin-top:10px;font-size:13px;line-height:1.6;color:rgba(255,255,255,.78)}' +
    '.zp-footer-addr .en{display:block;margin-top:2px;font-size:13px;line-height:1.55;color:rgba(255,255,255,.6)}' +
    '.zp-footer-title{color:rgba(255,255,255,.72);font-size:13px;font-weight:800;letter-spacing:.08em;margin:18px 0 6px}' +
    '@media(min-width:860px){.zp-footer-title{margin-top:0}}' +
    '.zp-footer ul{list-style:none;padding:0;margin:0}' +
    '.zp-footer li{margin:0;min-width:0;font-size:14px;color:rgba(255,255,255,.88)}' +
    '.zp-footer a.zp-link{color:rgba(255,255,255,.9);text-decoration:none;display:flex;align-items:center;min-height:44px;font-size:14px;line-height:1.4;overflow-wrap:anywhere}' +
    '.zp-footer a.zp-link:hover{color:#fff;text-decoration:underline;text-underline-offset:3px}' +
    '.zp-footer a.zp-link:focus-visible,.zp-footer-social a:focus-visible,.zp-contact a:focus-visible,.zp-legal-row a:focus-visible,.zp-back-top:focus-visible{outline:3px solid #fff;outline-offset:2px;border-radius:6px}' +
    '.zp-footer-social{display:flex;gap:10px;margin-top:14px}' +
    '.zp-footer-social a{width:44px;height:44px;display:flex;align-items:center;justify-content:center;border-radius:50%;background:rgba(255,255,255,.14);text-decoration:none;color:#fff;transition:transform .15s,background .15s}' +
    '.zp-footer-social a:hover{background:rgba(255,255,255,.24)}' +
    '.zp-footer-social a:active{transform:scale(.94)}' +
    '.zp-footer-social a.wa{background:#1faf55}' +
    '.zp-footer-social a.ig{background:#d6336c}' +
    '.zp-footer-social a.fb{background:#1877F2}' +
    '.zp-footer-social svg{display:block}' +
    '.zp-contact{display:grid;grid-template-columns:1fr;gap:4px;margin-top:2px}' +
    '.zp-contact a{display:flex;align-items:center;gap:7px;min-width:0;min-height:44px;overflow-wrap:anywhere;color:rgba(255,255,255,.9);text-decoration:none;font-size:13.5px}' +
    '.zp-contact a:hover{color:#fff;text-decoration:underline;text-underline-offset:3px}' +
    '.zp-contact svg{flex:0 0 auto;opacity:.9}' +
    '.zp-pay{margin-top:26px}' +
    '.zp-pay-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:6px}' +
    '.zp-pay-badge{display:inline-flex;border-radius:5px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.2);line-height:0}' +
    '.zp-pay-badge.zp-pay-card{display:none!important}' +
    '.zp-pay-badge.zp-pay-card.is-on{display:inline-flex!important}' +
    '.zp-pay-badge svg{display:block}' +
    '.zp-pay-note{font-size:13px;color:rgba(255,255,255,.72);margin-top:10px;letter-spacing:.01em;line-height:1.5}' +
    '.zp-footer-copy{border-top:1px solid rgba(255,255,255,.16);margin-top:22px;padding:16px 20px 24px;text-align:center;font-size:13px;color:rgba(255,255,255,.7)}' +
    '.zp-trust{display:inline-block;margin:2px 0 12px;padding:6px 14px;border-radius:999px;background:rgba(255,255,255,.12);color:rgba(255,255,255,.92);font-size:13px;font-weight:700;line-height:1.5}' +
    '.zp-micro-disclaimer{max-width:720px;margin:0 auto 8px;font-size:13px;line-height:1.65;color:rgba(255,255,255,.66);text-align:center}' +
    '.zp-legal-row{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:0 6px;font-size:13px;color:rgba(255,255,255,.72);line-height:1.7}' +
    '.zp-legal-row a{color:rgba(255,255,255,.82);text-decoration:none;display:inline-flex;align-items:center;min-height:44px;padding:0 2px}' +
    '.zp-legal-row a:hover{color:#fff;text-decoration:underline;text-underline-offset:3px}' +
    '.zp-dot{color:rgba(255,255,255,.3)}' +
    '.zp-back-top{position:fixed;right:16px;bottom:88px;width:44px;height:44px;border-radius:50%;background:#e55a2b;color:#fff;border:none;font-size:18px;cursor:pointer;box-shadow:0 2px 12px rgba(0,0,0,.25);z-index:800;opacity:0;transform:translateY(16px);transition:.3s;pointer-events:none}' +
    '.zp-back-top.on{opacity:1;transform:none;pointer-events:auto}';

  var icoWa = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.5L3 21l2-5.4A8.5 8.5 0 1 1 21 11.5z"/><path d="M8.5 9.5c.4 2.6 3.4 5.6 6 6l1.2-1.2-1.9-1.1-1 .7c-.8-.3-1.6-1.1-1.9-1.9l.7-1-1.1-1.9z" fill="currentColor" stroke="none"/></svg>';
  var icoIg = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.2" cy="6.8" r="1.1" fill="currentColor" stroke="none"/></svg>';
  var icoFb = '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M14 9h3V6h-3c-2.2 0-4 1.8-4 4v2H7v3h3v7h3v-7h3l1-3h-4v-2c0-.6.4-1 1-1z"/></svg>';
  var icoMail = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/></svg>';
  var icoTel = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 3h3l2 5-2.5 1.5a12 12 0 0 0 7 7L16 14l5 2v3a2 2 0 0 1-2 2A17 17 0 0 1 3 5a2 2 0 0 1 2-2z"/></svg>';
  var icoPin = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0z"/><circle cx="12" cy="10" r="2.6"/></svg>';
  var icoGlobe = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>';
  var icoWa2 = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 11.5a8.5 8.5 0 0 1-12.6 7.5L3 21l2-5.4A8.5 8.5 0 1 1 21 11.5z"/></svg>';

  var html =
    '<div class="zp-footer-inner">' +
      '<div class="zp-footer-grid">' +
        '<div class="zp-footer-brandcol">' +
          '<div class="zp-footer-brand">🧘 ZenPass 禪流</div>' +
          '<div class="zp-footer-desc">一個Pass，通行全城運動體驗。<br>由 香港康樂及體育有限公司 營運<br>專注新興運動推廣・運動連結社區</div>' +
          '<div class="zp-footer-addr">香港九龍觀塘鴻圖道 51 號 Two Sky Parc 28 樓 2806 室<span class="en">Units 2806, 28/F, Two Sky Parc, 51 Hung To Road, Kwun Tong, Kowloon, Hong Kong</span></div>' +
          '<div class="zp-footer-social">' +
            '<a class="wa" href="https://wa.me/85290335538" target="_blank" rel="noopener" title="WhatsApp 客服" aria-label="WhatsApp 客服">' + icoWa + '</a>' +
            '<a class="ig" href="https://www.instagram.com/zenpass_hk" target="_blank" rel="noopener" title="Instagram 專頁" aria-label="Instagram 專頁">' + icoIg + '</a>' +
            '<a class="fb" href="https://www.facebook.com/zenpass.hk" target="_blank" rel="noopener" title="Facebook 專頁" aria-label="Facebook 專頁">' + icoFb + '</a>' +
          '</div>' +
        '</div>' +
        '<div>' +
          '<div class="zp-footer-title">探索</div>' +
          '<ul>' +
            '<li><a class="zp-link" href="/explore.html">探索課程</a></li>' +
            '<li><a class="zp-link" href="/explore-map.html">18 區運動地圖</a></li>' +
            '<li><a class="zp-link" href="/sport.html">運動項目</a></li>' +
            '<li><a class="zp-link" href="/coaches.html">星級教練</a></li>' +
            '<li><a class="zp-link" href="/membership.html">會籍方案</a></li>' +
          '</ul>' +
        '</div>' +
        '<div>' +
          '<div class="zp-footer-title">支援</div>' +
          '<ul>' +
            '<li><a class="zp-link" href="/faq.html">常見問題</a></li>' +
            '<li><a class="zp-link" href="/guides.html">使用指南</a></li>' +
            '<li><a class="zp-link" href="/my-bookings.html">我的預約</a></li>' +
            '<li><a class="zp-link" href="/refund.html">取消及退款</a></li>' +
            '<li><a class="zp-link" href="/wallet.html">錢包</a></li>' +
            '<li><a class="zp-link" href="/family-members.html">家庭成員</a></li>' +
          '</ul>' +
        '</div>' +
        '<div class="zp-footer-col-partner">' +
          '<div class="zp-footer-title">合作</div>' +
          '<ul>' +
            '<li><a class="zp-link" href="/partner.html">教練／場地加盟</a></li>' +
            '<li><a class="zp-link" href="/coach-apply.html">申請成為教練</a></li>' +
            '<li><a class="zp-link" href="/partner-apply.html">場地登記（即開通）</a></li>' +
            '<li><a class="zp-link" href="/partner.html">場地合作</a></li>' +
            '<li><a class="zp-link" href="/corporate.html">企業／學校計劃</a></li>' +
          '</ul>' +
        '</div>' +
        '<div class="zp-footer-col-contact">' +
          '<div class="zp-footer-title"><a class="zp-link" href="/contact.html">聯絡我們</a></div>' +
          '<div class="zp-contact">' +
            '<a href="https://wa.me/85290335538" target="_blank" rel="noopener">' + icoWa2 + ' WhatsApp 9033 5538</a>' +
            '<a href="tel:+85223870724">' + icoTel + ' 2387 0724</a>' +
            '<a href="mailto:info@hklfcl.com">' + icoMail + ' info@hklfcl.com</a>' +
            '<a href="mailto:support@zenpass.hk">' + icoMail + ' support@zenpass.hk</a>' +
            '<a href="https://www.hklfcl.com" target="_blank" rel="noopener">' + icoGlobe + ' www.hklfcl.com</a>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="zp-pay">' +
        '<div class="zp-footer-title">課堂付款方式</div>' +
        '<div class="zp-pay-row">' +
          '<span class="zp-pay-badge zp-pay-card" data-pay-card="1"><svg viewBox="0 0 48 16" width="48" height="16" role="img" aria-label="Visa"><rect width="48" height="16" rx="3" fill="#fff"/><text x="24" y="11.7" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="9.5" font-weight="800" font-style="italic" fill="#1A1F71">VISA</text></svg></span>' +
          '<span class="zp-pay-badge zp-pay-card" data-pay-card="1"><svg viewBox="0 0 48 16" width="48" height="16" role="img" aria-label="Mastercard"><rect width="48" height="16" rx="3" fill="#fff"/><circle cx="20" cy="8" r="5.4" fill="#EB001B"/><circle cx="28" cy="8" r="5.4" fill="#F79E1B" fill-opacity=".9"/><text x="24" y="15.1" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="3.4" fill="#111">Mastercard</text></svg></span>' +
          '<span class="zp-pay-badge"><svg viewBox="0 0 48 16" width="48" height="16" role="img" aria-label="轉數快 FPS"><rect width="48" height="16" rx="3" fill="#E30613"/><text x="7" y="11" font-family="Arial,Helvetica,sans-serif" font-size="7.4" font-weight="800" fill="#fff">轉數快</text><text x="33" y="11" font-family="Arial,Helvetica,sans-serif" font-size="7.4" font-weight="800" fill="#fff">FPS</text></svg></span>' +
          '<span class="zp-pay-badge"><svg viewBox="0 0 48 16" width="48" height="16" role="img" aria-label="PayMe"><rect width="48" height="16" rx="3" fill="#E6007E"/><text x="24" y="11.2" text-anchor="middle" font-family="Arial,Helvetica,sans-serif" font-size="9" font-weight="800" fill="#fff">PayMe</text></svg></span>' +
        '</div>' +
        '<div class="zp-pay-note" data-pay-note>訪客課堂：轉數快 FPS、PayMe。信用卡（Visa／Mastercard）只在平台已開通 Stripe 時顯示。不設八達通或 AlipayHK 結帳。</div>' +
      '</div>' +
    '</div>' +
    '<div class="zp-footer-copy">' +
      '<span class="zp-trust">🇭🇰 香港康樂及體育有限公司 官方營運 · 「商界展關懷」企業</span>' +
      '<p class="zp-micro-disclaimer">ZenPass 禪流由香港康樂及體育有限公司（Hong Kong Leisure and Fitness Company Limited）營運。平台提供體適能活動技術預訂、SHA-256 數位存證及教練配對轉介服務；活動現場指導與民事安全由簽約專業教練及場地主理，平台核驗教練資質並為每堂留下可追溯紀錄。</p>' +
      '<div class="zp-legal-row">' +
        '<span>© ' + new Date().getFullYear() + ' 香港康樂及體育有限公司 版權所有</span>' +
        '<span class="zp-dot">·</span>' +
        '<span>一個Pass，通行全城運動體驗</span>' +
        '<span class="zp-dot">·</span>' +
        '<a href="/privacy.html">私隱政策</a>' +
        '<span class="zp-dot">·</span>' +
        '<a href="/terms.html">服務條款</a>' +
        '<span class="zp-dot">·</span>' +
        '<a href="/weather-policy.html">極端天氣安排</a>' +
      '</div>' +
    '</div>' +
    '<button class="zp-back-top" id="zpBackTop" aria-label="回到頂部">↑</button>';

  function inject() {
    if (document.querySelector('.zp-footer')) return;
    if (document.body && document.body.hasAttribute('data-no-footer')) return;
    var st = document.createElement('style');
    st.textContent = css;
    document.head.appendChild(st);
    var f = document.createElement('footer');
    f.className = 'zp-footer';
    f.innerHTML = html;
    document.body.appendChild(f);
    fetch('/api/guest/payment-methods', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || !d.methods || d.methods.card !== true) return;
        f.querySelectorAll('[data-pay-card]').forEach(function (el) { el.classList.add('is-on'); });
        var note = f.querySelector('[data-pay-note]');
        if (note) note.textContent = '課堂付款：轉數快 FPS、PayMe、信用卡（Visa／Mastercard）。不設八達通或 AlipayHK 結帳。';
      })
      .catch(function () {});
    var btn = document.getElementById('zpBackTop');
    if (btn) {
      window.addEventListener('scroll', function () {
        btn.classList.toggle('on', window.scrollY > 400);
      }, { passive: true });
      btn.addEventListener('click', function () { window.scrollTo({ top: 0, behavior: 'smooth' }); });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', inject);
  else inject();
})();
