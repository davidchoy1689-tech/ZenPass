# frontend-v2 — ZenPass UI 升級版（並行開發）

舊版 `frontend/` 已於 2026-12-05 移至 `_legacy_archive/frontend-v1/`，唔再對外 serve；現行 live 係 `frontend-v2/`。

## 預覽
- `https://zenpass.hk/v2/`（nginx alias → 呢個目錄）
- 頁面用**相對路徑**（`assets/v2.css`、`booking.html`），所以喺 `/v2/` 底下正常運作
- API 呼叫用絕對路徑 `/api/...`（同 origin，照 works）

## 一鍵切換（喺 VPS）
```bash
bash scripts/switch-frontend.sh status    # 睇而家 live 邊個版本
bash scripts/switch-frontend.sh promote   # 升級：live → v2
bash scripts/switch-frontend.sh rollback  # 回滾：live → v1
```
原理：nginx `root` 指向 symlink `/var/www/zenpass/frontend-active`。

## 進度
- [x] 設計系統 `assets/v2.css`（tokens + buttons/cards/chips/stepper/slots/bottom-nav）
- [x] `index.html`（首頁樣板）
- [x] `booking.html`（預約 3 步：選時段 → 確認 → 付款 + 15 分鐘倒數）
- [x] `class-detail.html`（課程詳情：hero/tabs/時間表/評價 + sticky CTA）
- [x] `my-bookings.html`（我的預約：即將/已完成/已取消 tabs）
- [x] `explore.html`（探索/課程列表）、`my.html`（帳戶中心 hub）
- [x] `wallet.html`、`membership.html`、`checkin.html`、`buy-credits.html`、
      `points.html`、`notifications.html`、`referral.html`、`profile.html`、`faq.html`、`login.html`
- [x] 全站互相連結（bottom-nav：主頁/探索/預約/我的）
- [ ] admin / partner-dashboard（參考 shadcn-admin / Mazer）
- [ ] 接真實 API（現時多為靜態 demo 數據）
- [ ] admin / partner-dashboard（參考 shadcn-admin / Mazer）
- [ ] 接真實 API（現時樣板多為靜態 demo 數據）
