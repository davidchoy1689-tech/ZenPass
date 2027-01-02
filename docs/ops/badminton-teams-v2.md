# 羽毛球組隊 v2（場主＝訂場開局的人）

> 分支：`feature/badminton-teams-v2`（由 PR #23 `cursor/badminton-team-sessions-3e6d` 開出）
> 未合併、未部署。所有金錢紀錄只新增流水，永不改舊 ledger。

## 角色

- **場主**：自己訂場開局的人（`venue_rentals.coach_id`），場地負責人，或者填了場外場地名稱的人。
  - 訂場人開局時，系統會核對租場時段是否覆蓋場次時間，並連結 `rental_id`。
  - 只有 ZenPass 羽毛球場地可以按合作場地開局（名稱／類別／設施含「羽毛球／badminton」；瑜伽／健身等會拒絕）。
  - 場外場地：請求冇 `venue_id`、有 `venue_name`（可加 `outside_venue: true`）。`venue_id` 留空，`venue_source = outside`。唔核實場外訂場，唔呼叫場地檔期檢查，亦唔會擋住其他 ZenPass 場地。同一場外名稱＋同一場號＋重疊時間先會互撞。有 `venue_id` 的請求仍然走合作場地／租場，唔會因為多填名稱而變成場外場地。
- **學員**：用 Credits 加入；可設定自己的 7 級程度。

## 規則

| 項目 | 規則 |
|---|---|
| 最低成局人數 | 開局時分開設定（2 至上限）；到截止時間夠數即成局，唔需要滿額 |
| 人數上限 | 2–16；滿額後可排候補 |
| 報名截止 | 開場前 5 分鐘至 24 小時；截止前退出全退 |
| 截止後退出 | 唔退款；可以「轉位」畀另一位用戶（對方付款、原用戶取回 Credits） |
| 候補 | 有人退出／轉位，系統自動補上並扣 Credits；Credits 不足會通知並跳過 |
| 程度 | 7 級：快樂、近初、初級、近初中、初中、初高、中級；可設定範圍。範圍內可直接用 Credits 加入；範圍外可向場主申請，申請時不扣款，場主批准後才按原價扣 Credits。拒絕不扣款。批准時若 Credits 不足，不會加入名單 |
| 再開一局 | 場主可複製現有場次，預填下一週同一星期幾、同一時間、球場、程度、人數、截止同 Credits。若原場次用 ZenPass 租場，下一週仍須有覆蓋該時段的租場；場外場地保留名稱同場號。仍走原有租場時段同球場撞期檢查 |
| 球場 | 場地可設 `courts`（JSON 陣列）；否則由設施文字推算；只佔用指定球場 |
| 點名 | 場主可標記出席／甩底；甩底計入個人紀錄 |
| 天氣 | 8 號風球／黑雨可一鍵取消全退；會先查天文台，讀不到或未有警告時可強制取消 |
| 賽果 | 場主或參加者記錄拍檔／對手／比分；要對手確認才計入 Elo |
| 爭議 | 對手可提出爭議，該場不計分 |
| 自動配對 | 按 Elo 及程度分隊，輪換拍檔，推送每人拍檔／對手／出場次序 |
| 建議 | 按個人程度及場次平均積分排序；賽果確認後推送下一場建議，並附積分差距 120 以內、已有確認賽果的拍檔（同一則通知、同一個建議區） |

## API

```
GET    /api/badminton-teams/open?date=YYYY-MM-DD&level=&venue_id=&venue=
GET    /api/badminton-teams/suggestions   （sessions + partners）
GET    /api/badminton-teams/joined
GET    /api/badminton-teams/mine
GET    /api/badminton-teams/courts?venue_id=
GET    /api/badminton-teams/earnings?month=YYYY-MM
POST   /api/badminton-teams
GET    /api/badminton-teams/:id/repeat-draft
POST   /api/badminton-teams/:id/repeat
POST   /api/badminton-teams/:id/join
POST   /api/badminton-teams/:id/request-join
POST   /api/badminton-teams/:id/join-requests/:requestId/approve
POST   /api/badminton-teams/:id/join-requests/:requestId/reject
POST   /api/badminton-teams/:id/leave
POST   /api/badminton-teams/:id/transfer
POST   /api/badminton-teams/:id/cancel
POST   /api/badminton-teams/:id/weather-cancel
POST   /api/badminton-teams/:id/attendance
POST   /api/badminton-teams/:id/auto-match
GET    /api/badminton-teams/:id/pairings
POST   /api/badminton-teams/:id/matches
GET    /api/badminton-teams/:id/matches
POST   /api/badminton-teams/matches/:matchId/confirm
POST   /api/badminton-teams/matches/:matchId/dispute
GET    /api/badminton-teams/leaderboard?venue_id=&level=&month=
GET    /api/badminton-teams/me/profile
PATCH  /api/badminton-teams/me/profile       { level }
GET    /api/badminton-teams/profile/:userId
GET    /api/badminton-teams/admin/earnings   (finance.payout.view)
POST   /api/badminton-teams/admin/earnings/:id/mark-paid (finance.payout.process)
```

## 金錢與結算

- 1 Credit = HK$10，2 位小數；扣款／退款經 `credit-ledger.applyCredits` 新增流水。
- 成局時（截止或開場）寫入 `badminton_team_earnings`：`gross = 人數 × 每人 Credits × 10`，平台佣金預設 15%（用場地 `commission_rate`，0–1 之間），`net` 為場主應收。
- **不會自動加錢包**。場主可在 `GET /earnings` 睇 pending；管理員用 admin endpoint 標記過數（寫 audit）。
- 場地負責人自己開的場次會計入現有 `venue-settlement.js` 月結（`team_session_count`）；月結標記過數時同步標記該月組隊應收為 paid，防止重複過數。
- 非場地負責人的訂場人：應收留在 `badminton_team_earnings`，由管理員另行過數（目前冇前端，API 已備）。

## 前端

- `frontend-v2/badminton-teams.html`：學員睇場次、加入／候補、退出、轉位、睇賽果、設定程度。程度不符可申請加入。招募中場次可按日期、程度、場地（包括場外場地名稱）篩選。
- `frontend-v2/badminton-organizer.html`：訂場人專用；由自己租場開局、點名、賽果、配對、天氣取消、應收。截止前顯示已加入人數、尚欠成局人數同候補人數，並可分享場次連結。場主可「再開一局」，並審批程度不符的加入申請。
- `frontend-v2/badminton-leaderboard.html`：排名榜、個人成績、積分變化。
- `frontend-v2/venue-dashboard.html`：場地負責人版管理（同一組功能）。
- `my.html` 加入口；`venue-rentals.html` 可填球場。

## 測試

```bash
cd backend && node tests/test-badminton-teams.js
node tests/test-venue-settlement.js
node tests/test-venue-availability.js
node tests/test-venue-rental-integrity.js
```

`test-badminton-teams.js` 覆蓋 67 項：權限、場地、最低人數、截止、候補、轉位、退款、點名、天氣、Elo、爭議、排名、自動配對、應收、月結、ledger 不變。

## 已知限制 / 未做

- 場外場地的訂場無法核實。系統只保存場主填的名稱同場號，唔會向康文署或任何外部系統查訂場。
- 場地租用目前仍以「整個場地」為單位；`venue_rentals.court` 已支援 API 及前端選填，但課堂 `class_schedules` 冇球場欄，課堂仍會擋整個場地。
- 轉位需要對方已有 ZenPass 帳戶及足夠 Credits（未做邀請付款連結）。
- 管理員「場主應收」暫只有 API，未加入 admin-ops 分頁。
- 未做 WhatsApp 範本批核；通知走現有 `notification-service`（未配置就只站內通知）。
- 截止前提醒：招募窗口夠長先發截止前 24 小時／2 小時提醒；窗口短過 2 小時（最短可到開場前 5 分鐘）只發一次中段進度提醒。同一場次同一類提醒只發一次，紀錄在 `badminton_team_reminders`。提醒唔改退款、出席或 Credits。
