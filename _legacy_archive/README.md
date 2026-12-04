# Legacy archive（2026-12-05）

此目錄只作歷史參考，**唔係 web root、唔會被 Nginx／Express serve**。

## 目錄
- `root-html/`：原專案根目錄 57 個舊 HTML（全部已由 `frontend-v2/` 取代或屬一次性工具）。
- `frontend-v1/`：原 `frontend/` 整個舊版目錄（44 個 HTML 及舊 assets；舊站 `/v1/` 已 410）。

## 原則
- 唔直接刪除，保留 git 歷史與可回溯性。
- 現行 production web root：`frontend-v2/`。
- 舊 `/admin/*`：Nginx/Express 導向 `/admin.html`。
- 舊 `partner-dashboard.html`：Nginx 導向 `/partner.html`。
- 未對應的舊頁：Nginx fallback 回傳 404（由 `frontend-v2/404.html` 顯示）。
- 若日後要還原單一頁，可由 `git log --follow` 找回原始版本。
