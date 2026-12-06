// =========================================================
// server.js：診所預約 API（Express + PostgreSQL / Supabase）
//
// 本機：npm start 會啟動伺服器（app.listen）
// Vercel：偵測到 server.js 匯入 express，自動把整個 app 變成一個 Vercel Function
//         （所以最後要 export default app；public/ 資料夾由 Vercel 的 CDN 提供）
//
// API 一覽
//   GET    /api/health              伺服器與資料庫狀態
//   GET    /api/session-types       診次表
//   GET    /api/slots               未來 7 天的時段與名額（不含任何個資）
//   POST   /api/appointments        新增預約
//   GET    /api/appointments/:id    查詢自己的預約（需 X-Cancel-Token）
//   DELETE /api/appointments/:id    取消自己的預約（需 X-Cancel-Token）
// =========================================================
import express from "express";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDb, listSessionTypes, todayISO, addDays, weekdayOf, taipeiTimeMs, ConfigError,
  BOOKING_WINDOW_DAYS, CANCEL_DEADLINE_HOURS, IS_REMOTE
} from "./db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ---------- 共用工具 ---------- */
class ApiError extends Error {
  constructor(status, code, message, fields) {
    super(message);
    this.status = status;   // HTTP 狀態碼
    this.code = code;       // 給程式判斷用的代碼
    this.fields = fields;   // 欄位錯誤：{ phone: "格式錯誤" }
  }
}

/** 名額狀態：和前端顯示規則一致，但「以伺服器算的為準」 */
function slotStatus(booked, capacity) {
  if (booked >= capacity) return "額滿";
  if ((capacity - booked) / capacity < 0.3) return "接近額滿";
  return "可預約";
}

/** 診次設定很少變動，同一個執行個體只讀一次 */
let sessionTypesCache = null;
async function getSessionTypes() {
  if (!sessionTypesCache) sessionTypesCache = await listSessionTypes(await getDb());
  return sessionTypesCache;
}

/** 可預約的日期，以及每天開放的診次（今天已結束的診次不列出） */
async function bookableSessions() {
  const sessionTypes = await getSessionTypes();
  const today = todayISO();
  const now = Date.now();
  const days = [];
  for (let i = 0; i < BOOKING_WINDOW_DAYS; i++) {
    const date = addDays(today, i);
    const weekday = weekdayOf(date);
    const sessions = sessionTypes.filter(s => s.weekdays.includes(weekday) && taipeiTimeMs(date, s.end) > now);
    days.push({ date, weekday, sessions });
  }
  return days;
}

async function getSlots() {
  const db = await getDb();
  const days = await bookableSessions();
  const from = days[0].date, to = days[days.length - 1].date;
  // PostgreSQL 的參數寫成 $1、$2…（prepared statement），防止 SQL Injection
  const r = await db.query(
    `SELECT date, session_id, COUNT(*)::int AS booked FROM appointments
     WHERE status = 'booked' AND date BETWEEN $1 AND $2
     GROUP BY date, session_id`,
    [from, to]
  );
  const counts = new Map(r.rows.map(row => [`${row.date}|${row.session_id}`, row.booked]));
  const slots = [];
  for (const d of days) {
    for (const s of d.sessions) {
      const booked = Math.min(s.capacity, counts.get(`${d.date}|${s.id}`) || 0);
      slots.push({
        date: d.date, sessionId: s.id, period: s.name, category: s.category,
        start: s.start, end: s.end, capacity: s.capacity,
        booked, remaining: s.capacity - booked, status: slotStatus(booked, s.capacity)
      });
    }
  }
  return { today: from, days: days.map(({ date, weekday }) => ({ date, weekday })), slots };
}

/* ---------- 身分證字號 ---------- */

/** 同一個人（同一個身分證字號）的兩筆預約，看診日期要相隔滿 14 天 */
const LIMIT_DAYS = 14;

/** 身分證字號／新式居留證號檢查：格式 + 檢查碼
 *  第 1 碼英文字母、第 2 碼 1/2（身分證）或 8/9（新式居留證）、最後 1 碼是檢查碼 */
function isValidTwId(id) {
  if (!/^[A-Z][1289]\d{8}$/.test(id)) return false;
  const letterCode = "ABCDEFGHJKLMNPQRSTUVXYWZIO".indexOf(id[0]) + 10;   // A=10 … I=34、O=35
  const weights = [8, 7, 6, 5, 4, 3, 2, 1, 1];
  let sum = Math.floor(letterCode / 10) + (letterCode % 10) * 9;
  for (let i = 0; i < 9; i++) sum += Number(id[i + 1]) * weights[i];
  return sum % 10 === 0;
}

/** 身分證字號不存原文，只存「加了密鑰的雜湊值」（HMAC-SHA256）。
 *  同一個字號一定算出同一個值，可以用來比對是不是同一個人；
 *  但沒有密鑰的人，就算拿到整個資料庫，也無法一個一個猜出原本的字號。
 *  正式上線請在 Vercel 的 Environment Variables 設定 ID_HASH_SECRET（一串夠長的亂碼），
 *  而且設定後就不要再改，否則舊資料會對不上。 */
const ID_HASH_SECRET = process.env.ID_HASH_SECRET || "clinic-demo-change-me";
if (!process.env.ID_HASH_SECRET) {
  console.warn("⚠ 未設定 ID_HASH_SECRET，暫時使用範例密鑰（教學可用，正式上線請設定）");
}
function hashNationalId(id) {
  return crypto.createHmac("sha256", ID_HASH_SECRET).update(id).digest("hex");
}
/** A123456789 → A12****789 */
function maskNationalId(id) {
  return id.slice(0, 3) + "****" + id.slice(-3);
}

/** 2026-12-01 → 12/1（週二） */
function dateLabel(iso) {
  return `${Number(iso.slice(5, 7))}/${Number(iso.slice(8, 10))}（週${"日一二三四五六"[weekdayOf(iso)]}）`;
}

/** 伺服器端驗證：前端驗證可以被繞過，所以後端一定要再檢查一次 */
async function validateBooking(body = {}) {
  const fields = {};
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const nationalId = typeof body.nationalId === "string" ? body.nationalId.replace(/\s/g, "").toUpperCase() : "";
  const phone = typeof body.phone === "string" ? body.phone.replace(/[\s-]/g, "") : "";
  const symptomNote = typeof body.symptomNote === "string" ? body.symptomNote.trim() : "";
  const chronic = body.isChronicPrescription;

  if (!name) fields.name = "請填寫姓名";
  else if ([...name].length > 20) fields.name = "姓名最多 20 字";
  if (!nationalId) fields.nationalId = "請填寫身分證字號";
  else if (!isValidTwId(nationalId)) fields.nationalId = "身分證字號格式或檢查碼不正確";
  if (!(/^09\d{8}$/.test(phone) || /^0\d{1,2}\d{6,8}$/.test(phone))) fields.phone = "請輸入有效的手機或市話號碼";
  if ([...symptomNote].length > 200) fields.symptomNote = "症狀備註最多 200 字";
  if (![true, false, "true", "false"].includes(chronic)) fields.isChronicPrescription = "請選擇是否領取慢箋";

  if (Object.keys(fields).length) throw new ApiError(400, "VALIDATION", "資料格式不正確", fields);

  const day = (await bookableSessions()).find(d => d.date === body.date);
  const session = day && day.sessions.find(s => s.id === body.sessionId);
  if (!session) throw new ApiError(400, "INVALID_SLOT", "此時段不開放預約，請重新選擇");

  return {
    date: body.date, session, name, phone, symptomNote,
    nationalIdHash: hashNationalId(nationalId),
    nationalIdMasked: maskNationalId(nationalId),
    isChronicPrescription: chronic === true || chronic === "true",
    smsReminder: body.smsReminder !== false,
    followUpReminder: body.followUpReminder === true
  };
}

/** 新增預約：在「交易（transaction）」裡先上鎖，再「檢查本人 14 天限制 → 檢查名額 → 取號 → 寫入」
 *
 *  為什麼要上鎖？PostgreSQL 允許多人同時寫入。不上鎖時，20 個人同時送出，
 *  可能每個人都讀到「還剩 4 個名額」，結果全部寫進去。
 *  pg_advisory_xact_lock 會讓搶同一把鎖的請求排隊一個一個處理，交易結束（COMMIT 或 ROLLBACK）時自動解鎖。
 *  這裡上兩把鎖：
 *    ① 這個人：同一個人同時在兩個分頁、兩支手機各按一次預約，也只會成功一筆
 *    ② 這一天的這個診次：不會超賣
 *  每個請求都「先鎖人、再鎖時段」，順序固定，就不會互相卡住（deadlock）。 */
async function createAppointment(input) {
  const db = await getDb();
  const { date, session } = input;
  const cancelToken = crypto.randomBytes(16).toString("hex");

  const created = await db.transaction(async tx => {
    // 1. 上鎖：先鎖「這個人」，再鎖「這一天的這個診次」
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`person|${input.nationalIdHash}`]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${date}|${session.id}`]);

    // 2. 同一個人前後 14 天內不能有其他預約（已看診、未取消的也算）
    const conflict = await tx.query(
      `SELECT date, session_id FROM appointments
       WHERE national_id_hash = $1 AND status = 'booked' AND date BETWEEN $2 AND $3
       ORDER BY date LIMIT 1`,
      [input.nationalIdHash, addDays(date, -(LIMIT_DAYS - 1)), addDays(date, LIMIT_DAYS - 1)]
    );
    if (conflict.rows.length) {
      const c = conflict.rows[0];
      const period = (await getSessionTypes()).find(s => s.id === c.session_id)?.name || "";
      const isPast = c.date < todayISO();
      const message = `此身分證字號已預約 ${dateLabel(c.date)}${period}，每人 ${LIMIT_DAYS} 天內限預約一筆。` +
        (isPast ? "請於上次看診滿 14 天後再預約。" : "如需改時間，請先取消原預約。");
      throw new ApiError(409, "PERSON_LIMIT", message, { nationalId: message });
    }

    // 3. 檢查名額（上鎖後讀到的人數一定是最新的）
    const count = await tx.query(
      "SELECT COUNT(*)::int AS n FROM appointments WHERE date = $1 AND session_id = $2 AND status = 'booked'",
      [date, session.id]
    );
    const booked = count.rows[0].n;
    if (booked >= session.capacity) throw new ApiError(409, "SLOT_FULL", "此時段已額滿，請改選其他時段");

    // （原本的「同一支電話不能重複預約同一時段」已拿掉：改用身分證字號認人，
    //   家人共用一支電話、幫小孩預約同一時段時才不會被誤擋）

    // 4. 取號 + 寫入
    const inserted = await tx.query(
      `INSERT INTO appointments
         (date, session_id, queue_no, name, phone, symptom_note,
          is_chronic_prescription, sms_reminder, follow_up_reminder, cancel_token,
          national_id_hash, national_id_masked)
       VALUES ($1, $2,
               (SELECT COALESCE(MAX(queue_no), 0) + 1 FROM appointments WHERE date = $1 AND session_id = $2),
               $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING id, queue_no`,
      [date, session.id, input.name, input.phone, input.symptomNote,
       input.isChronicPrescription, input.smsReminder, input.followUpReminder, cancelToken,
       input.nationalIdHash, input.nationalIdMasked]
    );
    return { row: inserted.rows[0], booked: booked + 1 };
  });   // ← 這裡 COMMIT，鎖自動釋放；中途丟出錯誤則 ROLLBACK

  return {
    id: Number(created.row.id),
    cancelToken,                              // 只在這次回應給預約者本人
    queueNo: Number(created.row.queue_no),
    date, sessionId: session.id, period: session.name, start: session.start, end: session.end,
    slot: { booked: created.booked, capacity: session.capacity, status: slotStatus(created.booked, session.capacity) }
  };
}

/** 用 id + cancelToken 找到「自己的」預約 */
async function findOwnAppointment(req) {
  const db = await getDb();
  const id = Number(req.params.id);
  const token = String(req.get("X-Cancel-Token") || "");
  const r = Number.isSafeInteger(id) && id > 0
    ? await db.query("SELECT * FROM appointments WHERE id = $1", [id])
    : { rows: [] };
  const row = r.rows[0];
  // 找不到或 token 不符都回 404，不透露「這個編號存在」
  if (!row || row.is_demo) throw new ApiError(404, "NOT_FOUND", "找不到這筆預約");
  const a = Buffer.from(String(row.cancel_token)), b = Buffer.from(token);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new ApiError(404, "NOT_FOUND", "找不到這筆預約");
  return row;
}

async function publicAppointment(row) {
  const s = (await getSessionTypes()).find(t => t.id === row.session_id);
  return {
    id: Number(row.id), date: row.date, sessionId: row.session_id, period: s?.name, start: s?.start, end: s?.end,
    queueNo: Number(row.queue_no), status: row.status
  };
}

/* ---------- Express 設定 ---------- */
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "10kb" }));
// 本機用 express.static 提供網頁；Vercel 會忽略這行，改由 CDN 直接提供 public/ 資料夾
app.use(express.static(path.join(__dirname, "public")));

// API 回應不要被瀏覽器快取，名額才會是最新的
app.use("/api", (req, res, next) => { res.set("Cache-Control", "no-store"); next(); });

app.get("/api/health", async (req, res) => {
  await getDb();   // 順便確認資料庫連得上
  res.json({
    ok: true,
    database: IS_REMOTE ? "postgres" : "local-pglite",
    runtime: process.env.VERCEL ? "vercel" : "local",
    today: todayISO(),
    time: new Date().toISOString()
  });
});

app.get("/api/session-types", async (req, res) => {
  res.json({ sessionTypes: await getSessionTypes() });
});

app.get("/api/slots", async (req, res) => {
  res.json(await getSlots());
});

app.post("/api/appointments", async (req, res) => {
  const input = await validateBooking(req.body);
  const result = await createAppointment(input);
  console.log(`[預約] ${result.date} ${result.period} 第 ${result.queueNo} 號（${result.slot.booked}/${result.slot.capacity}）`);
  res.status(201).json(result);
});

app.get("/api/appointments/:id", async (req, res) => {
  res.json(await publicAppointment(await findOwnAppointment(req)));
});

app.delete("/api/appointments/:id", async (req, res) => {
  const row = await findOwnAppointment(req);
  if (row.status === "cancelled") throw new ApiError(409, "ALREADY_CANCELLED", "這筆預約已經取消過了");

  const session = (await getSessionTypes()).find(s => s.id === row.session_id);
  const deadline = taipeiTimeMs(row.date, session.start) - CANCEL_DEADLINE_HOURS * 3600 * 1000;
  if (Date.now() > deadline) {
    throw new ApiError(403, "TOO_LATE", `看診前 ${CANCEL_DEADLINE_HOURS} 小時內無法線上取消，請來電診所`);
  }

  const db = await getDb();
  await db.query(
    "UPDATE appointments SET status = 'cancelled', cancelled_at = now() WHERE id = $1 AND status = 'booked'",
    [row.id]
  );
  console.log(`[取消] ${row.date} ${session.name} 第 ${row.queue_no} 號`);
  res.json({ ...(await publicAppointment(row)), status: "cancelled" });
});

// 不存在的 API
app.use("/api", (req, res) => {
  res.status(404).json({ error: { code: "NOT_FOUND", message: "沒有這個 API" } });
});

// 統一錯誤處理：回傳 { error: { code, message, fields } }
// （Express 5 會自動把 async 函式丟出的錯誤交到這裡）
app.use((err, req, res, next) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, fields: err.fields } });
  }
  if (err instanceof ConfigError) {
    console.error(err.message);
    return res.status(503).json({ error: { code: "DB_NOT_CONFIGURED", message: err.message } });
  }
  if (err.type === "entity.parse.failed") {
    return res.status(400).json({ error: { code: "BAD_JSON", message: "JSON 格式錯誤" } });
  }
  // 連不上資料庫（最常見：Supabase 免費專案一週沒人用被暫停）
  if (["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNRESET", "EAI_AGAIN"].includes(err.code) ||
      /Tenant or user not found|connection terminated|timeout exceeded|getaddrinfo/i.test(err.message || "")) {
    console.error("資料庫連線失敗：", err.message);
    return res.status(503).json({ error: { code: "DB_UNAVAILABLE",
      message: "暫時連不到資料庫。若使用 Supabase 免費方案，專案可能因一週沒有使用而暫停，請到 Supabase 主控台按 Resume project。" } });
  }
  console.error(err);
  res.status(500).json({ error: { code: "SERVER_ERROR", message: "伺服器發生錯誤，請稍後再試" } });
});

/* ---------- 本機啟動（在 Vercel 上不會執行） ---------- */
if (!process.env.VERCEL) {
  const PORT = Number(process.env.PORT) || 3000;
  const HOST = process.env.HOST || "0.0.0.0";   // 0.0.0.0：同一個 Wi-Fi 的手機也能連進來

  // 先連一次資料庫，有錯誤就在終端機直接看到
  getDb().then(db => {
    const server = app.listen(PORT, HOST, () => {
      console.log("\n🏥 晨光耳鼻喉科診所 預約伺服器已啟動（Supabase 版）");
      console.log(`   本機：      http://localhost:${PORT}`);
      for (const nets of Object.values(os.networkInterfaces())) {
        for (const n of nets || []) {
          if (n.family === "IPv4" && !n.internal) console.log(`   同網路裝置：http://${n.address}:${PORT}`);
        }
      }
      console.log(`   資料庫：    ${db.label}`);
      console.log("   按 Ctrl + C 停止\n");
    });
    const shutdown = () => server.close(async () => { await db.close(); process.exit(0); });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  }).catch(err => {
    console.error("✘ 資料庫連線失敗：", err.message);
    process.exit(1);
  });
}

// Vercel 需要這個「預設匯出」才知道要執行哪個 app
export default app;
