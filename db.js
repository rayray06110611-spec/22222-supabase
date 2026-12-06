// =========================================================
// db.js：資料庫連線、建立資料表、示範資料（PostgreSQL 版）
//
// 同一份程式碼，兩種 PostgreSQL：
//   本機開發  → 沒有設定 POSTGRES_URL，使用 PGlite
//               （裝在 npm 套件裡的 PostgreSQL，資料存在 data/pgdata，不用另外安裝資料庫）
//   Vercel    → 由 Vercel Marketplace 的 Supabase 自動提供 POSTGRES_URL 環境變數
//
// 和 SQLite / Turso 版最大的不同：
//   PostgreSQL 允許很多人「同時」寫入，所以「檢查名額 → 寫入」之間一定要上鎖，
//   否則兩個人可能同時看到「還有 1 個名額」，結果都寫進去 → 超賣。
//   （實測：不上鎖時，名額 25 的時段被 20 人同時搶，最後變成 41 人）
//
// 指令：
//   npm run seed         重新產生未來 7 天的「示範病人」預約（真實預約不受影響）
//   npm run reset        清空所有資料表並重建（所有預約都會消失）
//   npm run cloud:reset  同上，但對象是 .env 裡設定的 Supabase 資料庫
// =========================================================
import fs from "node:fs";
import { fileURLToPath } from "node:url";

/** 可預約的天數（含今天） */
export const BOOKING_WINDOW_DAYS = 7;
/** 看診前幾小時內不能線上取消 */
export const CANCEL_DEADLINE_HOURS = 2;

export const DB_URL = process.env.POSTGRES_URL || process.env.DATABASE_URL || "";
export const IS_REMOTE = DB_URL !== "";
const LOCAL_DIR = "data/pgdata";

/** SessionType：診次名稱、星期、開始時間、結束時間、名額上限
 *  weekdays：1=週一 … 6=週六，0=週日 */
const SESSION_TYPES = [
  { id: "morning",   name: "早診",           category: "general", weekdays: [1, 2, 3, 4, 5, 6], start: "09:00", end: "12:00", capacity: 30 },
  { id: "afternoon", name: "午診",           category: "general", weekdays: [1, 2, 4, 5],       start: "14:30", end: "17:30", capacity: 25 },
  { id: "evening",   name: "夜診",           category: "general", weekdays: [1, 2, 3, 5],       start: "18:30", end: "21:00", capacity: 30 },
  { id: "allergy",   name: "過敏特別門診",   category: "special", weekdays: [3],                start: "14:30", end: "17:00", capacity: 12 },
  { id: "kids",      name: "兒童耳鼻喉門診", category: "special", weekdays: [6],                start: "14:00", end: "16:30", capacity: 15 }
];

const SCHEMA = [
  // 診次種類
  `CREATE TABLE IF NOT EXISTS session_types (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    category    TEXT NOT NULL CHECK (category IN ('general', 'special')),
    weekdays    TEXT NOT NULL,                 -- 例如 '1,2,3'
    start_time  TEXT NOT NULL,                 -- '09:00'
    end_time    TEXT NOT NULL,
    capacity    INTEGER NOT NULL CHECK (capacity > 0)
  )`,
  // 預約紀錄（PatientRequest + ReminderPreference）
  `CREATE TABLE IF NOT EXISTS appointments (
    id                       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    date                     TEXT NOT NULL,     -- '2026-11-30'（台灣日期）
    session_id               TEXT NOT NULL REFERENCES session_types(id),
    queue_no                 INTEGER NOT NULL,  -- 看診號碼（取消後不重複使用）
    name                     TEXT NOT NULL,
    phone                    TEXT NOT NULL,
    symptom_note             TEXT NOT NULL DEFAULT '',
    is_chronic_prescription  BOOLEAN NOT NULL DEFAULT false,
    sms_reminder             BOOLEAN NOT NULL DEFAULT true,
    follow_up_reminder       BOOLEAN NOT NULL DEFAULT false,
    status                   TEXT NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'cancelled')),
    cancel_token             TEXT NOT NULL,     -- 取消用的祕密憑證，只給預約本人
    is_demo                  BOOLEAN NOT NULL DEFAULT false,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    cancelled_at             TIMESTAMPTZ,
    UNIQUE (date, session_id, queue_no)         -- 同一診次不會出現兩個相同號碼
  )`,
  // 查詢名額時最常用的條件，加索引加速
  `CREATE INDEX IF NOT EXISTS idx_appointments_slot ON appointments (date, session_id, status)`,
  // v3.1 新增：身分證字號（只存雜湊值與遮罩，不存原文）
  //   ADD COLUMN IF NOT EXISTS：已經在用的資料庫會自動補上欄位，舊資料不受影響（舊預約與示範資料為空值）
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS national_id_hash TEXT`,     // 用來判斷「同一個人」
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS national_id_masked TEXT`,   // 給診所人員看的 A12****789
  `CREATE INDEX IF NOT EXISTS idx_appointments_person ON appointments (national_id_hash, date)`,
  // Supabase 會把 public 資料表自動開放給「網頁 API」；開啟 RLS 且不設任何規則 = 只有伺服器能讀寫，
  // 外人拿到公開金鑰也讀不到病人電話。（本程式用資料庫擁有者身分連線，不受 RLS 限制）
  `ALTER TABLE session_types ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE appointments ENABLE ROW LEVEL SECURITY`
];

/* ---------- 日期工具：一律以台灣時間計算（Vercel 主機的時區是 UTC） ---------- */
export const TZ = "Asia/Taipei";

/** 台灣時間的今天，格式 YYYY-MM-DD */
export function todayISO() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
export function addDays(iso, n) {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function weekdayOf(iso) {
  return new Date(iso + "T00:00:00Z").getUTCDay();
}
/** 某天某時刻（台灣時間）對應的毫秒時間戳 */
export function taipeiTimeMs(dateISO, hhmm) {
  return Date.parse(`${dateISO}T${hhmm}:00+08:00`);
}

/* ---------- 連線 ---------- */
export class ConfigError extends Error {}

/** Supabase 給的連線字串可能帶著 sslmode 等參數，node-postgres 會把它解讀成「嚴格驗證憑證」而連線失敗；
 *  這裡拿掉這些參數，改由下方的 ssl 設定處理。 */
function cleanConnectionString(url) {
  const u = new URL(url);
  for (const key of ["sslmode", "sslrootcert", "supa", "workaround", "pgbouncer"]) u.searchParams.delete(key);
  return u.toString();
}

/** 把兩種資料庫包成同一個介面：query(sql, 參數) 與 transaction(async tx => …) */
async function createDbClient() {
  if (!IS_REMOTE) {
    if (process.env.VERCEL) {
      // 在 Vercel 上卻沒有雲端資料庫：一定是還沒連接 Supabase
      throw new ConfigError("尚未連接資料庫：請在 Vercel 專案的 Storage 分頁連接 Supabase，然後重新部署（Redeploy）");
    }
    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const { PGlite } = await import("@electric-sql/pglite");
    const pglite = await PGlite.create(LOCAL_DIR);
    const wrap = q => (text, params) => q(text, params).then(r => ({ rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }));
    return {
      label: `本機 PGlite（${LOCAL_DIR}）`,
      query: wrap((t, p) => pglite.query(t, p)),
      transaction: fn => pglite.transaction(tx => fn({ query: wrap((t, p) => tx.query(t, p)) })),
      close: () => pglite.close()
    };
  }

  const { default: pg } = await import("pg");
  const host = new URL(DB_URL).hostname;
  const isLocalHost = host === "localhost" || host === "127.0.0.1";
  const pool = new pg.Pool({
    connectionString: cleanConnectionString(DB_URL),
    // 雲端連線一律加密。Supabase 的憑證由自家 CA 簽發，教學範例先不驗證憑證；
    // 正式上線建議下載 Supabase 的 CA 憑證並改成 { ca: …, rejectUnauthorized: true }
    ssl: isLocalHost ? false : { rejectUnauthorized: false },
    max: 3,                    // serverless 環境每個執行個體只開少量連線
    idleTimeoutMillis: 10000
  });
  return {
    label: `PostgreSQL（${host}）`,
    query: (t, p) => pool.query(t, p),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(client);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end()
  };
}

/** 建表 + 同步診次設定 + 視需要放入示範資料
 *  整段包在交易裡並上鎖：Vercel 可能同時啟動好幾個執行個體，避免它們同時建表打架 */
async function initDatabase(db) {
  await db.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(7240001)");
    for (const stmt of SCHEMA) await tx.query(stmt);

    // 診次設定以程式碼為準，每次啟動同步一次
    for (const s of SESSION_TYPES) {
      await tx.query(
        `INSERT INTO session_types (id, name, category, weekdays, start_time, end_time, capacity)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name, category = EXCLUDED.category, weekdays = EXCLUDED.weekdays,
           start_time = EXCLUDED.start_time, end_time = EXCLUDED.end_time, capacity = EXCLUDED.capacity`,
        [s.id, s.name, s.category, s.weekdays.join(","), s.start, s.end, s.capacity]
      );
    }

    // 未來幾天沒有任何示範資料（第一次啟動，或已經過了一週）→ 自動補上
    const r = await tx.query("SELECT COUNT(*)::int AS n FROM appointments WHERE is_demo AND date >= $1", [todayISO()]);
    if (r.rows[0].n === 0) await seedDemo(tx);
  });
}

/** 取得資料庫連線（整個執行個體只建立一次，之後重複使用） */
let dbPromise = null;
export function getDb() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await createDbClient();
      await initDatabase(db);
      return db;
    })().catch(err => { dbPromise = null; throw err; });   // 失敗了下次再重試
  }
  return dbPromise;
}

export async function listSessionTypes(db) {
  const r = await db.query("SELECT * FROM session_types ORDER BY start_time, id");
  return r.rows.map(row => ({
    id: row.id,
    name: row.name,
    category: row.category,
    weekdays: String(row.weekdays).split(",").map(Number),
    start: row.start_time,
    end: row.end_time,
    capacity: Number(row.capacity)
  }));
}

/** 示範資料：模擬「其他病人」已預約，讓三種狀態都看得到（tx = 交易中的連線） */
export async function seedDemo(tx) {
  const ratios = [0.45, 0.85, 1, 0.3, 0.9, 0.6, 1, 0.5, 0.8, 0.35];
  const sessions = await listSessionTypes(tx);
  const today = todayISO();
  const last = addDays(today, BOOKING_WINDOW_DAYS - 1);

  await tx.query("DELETE FROM appointments WHERE is_demo");

  // 先讀出「真實預約」的人數與最大號碼，示範資料只補足差額
  const real = await tx.query(
    `SELECT date, session_id, COUNT(*) FILTER (WHERE status = 'booked')::int AS booked, MAX(queue_no) AS maxq
     FROM appointments WHERE date BETWEEN $1 AND $2 GROUP BY date, session_id`,
    [today, last]
  );
  const realMap = new Map(real.rows.map(r => [`${r.date}|${r.session_id}`, { booked: r.booked, maxq: Number(r.maxq) }]));

  const values = [], params = [];
  let k = 0;
  for (let i = 0; i < BOOKING_WINDOW_DAYS; i++) {
    const date = addDays(today, i);
    for (const s of sessions.filter(s => s.weekdays.includes(weekdayOf(date)))) {
      const target = Math.round(s.capacity * ratios[k++ % ratios.length]);
      const { booked = 0, maxq = 0 } = realMap.get(`${date}|${s.id}`) || {};
      let q = maxq;
      for (let j = 0; j < Math.max(0, target - booked); j++) {
        params.push(date, s.id, ++q);
        const n = params.length;
        values.push(`($${n - 2}, $${n - 1}, $${n}, '示範病人', '0900000000', gen_random_uuid()::text, true)`);
      }
    }
  }
  if (values.length) {
    // 一次寫入全部示範資料（一條 INSERT，多組 VALUES）
    await tx.query(
      `INSERT INTO appointments (date, session_id, queue_no, name, phone, cancel_token, is_demo) VALUES ${values.join(", ")}`,
      params
    );
  }
  return values.length;
}

/** 刪除所有資料表後重建 */
export async function resetDatabase() {
  const db = await createDbClient();
  await db.query("DROP TABLE IF EXISTS appointments");
  await db.query("DROP TABLE IF EXISTS session_types");
  await initDatabase(db);
  return db;
}

/* ---------- 直接執行 node db.js --seed / --reset ---------- */
function isRunDirectly() {
  try { return !!process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]); }
  catch { return false; }
}
if (isRunDirectly()) {
  try {
    if (process.argv.includes("--reset")) {
      const db = await resetDatabase();
      console.log(`✔ 已清空並重建 ${db.label}，並放入示範資料`);
      await db.close();
    } else if (process.argv.includes("--seed")) {
      const db = await getDb();
      const n = await db.transaction(tx => seedDemo(tx));
      console.log(`✔ 已在 ${db.label} 重新產生 ${n} 筆示範預約（真實預約不受影響）`);
      await db.close();
    } else {
      console.log("用法：npm run seed ／ npm run reset ／ npm run cloud:reset");
    }
  } catch (err) {
    console.error("✘ 失敗：", err.message);
    process.exitCode = 1;
  }
}
