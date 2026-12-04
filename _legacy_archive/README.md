# Legacy archive（2026-12-05）

此目錄只作歷史參考，**唔係 web root、唔會被 Nginx／Express serve**。

## 目錄
- `root-html/`：原專案根目錄 57 個舊 HTML；48 個有 `frontend-v2/` 同名現行頁，9 個屬舊工具／無現行對應。
- `frontend-v1/`：原 `frontend/` 整個舊版目錄（44 個 HTML、226 個檔案）；舊站 `/v1/` 已 410。

## 舊 URL 對齊
| 舊 URL | 現行 |
|---|---|
| `/partner-dashboard.html` | `/partner.html` |
| `/corporate-hr.html` | `/corporate-dashboard.html` |
| `/revenue.html` | `/admin-revenue.html` |
| `/crm.html` | `/admin-ops.html` |
| `/teammates.html` | `/family-members.html` |
| `/pos.html` | `/venue-reception.html` |
| `/admin`、`/admin/*` | `/admin.html` |
| 其餘舊／一次性工具頁 | `404`（由 `frontend-v2/404.html` 顯示） |

## 原則
- 唔直接刪除，保留 git 歷史與可回溯性。
- 現行 production web root：`frontend-v2/`。
- 舊 `/v1/` 直接存取維持 410。
- 若日後要還原單一頁，可由 `git log --follow` 找回原始版本。
