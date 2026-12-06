# 晨光耳鼻喉科診所：預約系統（Node.js + PostgreSQL / Supabase 教學範例）

前端 `public/index.html` 透過 API 讀寫後端，預約資料存在 PostgreSQL 資料庫。
所有人連到同一台伺服器，名額就會真正累計、即時共用。

| 執行環境 | 資料庫 | 怎麼切換 |
|---|---|---|
| 本機（`npm start`） | PGlite（npm 套件內建的 PostgreSQL，資料在 `data/pgdata`） | 沒有設定 `POSTGRES_URL` 時自動使用 |
| Vercel 雲端 | Supabase（雲端 PostgreSQL） | 在 Vercel 連接 Supabase 後，自動取得 `POSTGRES_URL` |

> 本機與雲端都是 PostgreSQL，SQL 寫法一樣，不必安裝任何資料庫軟體。

> 網站內容（診所、醫師、地址、電話）皆為虛構的示意資料。
> 本網站僅提供預約與資訊參考，不取代醫師當面診斷。

## 環境需求

- Node.js **20.6 以上**（建議 22 LTS），不需要另外安裝資料庫軟體
- 檢查版本：`node -v`

## 啟動步驟

```bash
cd clinic-booking-supabase
npm install        # 只需要第一次，安裝 Express 與資料庫套件
npm start          # 啟動伺服器
```

看到下面訊息後，用瀏覽器開啟 http://localhost:3000

```
🏥 晨光耳鼻喉科診所 預約伺服器已啟動（Supabase 版）
   本機：      http://localhost:3000
   同網路裝置：http://192.168.x.x:3000
```

> ⚠ 不要直接雙擊 `public/index.html` 開啟，那樣連不到後端，畫面上方會出現紅色提示。

### 課堂多人示範

學生的手機或電腦和老師的電腦連同一個 Wi-Fi，開啟畫面上的「同網路裝置」網址即可一起預約。
每個人預約後，其他人的畫面最晚 15 秒內會自動更新名額。

如果連不進來，通常是電腦防火牆擋住了 3000 port，請允許 Node.js 通過防火牆。

## 常用指令

| 指令 | 說明 |
|---|---|
| `npm start` | 啟動伺服器 |
| `npm run dev` | 開發模式：修改 `server.js` 後自動重啟 |
| `npm run seed` | 重新產生未來 7 天的「示範病人」預約（真實預約不受影響） |
| `npm run reset` | 清空所有資料表並重建（所有預約都會消失） |
| `npm run cloud:reset` | 同上，但對象是 `.env` 裡設定的 Supabase 資料庫（進階） |

更換 port：`PORT=4000 npm start`（Windows PowerShell：`$env:PORT=4000; npm start`）

## 專案結構

```
clinic-booking-supabase/
├── server.js          API 路由、驗證、預約與取消邏輯（export default app 給 Vercel 用）
├── db.js              資料庫連線（本機 PGlite / 雲端 Supabase）、資料表、示範資料
├── vercel.json        Vercel 設定：函式執行區域設在東京（hnd1）
├── public/
│   └── index.html     前端網頁（HTML + CSS + JS）
├── data/
│   └── pgdata/        本機 PGlite 資料庫（自動建立，不會上傳到 GitHub）
└── package.json
```

## API 一覽

| 方法 | 路徑 | 說明 |
|---|---|---|
| GET | `/api/health` | 伺服器狀態 |
| GET | `/api/session-types` | 診次表 |
| GET | `/api/slots` | 未來 7 天的時段、已預約人數、狀態（不含個資） |
| POST | `/api/appointments` | 新增預約 |
| GET | `/api/appointments/:id` | 查詢自己的預約（標頭需帶 `X-Cancel-Token`） |
| DELETE | `/api/appointments/:id` | 取消自己的預約（標頭需帶 `X-Cancel-Token`） |

新增預約的請求內容：

```json
{
  "date": "2026-11-03",
  "sessionId": "evening",
  "name": "王小明",
  "nationalId": "A123456789",
  "phone": "0912345678",
  "symptomNote": "鼻塞兩週",
  "isChronicPrescription": false,
  "smsReminder": true,
  "followUpReminder": false
}
```

成功回應 `201`，內含 `id`、`queueNo`（看診號碼）、`cancelToken`（取消憑證）。
錯誤一律回傳 `{ "error": { "code", "message", "fields" } }`：

| 狀態碼 | code | 意思 |
|---|---|---|
| 400 | `VALIDATION` | 欄位格式錯誤，`fields` 會指出是哪一欄 |
| 400 | `INVALID_SLOT` | 日期或診次不開放預約 |
| 409 | `SLOT_FULL` | 已額滿 |
| 409 | `PERSON_LIMIT` | 同一個身分證字號 14 天內已有預約（`fields.nationalId` 有說明） |
| 403 | `TOO_LATE` | 看診前 2 小時內不能線上取消 |
| 404 | `NOT_FOUND` | 找不到預約，或取消憑證不符 |

## 課堂重點

1. **資料庫才是唯一的正確來源**：名額、狀態、看診號碼都由伺服器計算，前端只負責顯示。
2. **前後端都要驗證**：前端驗證讓使用者立刻知道錯在哪；後端驗證才算數，因為前端程式可以被修改或繞過。
3. **交易 + 上鎖防止超賣**：PostgreSQL 允許多人同時寫入，SQLite 版那條「單一 INSERT」在這裡擋不住超賣（實測名額 25 的時段被訂到 41 人）。`createAppointment()` 改成在交易裡先 `pg_advisory_xact_lock` 鎖住「這一天的這個診次」，再檢查名額、取號、寫入。實測 3 個伺服器同時接 20 筆預約，連續 5 回合都沒有超賣。
4. **Prepared statement 防 SQL Injection**：所有 SQL 都用 `$1`、`$2` 帶參數，不用字串拼接。
5. **個資最小化**：`/api/slots` 只回傳人數，不回傳姓名電話；瀏覽器的 localStorage 只存「收據」（預約編號 + 取消憑證 + 遮罩姓名）。
6. **取消憑證**：預約時伺服器產生一組隨機 `cancelToken`，只有拿著它的人能查詢或取消，別人猜預約編號也沒用。
7. **同一個人 14 天內限預約一筆**：用身分證字號認人（家人共用電話不會被誤擋）。交易裡先鎖「這個人」、再鎖「時段」，同一個人同時在兩支手機按預約也只會成功一筆。資料庫只存字號的 HMAC 雜湊值與遮罩（`A12****789`），不存原文。
8. **Row Level Security（RLS）**：Supabase 會把資料表自動開放給網頁 API。程式建表時開啟 RLS 且不設規則，代表只有伺服器能讀寫，外人拿到公開金鑰也讀不到病人電話。

## 用工具看資料庫

- 雲端：從 Vercel 專案的 Storage 分頁開啟 Supabase 主控台，用 **Table Editor** 看資料表，或在 **SQL Editor** 執行查詢
- 範例查詢：

```sql
-- 每個時段的已預約人數
SELECT date, session_id, COUNT(*) AS booked
FROM appointments
WHERE status = 'booked'
GROUP BY date, session_id
ORDER BY date;

-- 只看真實預約（排除示範資料）
SELECT id, date, session_id, queue_no, name, status, created_at
FROM appointments
WHERE NOT is_demo
ORDER BY id DESC;
```

## 環境變數

| 名稱 | 必要 | 說明 |
|---|---|---|
| `POSTGRES_URL` | 雲端必要 | 連接 Supabase 後由 Vercel 自動提供 |
| `ID_HASH_SECRET` | 建議 | 計算身分證字號雜湊值的密鑰，一串夠長的亂碼。沒設定時使用範例密鑰（教學可用）。**設定後不要再改**，否則舊預約會對不上 |

## 部署到 GitHub 與 Vercel

完整步驟請見教學文件。重點流程：

1. `git init` → `git add .` → `git commit` → 推送到 GitHub
2. Vercel 用 GitHub 帳號登入 → Add New → Project → 匯入這個 repository → Deploy
3. 第一次部署後網頁會顯示「尚未連接資料庫」→ 到專案的 **Storage** 分頁建立並連接 Supabase
4. **Deployments** → 最新一筆 → **Redeploy**，讓新的環境變數生效
5. 開啟 `https://你的專案.vercel.app/api/health`，看到 `"database":"postgres"` 就成功了

之後每次 `git push`，Vercel 都會自動重新部署。

> ⚠ Supabase 免費專案一週內沒有足夠的資料庫活動會被**暫停**。暫停後網站會連不到資料庫，
> 到 Supabase 主控台按 **Resume project** 即可恢復，資料會保留。

## 正式上線前還需要補的

這是教學範例，正式使用前至少還要：

- 診所人員後台（查看當日名單、手動取消），並加上登入驗證
- HTTPS、防止大量灌單的流量限制（rate limit）
- 真正發送簡訊提醒（串接簡訊服務商）
- 依《個人資料保護法》告知蒐集目的，並訂定資料保存期限
- 資料庫定期備份
