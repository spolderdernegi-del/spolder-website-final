import express from "express";
import cookieParser from "cookie-parser";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import "dotenv/config";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { Pool } from "pg";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import mammoth from "mammoth";
import JSZip from "jszip";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

const PORT = process.env.PORT || 4173;
const DATABASE_URL = process.env.DATABASE_URL;
const SESSION_SECRET = process.env.SESSION_SECRET;
const isProduction = process.env.NODE_ENV === "production";
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// --- Hard requirements: refuse to boot in an insecure state -----------------
if (!DATABASE_URL) {
  throw new Error("DATABASE_URL environment variable is required");
}
if (!SESSION_SECRET || SESSION_SECRET.length < 32) {
  throw new Error(
    "SESSION_SECRET environment variable is required and must be at least 32 characters (generate with: openssl rand -base64 48)",
  );
}
if (isProduction && ALLOWED_ORIGINS.length === 0) {
  throw new Error("ALLOWED_ORIGINS environment variable is required in production");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  // Yerel/özel bağlantılarda DATABASE_SSL=false ile SSL kapatılabilir.
  ssl: isProduction && process.env.DATABASE_SSL !== "false" ? { rejectUnauthorized: false } : false,
  connectionTimeoutMillis: 10000,
  statement_timeout: 30000,
});
// Boşta bekleyen bir bağlantı (ör. PostgreSQL yeniden başladığında) hata
// verirse, bu dinleyici olmadan süreç "unhandled error" ile çöker.
pool.on("error", (err) => {
  console.error("PostgreSQL havuz hatası:", err.message);
});

// --- Contact form email notifications (optional) -----------------------
// If SMTP_HOST/SMTP_USER/SMTP_PASS aren't set, this feature is silently
// disabled - the contact form still works and still saves to the database,
// it just won't also send an email. Nothing breaks if these are missing.
const SMTP_HOST = process.env.SMTP_HOST;
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;
const CONTACT_NOTIFY_EMAIL = process.env.CONTACT_NOTIFY_EMAIL || SMTP_USER;

let mailTransporter = null;
if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
  mailTransporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465, // 465 = SSL, 587 = STARTTLS
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });
  console.log(`Mail bildirimleri aktif: ${SMTP_HOST}:${SMTP_PORT} -> ${CONTACT_NOTIFY_EMAIL}`);
} else {
  console.log("Mail bildirimleri devre dışı (SMTP_HOST/SMTP_USER/SMTP_PASS tanımlı değil)");
}

// Fire-and-forget: never let a mail failure affect the contact form response.
function notifyNewContactMessage(entry) {
  if (!mailTransporter) return;
  const safe = (v) => String(v ?? "").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Headers (subject, reply-to) are far more sensitive than the HTML body:
  // a newline smuggled into one of these could let an attacker inject extra
  // SMTP headers (e.g. additional Bcc/To recipients). Strip any CR/LF before
  // they ever reach nodemailer's header fields.
  const stripCrlf = (v) => String(v ?? "").replace(/[\r\n]+/g, " ").trim();
  const subject = stripCrlf(entry.subject) || "(konu belirtilmedi)";
  const replyTo = stripCrlf(entry.email);
  mailTransporter
    .sendMail({
      from: `"SPOLDER Web Sitesi" <${SMTP_USER}>`,
      to: CONTACT_NOTIFY_EMAIL,
      replyTo: replyTo || undefined,
      subject: `Yeni İletişim Mesajı: ${subject}`,
      html: `
        <h3>Web sitesinden yeni bir iletişim mesajı var</h3>
        <p><strong>Ad Soyad:</strong> ${safe(entry.name)}</p>
        <p><strong>E-posta:</strong> ${safe(entry.email)}</p>
        <p><strong>Telefon:</strong> ${safe(entry.phone) || "-"}</p>
        <p><strong>Konu:</strong> ${safe(entry.subject)}</p>
        <p><strong>Mesaj:</strong></p>
        <p>${safe(entry.message).replace(/\n/g, "<br/>")}</p>
        <hr/>
        <p style="color:#888;font-size:12px">Bu mesaj admin panelinden de görüntülenebilir.</p>
      `,
    })
    .catch((err) => console.error("Bildirim maili gönderilemedi:", err.message));
}

// --- Tables the generic /api/db endpoints are allowed to touch --------------
// Anything not in this list is rejected outright - no arbitrary table access.
const PUBLIC_READ_TABLES = new Set([
  "categories",
  "board",
  "events",
  "news",
  "blog",
  "projects",
  "files",
  "settings",
]);
// contact_messages: public can INSERT (the contact form) but not read/delete.
const INSERT_ONLY_PUBLIC_TABLE = "contact_messages";
const ALL_TABLES = new Set([...PUBLIC_READ_TABLES, INSERT_ONLY_PUBLIC_TABLE]);

// settings is a mixed table: some keys (contact info, map embed) are
// meant to be shown on the public site, but others (e.g. an admin display
// email, if one is ever stored there) are not meant for anyone to read.
// Rather than trust every row in the table, an unauthenticated request only
// ever gets back rows whose key is explicitly on this list - no exceptions,
// regardless of what select/where the caller asks for.
const PUBLIC_SETTINGS_KEYS = new Set([
  "contact_phone",
  "contact_email",
  "contact_working_hours",
  "contact_map_embed",
  "organization_location",
  "organization_lat",
  "organization_lng",
  "footer_services",
  "faaliyet_pages",
  "faaliyet_posts",
  "welcome_modal",
  "page_heroes",
]);

app.set("trust proxy", 1); // behind Nginx

// Real Let's Encrypt SSL is live (see nginx config), so the browser should be
// told to always use HTTPS for this origin (HSTS) and to upgrade any
// accidental http: subresource reference automatically - both are part of
// helmet's secure defaults and are kept as-is.
//
// img-src is widened from helmet's default ('self' data:) to also allow
// https: — the site legitimately loads images from outside its own origin
// (an Unsplash stock photo on the homepage, OpenStreetMap map tiles and
// Leaflet's marker icons on the contact-page map). Without this, the
// browser silently blocks those images.
const cspDirectives = helmet.contentSecurityPolicy.getDefaultDirectives();
cspDirectives["img-src"] = ["'self'", "data:", "https:"];
// Google Analytics: gtag betiği ve ölçüm istekleri için gerekli adresler.
cspDirectives["script-src"] = [...(cspDirectives["script-src"] || ["'self'"]), "https://www.googletagmanager.com"];
cspDirectives["connect-src"] = [
  ...(cspDirectives["connect-src"] || ["'self'"]),
  "https://www.googletagmanager.com",
  "https://*.google-analytics.com",
  "https://*.analytics.google.com",
];
app.use(
  helmet({
    contentSecurityPolicy: { directives: cspDirectives },
    hsts: { maxAge: 15552000, includeSubDomains: true },
    // helmet'in varsayılanı "no-referrer": OpenStreetMap harita karolarını Referer
    // başlığı olmayan isteklere 403 ile kapatıyor. Yalnızca site adresini (yol/sorgu
    // olmadan) paylaşan bu politika hem gizliliği korur hem haritanın açılmasını sağlar.
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  }),
);

app.use(cookieParser());
// Giriş yapmamış (anonim) istekler küçük bir gövde sınırıyla okunur; 25 MB'lık
// görsel/belge yüklemeleri yalnızca geçerli bir admin oturumuyla kabul edilir.
const smallJsonParser = express.json({ limit: "100kb" });
const largeJsonParser = express.json({ limit: "25mb" });
app.use((req, res, next) => {
  const session = getSessionFromRequest(req);
  return (session && session.role === "admin" ? largeJsonParser : smallJsonParser)(req, res, next);
});
app.use(
  cors({
    origin(origin, callback) {
      // Same-origin requests (no Origin header, e.g. curl/health checks) are fine.
      if (!origin) return callback(null, true);
      if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
  }),
);

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: "Çok fazla deneme yapıldı, lütfen daha sonra tekrar deneyin." } },
});
const writeLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
});
// contact_messages is public and unauthenticated (no login required to hit
// it), and each row now also triggers an outbound email - the generous
// 120/min writeLimiter meant for authenticated admin bulk actions is far too
// permissive here. A dedicated, much stricter limiter prevents someone from
// flooding the inbox or getting the SMTP account throttled/blacklisted.
const contactFormLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: "Çok fazla mesaj gönderildi, lütfen daha sonra tekrar deneyin." } },
});

// --- SQL identifier helpers (never interpolate untrusted strings otherwise) -
const sanitizeTable = (table) => {
  if (!ALL_TABLES.has(table)) {
    throw new HttpError(400, "Invalid table name");
  }
  return table;
};

const sanitizeField = (field) => {
  if (!/^[a-zA-Z0-9_]+$/.test(field)) {
    throw new HttpError(400, "Invalid field name");
  }
  return field;
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const parseOrExpression = (expression, startIndex = 0) => {
  const clauses = expression.split(",").map((part) => part.trim()).filter(Boolean);
  const conditions = [];
  const params = [];

  for (const clause of clauses) {
    const match = clause.match(/^([a-zA-Z0-9_]+)\.ilike\.%(.+)%$/i);
    if (!match) continue;
    const field = sanitizeField(match[1]);
    const value = match[2];
    conditions.push(`"${field}" ILIKE $${params.length + startIndex + 1}`);
    params.push(`%${value}%`);
  }

  if (conditions.length === 0) return { sql: "", params: [] };
  return { sql: `(${conditions.join(" OR ")})`, params };
};

// Supported query-string filters (mirrors just enough of PostgREST/supabase-js
// to drive our own frontend's query builder shim):
//   eq_<field>=value        -> "field" = value
//   neq_<field>=value       -> "field" != value
//   in_<field>=a,b,c        -> "field" IN (a,b,c)
//   not_is_<field>=null     -> "field" IS NOT NULL
//   not_eq_<field>=value    -> "field" != value  (kept distinct from neq_ for readability)
//   or=col.ilike.%x%,col2.ilike.%y%
const buildWhereClause = (query) => {
  const conditions = [];
  const params = [];

  for (const [key, value] of Object.entries(query)) {
    if (key.startsWith("eq_")) {
      const field = sanitizeField(key.slice(3));
      conditions.push(`"${field}" = $${params.length + 1}`);
      params.push(value);
    }
    if (key.startsWith("neq_")) {
      const field = sanitizeField(key.slice(4));
      conditions.push(`"${field}" != $${params.length + 1}`);
      params.push(value);
    }
    if (key.startsWith("in_")) {
      const field = sanitizeField(key.slice(3));
      const values = Array.isArray(value) ? value : String(value).split(",").filter(Boolean);
      if (values.length > 0) {
        const placeholders = values.map((_, index) => `$${params.length + index + 1}`);
        conditions.push(`"${field}" IN (${placeholders.join(",")})`);
        params.push(...values);
      }
    }
    if (key.startsWith("not_is_")) {
      const field = sanitizeField(key.slice(7));
      // Only "null" is meaningful for an IS NOT check here.
      if (String(value).toLowerCase() === "null") {
        conditions.push(`"${field}" IS NOT NULL`);
      }
    }
    if (key.startsWith("not_eq_")) {
      const field = sanitizeField(key.slice(7));
      conditions.push(`"${field}" != $${params.length + 1}`);
      params.push(value);
    }
  }

  if (query.or) {
    const orResult = parseOrExpression(String(query.or), params.length);
    // Geçerli hiçbir koşul çıkmazsa (ör. bozuk arama metni) tüm satırları
    // döndürmek yerine hiçbir satır döndürme.
    if (!orResult.sql) conditions.push("FALSE");
    if (orResult.sql) {
      conditions.push(orResult.sql);
      params.push(...orResult.params);
    }
  }

  return {
    whereClause: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
    params,
  };
};

const safeSelect = (value) => {
  if (!value || value.trim() === "") return "*";
  const safe = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      if (item === "*") return item;
      // PostgREST/supabase-js column aliasing: "alias:column" -> "column" AS "alias"
      const aliasMatch = item.match(/^([a-zA-Z0-9_]+):"?([a-zA-Z0-9_]+)"?$/);
      if (aliasMatch) {
        const alias = sanitizeField(aliasMatch[1]);
        const column = sanitizeField(aliasMatch[2]);
        return `"${column}" AS "${alias}"`;
      }
      if (!/^[a-zA-Z0-9_\s".]+$/.test(item)) throw new HttpError(400, "Invalid select clause");
      return item;
    })
    .join(", ");
  return safe || "*";
};

const queryDatabase = async (queryText, params = []) => {
  const start = Date.now();
  const result = await pool.query(queryText, params);
  if (!isProduction) console.log(`Executed (${Date.now() - start}ms): ${queryText}`);
  return result;
};

// --- Auth --------------------------------------------------------------
// Kayıtlı olmayan e-posta için de gerçek bir bcrypt karşılaştırması yapılsın
// diye geçerli (60 karakterlik) bir sahte hash.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString("hex"), 12);
// Oturum iptali: her çereze, şifre hash'inin kısa bir parmak izi ("pv") yazılır.
// Şifre değişirse (panelden ya da reset-password.js ile) veya kullanıcı silinirse
// eski çerezler geçersiz olur. Parmak izleri bellekte tutulur ve her dakika
// veritabanından yenilenir (sunucu dışından yapılan değişiklikler de görülür).
const adminFingerprints = new Map();
const fingerprintOf = (passwordHash) =>
  crypto.createHash("sha256").update(String(passwordHash)).digest("hex").slice(0, 16);
const refreshAdminFingerprints = async () => {
  try {
    const result = await pool.query(`SELECT email, password_hash FROM admin_users`);
    adminFingerprints.clear();
    result.rows.forEach((row) => adminFingerprints.set(row.email, fingerprintOf(row.password_hash)));
  } catch (err) {
    console.error("Admin oturum parmak izleri yenilenemedi:", err.message);
  }
};
const startSessionRefresh = async () => {
  await refreshAdminFingerprints();
  setInterval(refreshAdminFingerprints, 60 * 1000).unref();
};

const createSessionToken = (payload) => jwt.sign(payload, SESSION_SECRET, { expiresIn: "8h" });
const issueAdminSession = (res, email, passwordHash) => {
  adminFingerprints.set(email, fingerprintOf(passwordHash));
  const token = createSessionToken({ email, role: "admin", pv: fingerprintOf(passwordHash) });
  res.cookie("spolder_session", token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: "lax",
    maxAge: 8 * 3600 * 1000,
  });
};

const verifySessionToken = (token) => {
  try {
    const payload = jwt.verify(token, SESSION_SECRET);
    // Parmak izi uyuşmuyorsa (şifre değişmiş / kullanıcı silinmiş / eski çerez) geçersiz say.
    if (!payload || payload.pv !== adminFingerprints.get(payload.email)) return null;
    return payload;
  } catch {
    return null;
  }
};

const getSessionFromRequest = (req) => {
  const token = req.cookies?.spolder_session;
  return token ? verifySessionToken(token) : null;
};

// Blocks the request unless a valid admin session cookie is present.
const requireAdmin = (req, res, next) => {
  const session = getSessionFromRequest(req);
  if (!session || session.role !== "admin") {
    return res.status(401).json({ error: { message: "Yetkiniz yok, lütfen giriş yapın" } });
  }
  req.session = session;
  return next();
};

const asyncHandler = (fn) => (req, res, next) => fn(req, res, next).catch(next);

app.get("/api/health", (_req, res) => res.json({ ok: true }));

app.get("/api/auth/session", (req, res) => {
  const session = getSessionFromRequest(req);
  return res.json({ data: { session: session ? { user: { email: session.email } } : null }, error: null });
});

app.post(
  "/api/auth/login",
  authLimiter,
  asyncHandler(async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
      throw new HttpError(400, "E-posta ve şifre gereklidir");
    }

    const result = await queryDatabase(
      `SELECT email, password_hash FROM admin_users WHERE email = $1`,
      [String(email).toLowerCase().trim()],
    );
    const admin = result.rows[0];

    // Compare against a dummy hash when the user doesn't exist, so response
    // timing doesn't reveal whether the email is registered.
    const hashToCheck = admin?.password_hash || DUMMY_PASSWORD_HASH;
    const passwordMatches = await bcrypt.compare(String(password), hashToCheck);

    if (!admin || !passwordMatches) {
      return res.status(401).json({ error: { message: "E-posta veya şifre hatalı" } });
    }

    issueAdminSession(res, admin.email, admin.password_hash);
    return res.json({ data: { session: { user: { email: admin.email } } }, error: null });
  }),
);

app.post("/api/auth/logout", (_req, res) => {
  res.clearCookie("spolder_session");
  return res.json({ data: { success: true }, error: null });
});

// Lets a logged-in admin change their own password. Requires the current
// password so a hijacked session can't silently lock the real admin out.
app.post(
  "/api/auth/change-password",
  authLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      throw new HttpError(400, "Mevcut ve yeni şifre gereklidir");
    }
    if (String(newPassword).length < 8) {
      throw new HttpError(400, "Yeni şifre en az 8 karakter olmalıdır");
    }

    const result = await queryDatabase(
      `SELECT email, password_hash FROM admin_users WHERE email = $1`,
      [req.session.email],
    );
    const admin = result.rows[0];
    if (!admin) {
      throw new HttpError(404, "Kullanıcı bulunamadı");
    }

    const passwordMatches = await bcrypt.compare(String(currentPassword), admin.password_hash);
    if (!passwordMatches) {
      return res.status(401).json({ error: { message: "Mevcut şifre yanlış" } });
    }

    const newHash = await bcrypt.hash(String(newPassword), 12);
    await queryDatabase(`UPDATE admin_users SET password_hash = $1 WHERE email = $2`, [newHash, admin.email]);

    // Eski çerezler (başka cihazlardaki oturumlar dahil) geçersiz olur; bu
    // oturum yeni parmak iziyle yenilenir, admin çıkış yapmak zorunda kalmaz.
    issueAdminSession(res, admin.email, newHash);
    return res.json({ data: { success: true }, error: null });
  }),
);

// Lets a logged-in admin change the e-mail address they log in with.
// Requires the current password, then reissues the session cookie so the
// admin stays logged in under the new address.
app.post(
  "/api/auth/change-email",
  authLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { currentPassword, newEmail } = req.body || {};
    if (!currentPassword || !newEmail) {
      throw new HttpError(400, "Mevcut şifre ve yeni e-posta gereklidir");
    }
    const email = String(newEmail).toLowerCase().trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      throw new HttpError(400, "Geçerli bir e-posta adresi giriniz");
    }

    const result = await queryDatabase(
      `SELECT email, password_hash FROM admin_users WHERE email = $1`,
      [req.session.email],
    );
    const admin = result.rows[0];
    if (!admin) {
      throw new HttpError(404, "Kullanıcı bulunamadı");
    }

    const passwordMatches = await bcrypt.compare(String(currentPassword), admin.password_hash);
    if (!passwordMatches) {
      return res.status(401).json({ error: { message: "Mevcut şifre yanlış" } });
    }

    const taken = await queryDatabase(`SELECT 1 FROM admin_users WHERE email = $1 AND email <> $2`, [email, admin.email]);
    if (taken.rows.length > 0) {
      throw new HttpError(409, "Bu e-posta adresi zaten kullanılıyor");
    }

    try {
      await queryDatabase(`UPDATE admin_users SET email = $1 WHERE email = $2`, [email, admin.email]);
    } catch (err) {
      // Aynı anda gelen iki istekte benzersizlik ihlali (23505) 500 yerine 409 dönsün.
      if (err.code === "23505") throw new HttpError(409, "Bu e-posta adresi zaten kullanılıyor");
      throw err;
    }

    adminFingerprints.delete(admin.email);
    issueAdminSession(res, email, admin.password_hash);
    return res.json({ data: { success: true, email }, error: null });
  }),
);

// --- Çöp kutusu (yumuşak silme) -------------------------------------------
// Haber, etkinlik, blog ve proje silinince veritabanından hemen kaldırılmaz;
// "deleted_at" damgası konur, sitede ve panel listelerinde görünmez, Çöp
// Kutusu'ndan geri alınabilir. 30 gün sonra otomatik kalıcı silinir.
// "deleted_at" kolonu henüz yoksa (SQL çalıştırılmamışsa) sistem eskisi gibi
// çalışır ve silme kalıcı olur.
const SOFT_DELETE_TABLES = new Set(["news", "events", "blog", "projects"]);
const TRASH_RETENTION_DAYS = 30;
const TRASH_COLUMNS = {
  news: { title: "baslik", image: "gorsel", label: "Haber" },
  events: { title: "baslik", image: "gorsel", label: "Etkinlik" },
  blog: { title: "title", image: "image", label: "Blog" },
  projects: { title: "title", image: "image", label: "Proje" },
};
let trashEnabled = false;

const purgeTrash = async () => {
  if (!trashEnabled) return;
  for (const table of SOFT_DELETE_TABLES) {
    try {
      const result = await pool.query(
        `DELETE FROM "${table}" WHERE "deleted_at" IS NOT NULL AND "deleted_at" < now() - ($1 || ' days')::interval`,
        [String(TRASH_RETENTION_DAYS)],
      );
      if (result.rowCount) console.log(`Çöp kutusu: ${table} tablosundan ${result.rowCount} eski kayıt kalıcı silindi`);
    } catch (err) {
      console.error("Çöp kutusu temizliği başarısız:", table, err.message);
    }
  }
};

(async () => {
  try {
    const result = await pool.query(
      `SELECT COUNT(*)::int AS n FROM information_schema.columns
        WHERE table_schema = current_schema() AND column_name = 'deleted_at' AND table_name = ANY($1)`,
      [[...SOFT_DELETE_TABLES]],
    );
    trashEnabled = result.rows[0].n === SOFT_DELETE_TABLES.size;
    if (!trashEnabled) console.warn("Çöp kutusu kapalı: deleted_at kolonları eksik (SQL'i postgres ile çalıştırın).");
    await purgeTrash();
    setInterval(purgeTrash, 6 * 60 * 60 * 1000);
  } catch (err) {
    console.error("Çöp kutusu kontrolü başarısız:", err.message);
  }
})();

// --- Generic table endpoints ---------------------------------------------
// Herkese açık okumada yalnızca yayınlanmış satırların görüneceği tablolar:
// tablo -> [durum kolonu, yayınlanmış değeri].
const PUBLISH_FILTERS = {
  news: ["yayin_durumu", "yayinlandi"],
  events: ["yayin_durumu", "yayinlandi"],
  projects: ["publishStatus", "published"],
  blog: ["publishStatus", "published"],
};

// --- IndexNow: yeni/güncel içerik arama motorlarına otomatik bildirilir ------
// Admin panelinden haber/etkinlik/proje/blog eklenince, düzenlenince veya silinince
// (kısa bir bekleme sonrası, tek seferde) güncel adresler IndexNow'a gönderilir.
// IndexNow'u Bing (ChatGPT arama/Copilot kaynağı), Yandex, Seznam, Naver vb. kullanır.
// Google IndexNow'u desteklemez; Google için sitemap.xml zaten otomatik güncellenir.
// Anahtar: INDEXNOW_KEY ortam değişkeni, yoksa SESSION_SECRET'tan türetilir; sahiplik
// kanıtı olarak /<anahtar>.txt adresinden sunulur. Kapatmak için INDEXNOW_DISABLED=1.
const SITE_URL = "https://spolder.org";
const INDEXNOW_KEY =
  process.env.INDEXNOW_KEY ||
  crypto.createHash("sha256").update(`${SESSION_SECRET || "spolder"}:indexnow`).digest("hex").slice(0, 32);
const INDEXNOW_ENABLED = process.env.NODE_ENV !== "development" && process.env.INDEXNOW_DISABLED !== "1";
// settings: Faaliyetlerimiz sayfaları ve gönderileri Ayarlar tablosunda tutulur.
const INDEXNOW_TABLES = new Set(["news", "events", "projects", "blog", "settings"]);

app.get(`/${INDEXNOW_KEY}.txt`, (_req, res) => {
  res.type("text/plain").send(INDEXNOW_KEY);
});

const collectIndexNowUrls = async () => {
  const urls = new Set(["", "/haberler", "/etkinlikler", "/projeler", "/blog"].map((p) => `${SITE_URL}${p}`));
  for (const r of DETAIL_META_ROUTES) {
    const [statusCol, publishedVal] = PUBLISH_FILTERS[r.table];
    const rows = await queryDatabase(
      `SELECT id FROM "${r.table}" WHERE "${statusCol}" = $1${trashEnabled ? ' AND "deleted_at" IS NULL' : ""} ORDER BY id DESC LIMIT 500`,
      [publishedVal],
    );
    for (const row of rows.rows) urls.add(`${SITE_URL}${r.prefix}${row.id}`);
  }
  try {
    const { services, posts } = await loadFaaliyetData();
    for (const sv of services) {
      urls.add(`${SITE_URL}/faaliyetlerimiz/${encodeURIComponent(sv.slug)}`);
      for (const post of Array.isArray(posts[sv.id]) ? posts[sv.id] : []) {
        if (post && post.id) urls.add(`${SITE_URL}/faaliyetlerimiz/${encodeURIComponent(sv.slug)}/${encodeURIComponent(String(post.id))}`);
      }
    }
  } catch {
    // Faaliyet adresleri okunamazsa diğer adresler yine bildirilir.
  }
  return [...urls];
};

let indexNowTimer = null;
const scheduleIndexNow = () => {
  if (!INDEXNOW_ENABLED) return;
  clearTimeout(indexNowTimer);
  indexNowTimer = setTimeout(async () => {
    try {
      const urlList = await collectIndexNowUrls();
      const resp = await fetch("https://api.indexnow.org/indexnow", {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          host: new URL(SITE_URL).host,
          key: INDEXNOW_KEY,
          keyLocation: `${SITE_URL}/${INDEXNOW_KEY}.txt`,
          urlList,
        }),
        signal: AbortSignal.timeout(15000),
      });
      console.log(`IndexNow: ${urlList.length} adres bildirildi (HTTP ${resp.status})`);
    } catch (err) {
      console.error("IndexNow bildirimi başarısız:", err.message);
    }
  }, 60 * 1000);
};

// Başarılı bir yazma işleminden sonra (yanıt gönderildikten sonra) bildirimi planlar.
app.use("/api/db", (req, res, next) => {
  if (["POST", "PATCH", "PUT", "DELETE"].includes(req.method)) {
    const table = req.path.split("/")[1];
    if (INDEXNOW_TABLES.has(table)) {
      res.on("finish", () => {
        if (res.statusCode < 300) scheduleIndexNow();
      });
    }
  }
  next();
});

// GET herkese açıktır; istisnalar: contact_messages (yalnızca admin okur), settings
// (anonim için yalnızca PUBLIC_SETTINGS_KEYS) ve yukarıdaki PUBLISH_FILTERS tabloları
// (anonim için yalnızca yayınlanmış satırlar).
app.get(
  "/api/db/:table",
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    if (table === INSERT_ONLY_PUBLIC_TABLE) {
      const session = getSessionFromRequest(req);
      if (!session || session.role !== "admin") {
        throw new HttpError(401, "Yetkiniz yok, lütfen giriş yapın");
      }
    }

    const select = safeSelect(req.query.select ? String(req.query.select) : "*");
    let { whereClause, params } = buildWhereClause(req.query);
    const orderField = req.query.order ? sanitizeField(String(req.query.order)) : null;
    const orderDirection = String(req.query.orderDirection || "asc").toUpperCase() === "DESC" ? "DESC" : "ASC";
    // Sınır verilmezse (veya geçersizse) en fazla 1000 satır döner; sınırsız sorgu yok.
    const requestedLimit = parseInt(String(req.query.limit || ""), 10);
    const limit = requestedLimit > 0 ? Math.min(requestedLimit, 1000) : 1000;

    // settings holds a mix of public site content (contact info, map
    // embed) and admin-only display values. An unauthenticated caller never
    // sees a row outside PUBLIC_SETTINGS_KEYS, no matter what select/where it
    // asked for - this is enforced here, not left to the frontend to respect.
    if (table === "settings") {
      const session = getSessionFromRequest(req);
      if (!session || session.role !== "admin") {
        const allowedKeys = [...PUBLIC_SETTINGS_KEYS];
        const placeholder = `$${params.length + 1}`;
        whereClause = whereClause
          ? `${whereClause} AND "key" = ANY(${placeholder})`
          : `WHERE "key" = ANY(${placeholder})`;
        params = [...params, allowedKeys];
      }
    }

    // Taslak / yayınlanmamış içerik yalnızca admin'e görünür. Bu süzme önceden
    // yalnızca sitede (tarayıcıda) yapılıyordu; API doğrudan çağrılınca taslaklar sızıyordu.
    if (PUBLISH_FILTERS[table]) {
      const session = getSessionFromRequest(req);
      if (!session || session.role !== "admin") {
        const [statusCol, publishedVal] = PUBLISH_FILTERS[table];
        const placeholder = `$${params.length + 1}`;
        const cond = `"${statusCol}" = ${placeholder}`;
        whereClause = whereClause ? `${whereClause} AND ${cond}` : `WHERE ${cond}`;
        params = [...params, publishedVal];
      }
    }

    if (trashEnabled && SOFT_DELETE_TABLES.has(table)) {
      const session = getSessionFromRequest(req);
      const wantTrash = req.query.trash === "1" && session && session.role === "admin";
      const cond = wantTrash ? `"deleted_at" IS NOT NULL` : `"deleted_at" IS NULL`;
      whereClause = whereClause ? `${whereClause} AND ${cond}` : `WHERE ${cond}`;
    }

    if (req.query.head === "true" && String(req.query.count) === "exact") {
      const countResult = await queryDatabase(`SELECT COUNT(*) AS count FROM "${table}" ${whereClause}`, params);
      return res.json({ data: [], count: Number(countResult.rows[0]?.count ?? 0), error: null });
    }

    let query = `SELECT ${select} FROM "${table}" ${whereClause}`;
    if (orderField) query += ` ORDER BY "${orderField}" ${orderDirection}`;
    if (limit) query += ` LIMIT ${limit}`;

    const result = await queryDatabase(query, params);
    if (req.query.single === "true") {
      return res.json({ data: result.rows[0] ?? null, error: null });
    }
    return res.json({ data: result.rows, error: null });
  }),
);

// Everything below mutates data. contact_messages allows public INSERT only;
// every other write requires an admin session.
const gateWrite = (req, res, next) => {
  const table = req.params.table;
  if (table === INSERT_ONLY_PUBLIC_TABLE && req.method === "POST" && !req.path.endsWith("/upsert")) {
    return next(); // public contact-form submission
  }
  return requireAdmin(req, res, next);
};

app.post(
  "/api/db/:table",
  writeLimiter,
  gateWrite,
  (req, res, next) => {
    // Extra-strict, dedicated limiter for the public, unauthenticated
    // contact form path only - admin writes to other tables keep the
    // regular writeLimiter above.
    if (req.params.table === INSERT_ONLY_PUBLIC_TABLE) {
      return contactFormLimiter(req, res, next);
    }
    return next();
  },
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    const payload = req.body;
    let entries = Array.isArray(payload) ? payload : [payload];
    if (table === INSERT_ONLY_PUBLIC_TABLE && entries.length > 1) {
      // The public contact form should only ever submit one message at a
      // time. Without this cap, a single request could smuggle in an array
      // of hundreds of rows, inserting them all and firing an email for
      // each one - bypassing the rate limiter above entirely.
      throw new HttpError(400, "Tek seferde yalnızca bir kayıt eklenebilir");
    }
    if (entries.length === 0 || !entries[0] || typeof entries[0] !== "object") {
      throw new HttpError(400, "Eklenecek veri bulunamadı");
    }
    if (table === INSERT_ONLY_PUBLIC_TABLE) {
      // Herkese açık iletişim formu: yalnızca bilinen alanlar ve makul uzunluklar kabul
      // edilir (id, created_at, is_read gibi alanlar istemciden set edilemez).
      const limits = { name: 200, email: 200, phone: 50, subject: 300, message: 5000 };
      entries = entries.map((item) => {
        const clean = {};
        for (const [field, max] of Object.entries(limits)) {
          if (item[field] !== undefined && item[field] !== null) clean[field] = String(item[field]).slice(0, max);
        }
        return clean;
      });
      if (!entries[0].name || !entries[0].email || !entries[0].message) {
        throw new HttpError(400, "Ad, e-posta ve mesaj zorunludur");
      }
    }
    const columns = Object.keys(entries[0]).map(sanitizeField);
    const values = [];
    const placeholders = entries
      .map((item, rowIndex) =>
        `(${columns.map((_, columnIndex) => `$${rowIndex * columns.length + columnIndex + 1}`).join(",")})`,
      )
      .join(",");
    for (const item of entries) {
      for (const column of columns) values.push(item[column]);
    }
    const query = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(",")}) VALUES ${placeholders} RETURNING *`;
    const result = await queryDatabase(query, values);

    if (table === INSERT_ONLY_PUBLIC_TABLE) {
      result.rows.forEach((row) => notifyNewContactMessage(row));
    }

    return res.json({ data: result.rows, error: null });
  }),
);

app.post(
  "/api/db/:table/upsert",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    const onConflict = req.query.onConflict ? sanitizeField(String(req.query.onConflict)) : null;
    const payload = req.body;
    const entries = Array.isArray(payload) ? payload : [payload];
    if (!onConflict) throw new HttpError(400, "onConflict parametresi gereklidir");
    if (entries.length === 0) throw new HttpError(400, "Eklenecek veri bulunamadı");

    const columns = Object.keys(entries[0]).map(sanitizeField);
    const values = [];
    const placeholders = entries
      .map((item, rowIndex) =>
        `(${columns.map((_, columnIndex) => `$${rowIndex * columns.length + columnIndex + 1}`).join(",")})`,
      )
      .join(",");
    for (const item of entries) {
      for (const column of columns) values.push(item[column]);
    }
    const updates = columns.map((col) => `"${col}" = EXCLUDED."${col}"`).join(", ");
    const query = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(",")}) VALUES ${placeholders} ON CONFLICT ("${onConflict}") DO UPDATE SET ${updates} RETURNING *`;
    const result = await queryDatabase(query, values);
    return res.json({ data: result.rows, error: null });
  }),
);

app.put(
  "/api/db/:table/:id",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    const id = req.params.id;
    const payload = req.body;
    const columns = Object.keys(payload || {}).map(sanitizeField);
    if (columns.length === 0) throw new HttpError(400, "Güncellenecek veri bulunamadı");
    const setClause = columns.map((column, index) => `"${column}" = $${index + 1}`).join(", ");
    const values = columns.map((column) => payload[column]);
    values.push(id);
    const query = `UPDATE "${table}" SET ${setClause} WHERE id = $${values.length} RETURNING *`;
    const result = await queryDatabase(query, values);
    return res.json({ data: result.rows, error: null });
  }),
);

app.delete(
  "/api/db/:table/:id",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    if (trashEnabled && SOFT_DELETE_TABLES.has(table)) {
      const moved = await queryDatabase(
        `UPDATE "${table}" SET "deleted_at" = now() WHERE id = $1 AND "deleted_at" IS NULL RETURNING *`,
        [req.params.id],
      );
      return res.json({ data: moved.rows, error: null });
    }
    const result = await queryDatabase(`DELETE FROM "${table}" WHERE id = $1 RETURNING *`, [req.params.id]);
    return res.json({ data: result.rows, error: null });
  }),
);

app.delete(
  "/api/db/:table",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    const { whereClause, params } = buildWhereClause(req.query);
    if (!whereClause) throw new HttpError(400, "Silme işlemi için filtre gereklidir");
    if (trashEnabled && SOFT_DELETE_TABLES.has(table)) {
      const moved = await queryDatabase(
        `UPDATE "${table}" SET "deleted_at" = now() ${whereClause} AND "deleted_at" IS NULL RETURNING *`,
        params,
      );
      return res.json({ data: moved.rows, error: null });
    }
    const result = await queryDatabase(`DELETE FROM "${table}" ${whereClause} RETURNING *`, params);
    return res.json({ data: result.rows, error: null });
  }),
);

// Çöp kutusundaki kayıtları listeler, geri alır ya da kalıcı siler (admin).
app.get(
  "/api/trash",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    if (!trashEnabled) return res.json({ data: { enabled: false, items: [] }, error: null });
    const items = [];
    for (const table of SOFT_DELETE_TABLES) {
      const c = TRASH_COLUMNS[table];
      const result = await queryDatabase(
        `SELECT id, "${c.title}" AS title,
                CASE WHEN left("${c.image}", 5) = 'data:' THEN NULL ELSE "${c.image}" END AS image,
                "deleted_at" AS deleted_at
           FROM "${table}" WHERE "deleted_at" IS NOT NULL`,
      );
      result.rows.forEach((row) =>
        items.push({ table, label: c.label, id: row.id, title: row.title, image: row.image, deleted_at: row.deleted_at }),
      );
    }
    items.sort((a, b) => new Date(b.deleted_at).getTime() - new Date(a.deleted_at).getTime());
    return res.json({ data: { enabled: true, retentionDays: TRASH_RETENTION_DAYS, items }, error: null });
  }),
);

app.post(
  "/api/trash/:table/:id/restore",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    if (!trashEnabled || !SOFT_DELETE_TABLES.has(table)) throw new HttpError(400, "Bu kayıt türü geri alınamaz");
    const result = await queryDatabase(
      `UPDATE "${table}" SET "deleted_at" = NULL WHERE id = $1 AND "deleted_at" IS NOT NULL RETURNING id`,
      [req.params.id],
    );
    if (result.rowCount === 0) throw new HttpError(404, "Kayıt çöp kutusunda bulunamadı");
    return res.json({ data: { success: true }, error: null });
  }),
);

app.delete(
  "/api/trash/:table/:id",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const table = sanitizeTable(req.params.table);
    if (!trashEnabled || !SOFT_DELETE_TABLES.has(table)) throw new HttpError(400, "Bu kayıt türü silinemez");
    const result = await queryDatabase(
      `DELETE FROM "${table}" WHERE id = $1 AND "deleted_at" IS NOT NULL RETURNING id`,
      [req.params.id],
    );
    if (result.rowCount === 0) throw new HttpError(404, "Kayıt çöp kutusunda bulunamadı");
    return res.json({ data: { success: true }, error: null });
  }),
);

app.delete(
  "/api/trash",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (_req, res) => {
    if (!trashEnabled) throw new HttpError(400, "Çöp kutusu etkin değil");
    let removed = 0;
    for (const table of SOFT_DELETE_TABLES) {
      const result = await queryDatabase(`DELETE FROM "${table}" WHERE "deleted_at" IS NOT NULL`);
      removed += result.rowCount || 0;
    }
    return res.json({ data: { removed }, error: null });
  }),
);

// --- Görsel yükleme (base64 -> gerçek dosya) -------------------------------
// Önceden yüklenen kapak görselleri ve içerik-içi görseller doğrudan base64
// olarak veritabanına gömülüyordu: veritabanını şişiriyor, sayfayı
// yavaşlatıyor ve WhatsApp/Facebook gibi paylaşım botlarının görseli
// getirememesine (gerçek bir URL olmadığı için) sebep oluyordu. Bu uç nokta,
// admin panelinden gönderilen base64 görseli gerçek bir dosyaya çevirip
// herkese açık bir URL döndürür.
const UPLOADS_DIR = path.join(__dirname, "..", "uploads");
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
const ALLOWED_UPLOAD_MIME = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.ms-powerpoint": "ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
};
const MAX_UPLOAD_BYTES = 15 * 1024 * 1024; // 15MB (rapor/PDF dosyaları görsellerden büyük olabiliyor)

// Bir buffer'ı benzersiz bir isimle uploads/ klasörüne yazıp herkese açık
// URL'ini döner - hem /api/upload hem de aşağıdaki Word dönüştürme (içine
// gömülü görseller için) tarafından ortak kullanılır.
const saveBufferToUploads = async (buffer, extension) => {
  const filename = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}.${extension}`;
  await fs.promises.writeFile(path.join(UPLOADS_DIR, filename), buffer);
  // Medya kütüphanesi küçük önizlemesi önceden hazırlansın (yanıtı beklemeden, arka planda).
  if (/^(png|jpe?g|webp|gif|bmp)$/i.test(extension)) void ensureThumb(filename).catch(() => {});
  return `/uploads/${filename}`;
};

app.post(
  "/api/upload",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { data } = req.body || {};
    if (typeof data !== "string" || !data.startsWith("data:")) {
      throw new HttpError(400, "Geçersiz dosya verisi");
    }

    const match = data.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      throw new HttpError(400, "Geçersiz base64 formatı");
    }
    const [, mime, base64Payload] = match;
    const extension = ALLOWED_UPLOAD_MIME[mime];
    if (!extension) {
      throw new HttpError(400, "Desteklenmeyen dosya türü");
    }

    const buffer = Buffer.from(base64Payload, "base64");
    if (buffer.length > MAX_UPLOAD_BYTES) {
      throw new HttpError(400, `Dosya çok büyük (max ${MAX_UPLOAD_BYTES / 1024 / 1024}MB)`);
    }

    return res.json({ data: { url: await saveBufferToUploads(buffer, extension) }, error: null });
  }),
);

// --- Yönetim işlem günlüğü ---------------------------------------------------
// Admin panelinde kimin neyi eklediği/güncellediği/sildiği. Eskiden yalnızca
// o tarayıcının localStorage'ında tutuluyordu (başka cihazda/tarayıcıda görünmez,
// kullanıcı adı sahteydi). Artık veritabanında, oturumdaki gerçek e-posta ile tutulur.
const ACTIVITY_ACTIONS = new Set(["create", "update", "delete", "publish", "unpublish"]);
const ACTIVITY_TYPES = new Set(["event", "news", "blog", "project", "file", "category", "welcome-modal", "activity", "board", "settings"]);
const ACTIVITY_KEEP_ROWS = 1000;
let activityLogEnabled = false;

(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS activity_log (
        id BIGSERIAL PRIMARY KEY,
        action TEXT NOT NULL,
        content_type TEXT NOT NULL,
        content_title TEXT NOT NULL DEFAULT '',
        user_email TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    activityLogEnabled = true;
  } catch (err) {
    console.warn(
      "İşlem günlüğü kapalı: activity_log tablosu oluşturulamadı (" + err.message + "). " +
        "SQL'i postgres ile çalıştırın: CREATE TABLE activity_log (id BIGSERIAL PRIMARY KEY, action TEXT NOT NULL, content_type TEXT NOT NULL, content_title TEXT NOT NULL DEFAULT '', user_email TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()); GRANT ALL ON activity_log TO <uygulama_kullanıcısı>; GRANT USAGE, SELECT ON SEQUENCE activity_log_id_seq TO <uygulama_kullanıcısı>;",
    );
  }
})();

app.post(
  "/api/activity-log",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!activityLogEnabled) return res.json({ data: { logged: false }, error: null });
    const { action, contentType, contentTitle } = req.body || {};
    if (!ACTIVITY_ACTIONS.has(action) || !ACTIVITY_TYPES.has(contentType)) {
      throw new HttpError(400, "Geçersiz işlem kaydı");
    }
    const title = String(contentTitle || "").slice(0, 200);
    await queryDatabase(
      `INSERT INTO activity_log (action, content_type, content_title, user_email) VALUES ($1, $2, $3, $4)`,
      [action, contentType, title, req.session.email || ""],
    );
    // Tablo sonsuza kadar büyümesin: yalnızca son ACTIVITY_KEEP_ROWS kayıt tutulur.
    await queryDatabase(
      `DELETE FROM activity_log WHERE id <= (SELECT id FROM activity_log ORDER BY id DESC OFFSET $1 LIMIT 1)`,
      [ACTIVITY_KEEP_ROWS],
    );
    return res.json({ data: { logged: true }, error: null });
  }),
);

// --- Etkinlik "Kayıt Ol" tıklamaları ------------------------------------------
// Kayıt formu Google Form'da (siteden ayrı), bu yüzden gerçek kayıt/başvuru sayısını siteden
// bilemeyiz. Bunun yerine herkese açık etkinlik sayfasındaki "Kayıt Ol" butonuna kaç kez
// (ve kaç farklı ziyaretçi tarafından) basıldığı kendi veritabanımızda sayılır; admin panelinde
// etkinlik listesinde gösterilir. Ziyaretçi, IP + tarayıcı bilgisinden tuzlanmış tek yönlü
// özet (hash) ile ayırt edilir; IP/tarayıcı bilgisi saklanmaz. Aynı ziyaretçinin aynı etkinlik
// için 10 dk içindeki tekrar tıklaması sayıyı şişirmesin diye tek sayılır.
let registerClicksEnabled = false;
(async () => {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS event_register_clicks (
        id BIGSERIAL PRIMARY KEY,
        event_id INTEGER NOT NULL,
        visitor_hash TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
    await pool.query(`CREATE INDEX IF NOT EXISTS event_register_clicks_event_idx ON event_register_clicks (event_id, visitor_hash)`);
    registerClicksEnabled = true;
  } catch (err) {
    console.warn(
      "Kayıt tıklama sayacı kapalı: event_register_clicks tablosu oluşturulamadı (" + err.message + "). " +
        "SQL'i postgres ile çalıştırın: CREATE TABLE event_register_clicks (id BIGSERIAL PRIMARY KEY, event_id INTEGER NOT NULL, visitor_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()); CREATE INDEX event_register_clicks_event_idx ON event_register_clicks (event_id, visitor_hash); GRANT ALL ON event_register_clicks TO <uygulama_kullanıcısı>; GRANT USAGE, SELECT ON SEQUENCE event_register_clicks_id_seq TO <uygulama_kullanıcısı>;",
    );
  }
})();
const registerClickLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: { message: "Çok fazla istek." } },
});
app.post(
  "/api/track/event-register",
  registerClickLimiter,
  asyncHandler(async (req, res) => {
    // Sayaç hatası ziyaretçiyi asla etkilemesin: her durumda 204 döner.
    try {
      if (!registerClicksEnabled) return res.status(204).end();
      const eventId = parseInt(String(req.body?.eventId), 10);
      if (!Number.isInteger(eventId) || eventId < 1 || eventId > 2147483647) return res.status(204).end();
      const exists = await queryDatabase(`SELECT 1 FROM "events" WHERE id = $1${trashEnabled ? ' AND "deleted_at" IS NULL' : ""}`, [eventId]);
      if (!exists.rows.length) return res.status(204).end();
      const visitor = crypto
        .createHash("sha256")
        .update(`${req.ip}|${req.get("user-agent") || ""}|${SESSION_SECRET}`)
        .digest("hex")
        .slice(0, 32);
      const recent = await queryDatabase(
        `SELECT 1 FROM event_register_clicks WHERE event_id = $1 AND visitor_hash = $2 AND created_at > now() - interval '10 minutes' LIMIT 1`,
        [eventId, visitor],
      );
      if (!recent.rows.length) {
        await queryDatabase(`INSERT INTO event_register_clicks (event_id, visitor_hash) VALUES ($1, $2)`, [eventId, visitor]);
      }
    } catch (error) {
      console.warn("Kayıt tıklaması kaydedilemedi:", error.message);
    }
    return res.status(204).end();
  }),
);
app.get(
  "/api/event-register-counts",
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!registerClicksEnabled) return res.json({ data: {}, enabled: false, error: null });
    const result = await queryDatabase(
      `SELECT event_id, COUNT(*)::int AS total, COUNT(DISTINCT visitor_hash)::int AS visitors FROM event_register_clicks GROUP BY event_id`,
    );
    const data = {};
    for (const r of result.rows) data[r.event_id] = { total: r.total, visitors: r.visitors, daily: [] };
    // Gün gün döküm (Türkiye saatine göre gün), en yeni gün başta.
    const daily = await queryDatabase(
      `SELECT event_id, to_char(created_at AT TIME ZONE 'Europe/Istanbul', 'YYYY-MM-DD') AS day,
              COUNT(*)::int AS total, COUNT(DISTINCT visitor_hash)::int AS visitors
         FROM event_register_clicks GROUP BY event_id, day ORDER BY day DESC`,
    );
    for (const r of daily.rows) {
      if (data[r.event_id]) data[r.event_id].daily.push({ day: r.day, total: r.total, visitors: r.visitors });
    }
    return res.json({ data, enabled: true, error: null });
  }),
);

app.get(
  "/api/activity-log",
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!activityLogEnabled) return res.json({ data: [], error: null });
    const limit = Math.min(Math.max(parseInt(String(req.query.limit || "50"), 10) || 50, 1), 200);
    const result = await queryDatabase(
      `SELECT id, action, content_type, content_title, user_email, created_at FROM activity_log ORDER BY id DESC LIMIT $1`,
      [limit],
    );
    return res.json({
      data: result.rows.map((r) => ({
        id: Number(r.id),
        action: r.action,
        contentType: r.content_type,
        contentTitle: r.content_title,
        user: r.user_email,
        timestamp: r.created_at,
      })),
      error: null,
    });
  }),
);

// Medya kütüphanesi: uploads/ klasöründeki TÜM görselleri (hangi içeriğe
// bağlı olursa olsun, hiç kullanılmayanlar dahil) listeler. Sadece admin.
const MEDIA_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"]);
// Her yüklenmiş dosyanın hangi içeriklerde kullanıldığını (kapak, slider, yazı içi görsel,
// yönetim kurulu, ayar sayfaları) tek taramada çıkarır: dosya adı -> [{ type, title, where }].
const collectMediaUsage = async () => {
  const usage = new Map();
  const add = (name, type, title, where) => {
    const list = usage.get(name) || [];
    if (!list.some((u) => u.type === type && u.title === title && u.where === where)) list.push({ type, title, where });
    usage.set(name, list);
  };
  const scan = (value, type, title, where) => {
    if (typeof value !== "string" || !value.includes("/uploads/")) return;
    for (const m of value.matchAll(/\/uploads\/([\w.-]+)/g)) add(m[1], type, title, where);
  };
  const existing = await queryDatabase(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`);
  const cols = new Set(existing.rows.map((r) => `${r.table_name}.${r.column_name}`));
  const sources = [
    { table: "news", type: "news", title: "baslik", cover: ["gorsel"], slider: ["slider_gorsel"], html: ["icerik"] },
    { table: "events", type: "event", title: "baslik", cover: ["gorsel"], slider: ["slider_gorsel"], html: ["icerik"] },
    { table: "blog", type: "blog", title: "title", cover: ["image", "author_image"], slider: ["sliderImage"], html: ["content"] },
    { table: "projects", type: "project", title: "title", cover: ["image"], slider: ["sliderImage"], html: ["content"] },
    { table: "board", type: "board", title: "name", cover: ["image"], slider: [], html: [] },
  ];
  for (const src of sources) {
    const wanted = [
      ...src.cover.map((c) => [c, "Kapak"]),
      ...src.slider.map((c) => [c, "Slider"]),
      ...src.html.map((c) => [c, "İçerik"]),
    ].filter(([c]) => cols.has(`${src.table}.${c}`));
    if (!wanted.length || !cols.has(`${src.table}.${src.title}`)) continue;
    const select = [src.title, ...wanted.map(([c]) => c)].map((c) => `"${c}"`).join(", ");
    const rows = await queryDatabase(`SELECT ${select} FROM "${src.table}"`);
    for (const row of rows.rows) {
      for (const [c, where] of wanted) scan(row[c], src.type, String(row[src.title] || ""), src.type === "blog" && c === "author_image" ? "Yazar fotoğrafı" : where);
    }
  }
  const settingsRows = await queryDatabase(`SELECT "key", value FROM settings WHERE value LIKE '%/uploads/%'`);
  for (const row of settingsRows.rows) {
    const label = { faaliyet_pages: "Faaliyetlerimiz sayfası", faaliyet_posts: "Faaliyetlerimiz yazıları", welcome_modal: "Açılış penceresi" }[row.key] || `Ayar: ${row.key}`;
    scan(row.value, "setting", label, "");
  }
  return usage;
};
app.get(
  "/api/media",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const names = await fs.promises.readdir(UPLOADS_DIR);
    const usage = await collectMediaUsage().catch((error) => {
      console.warn("[media] kullanım yerleri taranamadı:", error.message);
      return new Map();
    });
    const items = [];
    for (const name of names) {
      if (!MEDIA_IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) continue;
      const stat = await fs.promises.stat(path.join(UPLOADS_DIR, name));
      if (!stat.isFile()) continue;
      items.push({ url: `/uploads/${name}`, name, size: stat.size, modified: stat.mtimeMs, usedIn: usage.get(name) || [] });
    }
    items.sort((a, b) => b.modified - a.modified);
    return res.json({ data: items, error: null });
  }),
);

// Medya kütüphanesi küçük önizlemeleri: orijinaller 1-3 MB olabildiği için seçici penceresinde
// hepsini tam boyutta yüklemek tarayıcıyı kasıyordu. İlk istekte 320x320 JPEG üretilip
// uploads/.thumbs/ altında kalıcı saklanır (dosya adı benzersiz olduğu için önbellek güvenli).
// Üretim tek tek (sıraya alınarak) yapılır ki sunucu CPU'su dolmasın; hata olursa orijinale yönlendirilir.
const THUMBS_DIR = path.join(UPLOADS_DIR, ".thumbs");
let thumbQueue = Promise.resolve();
const thumbPathFor = (name) => path.join(THUMBS_DIR, `${name}.jpg`);
// Küçük önizleme yoksa üretir (sıraya alınarak, aynı anda tek iş). Başarıda true döner.
const ensureThumb = (name) => {
  const thumb = thumbPathFor(name);
  const original = path.join(UPLOADS_DIR, name);
  if (fs.existsSync(thumb)) return Promise.resolve(true);
  if (!thumbResize || !fs.existsSync(original)) return Promise.resolve(false);
  const job = thumbQueue.then(async () => {
    if (fs.existsSync(thumb)) return true;
    const buf = await thumbResize(await fs.promises.readFile(original));
    await fs.promises.mkdir(THUMBS_DIR, { recursive: true });
    await fs.promises.writeFile(thumb, buf);
    return true;
  });
  thumbQueue = job.catch(() => {});
  return job;
};
// Sunucu açılınca eksik küçük önizlemeleri arka planda, işlemciyi yormadan (aralıklı) tamamlar.
const backfillThumbs = async () => {
  if (!thumbResize) return;
  try {
    const names = (await fs.promises.readdir(UPLOADS_DIR)).filter((n) => MEDIA_IMAGE_EXTENSIONS.has(path.extname(n).toLowerCase()));
    let made = 0;
    for (const name of names) {
      if (fs.existsSync(thumbPathFor(name))) continue;
      try {
        if (await ensureThumb(name)) made += 1;
      } catch {
        /* bozuk görsel: atla */
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    if (made) console.log(`[media-thumb] ${made} küçük önizleme hazırlandı.`);
  } catch (error) {
    console.warn("[media-thumb] önceden hazırlama atlandı:", error.message);
  }
};
setTimeout(() => void backfillThumbs(), 20000);
app.get(
  "/api/media-thumb/:name",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const name = String(req.params.name || "");
    if (!/^[\w.-]+$/.test(name) || !MEDIA_IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) return res.status(400).end();
    let ok = false;
    try {
      ok = await ensureThumb(name);
    } catch {
      ok = false;
    }
    if (!ok) return res.redirect(302, `/uploads/${name}`);
    res.setHeader("Cache-Control", "private, max-age=2592000, immutable");
    res.type("image/jpeg");
    // ".thumbs" gizli klasör olduğu için dotfiles izni şart (yoksa Express 404 NotFoundError verir).
    return res.sendFile(thumbPathFor(name), { dotfiles: "allow" });
  }),
);

// Medya kütüphanesinden görsel silme. Dosya uploads/ klasöründen silinir ve
// siteye yayında olan her yerdeki kullanımı varsayılan logolu görselle
// değiştirilir (kapak görselleri, yazı içindeki görseller, yönetim kurulu
// fotoğrafı). Slider'a özel görseller boşaltılır; slider zaten kapak görseline
// (artık varsayılan görsel) geri döner.
const DEFAULT_SITE_IMAGE = "/varsayilan-gorsel.png";
app.delete(
  "/api/media",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const name = String((req.body || {}).name || "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes("..")) {
      throw new HttpError(400, "Geçersiz dosya adı");
    }
    if (!MEDIA_IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase())) {
      throw new HttpError(400, "Yalnızca görseller silinebilir");
    }

    const like = `%/uploads/${name.replace(/[\\%_]/g, "\\$&")}`;
    const regex = `(https?://[^/"'\\s]+)?/uploads/${name.replace(/[.\-]/g, "\\$&")}`;

    // [tablo, kolon, yerine konacak değer] - kolon adları tırnaklıdır.
    const coverColumns = [
      ["news", "gorsel"],
      ["events", "gorsel"],
      ["blog", "image"],
      ["projects", "image"],
      ["board", "image"],
    ];
    const sliderColumns = [
      ["news", "slider_gorsel"],
      ["events", "slider_gorsel"],
      ["blog", "sliderImage"],
      ["projects", "sliderImage"],
    ];
    const htmlColumns = [
      ["news", "icerik"],
      ["events", "icerik"],
      ["blog", "content"],
      ["projects", "content"],
    ];

    // Şemada olmayan kolonlar (ör. eski kurulumlarda slider kolonları) atlanır; böylece
    // eksik bir kolon silmeyi engellemez.
    const existing = await queryDatabase(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`,
    );
    const existingColumns = new Set(existing.rows.map((r) => `${r.table_name}.${r.column_name}`));
    const onlyExisting = (list) => list.filter(([table, col]) => existingColumns.has(`${table}.${col}`));

    // Tüm güncellemeler tek bir işlemde (transaction) yapılır: biri başarısız olursa
    // hiçbiri uygulanmaz ve dosya SİLİNMEZ; panel de "başarılı" demez.
    let affected = 0;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const run = async (sql, params) => {
        const result = await client.query(sql, params);
        affected += result.rowCount || 0;
      };

      for (const [table, col] of onlyExisting(coverColumns)) {
        await run(`UPDATE "${table}" SET "${col}" = $1 WHERE "${col}" LIKE $2`, [DEFAULT_SITE_IMAGE, like]);
      }
      for (const [table, col] of onlyExisting(sliderColumns)) {
        await run(`UPDATE "${table}" SET "${col}" = NULL WHERE "${col}" LIKE $1`, [like]);
      }
      for (const [table, col] of onlyExisting(htmlColumns)) {
        await run(
          `UPDATE "${table}" SET "${col}" = regexp_replace("${col}", $1, $2, 'g') WHERE "${col}" LIKE $3`,
          [regex, DEFAULT_SITE_IMAGE, `%/uploads/${name.replace(/[\\%_]/g, "\\$&")}%`],
        );
      }
      // Ayarlarda saklanan sayfa içerikleri (Faaliyetlerimiz sayfa görseli/metni, açılış penceresi).
      await run(
        `UPDATE settings SET value = regexp_replace(value, $1, $2, 'g') WHERE "key" = ANY($3) AND value LIKE $4`,
        [regex, DEFAULT_SITE_IMAGE, ["faaliyet_pages", "faaliyet_posts", "welcome_modal"], `%/uploads/${name.replace(/[\\%_]/g, "\\$&")}%`],
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      console.error("Medya silme güncellemesi başarısız:", err.message);
      throw new HttpError(500, "Görsel kullanım yerleri güncellenemedi; dosya silinmedi");
    } finally {
      client.release();
    }

    try {
      await fs.promises.unlink(path.join(UPLOADS_DIR, name));
      await fs.promises.unlink(thumbPathFor(name)).catch(() => {});
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }

    return res.json({ data: { success: true, updatedRecords: affected }, error: null });
  }),
);

// --- Word (.docx) belgesini içerik editörü HTML'ine çevirme ----------------
// Admin, içeriği (resimler dahil) doğrudan Word'de yazıp tek bir .docx
// dosyası olarak yükleyebilir - Word'ün kendi olgun resim/biçimlendirme
// araçlarını yeniden icat etmek yerine kullanıyoruz. Belgedeki her gömülü
// görsel gerçek bir dosyaya kaydedilip HTML'de gerçek bir URL ile
// referans veriliyor (base64 olarak kalmıyor).
app.post(
  "/api/upload/docx-to-html",
  writeLimiter,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { data } = req.body || {};
    if (typeof data !== "string" || !data.startsWith("data:")) {
      throw new HttpError(400, "Geçersiz dosya verisi");
    }
    const match = data.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
      throw new HttpError(400, "Geçersiz base64 formatı");
    }
    const [, , base64Payload] = match;
    const buffer = Buffer.from(base64Payload, "base64");
    if (buffer.length > MAX_UPLOAD_BYTES) {
      throw new HttpError(400, `Dosya çok büyük (max ${MAX_UPLOAD_BYTES / 1024 / 1024}MB)`);
    }

    const imageHandler = mammoth.images.imgElement(async (image) => {
      const contentTypeToExt = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/gif": "gif",
        "image/bmp": "bmp",
      };
      const ext = contentTypeToExt[image.contentType] || "png";
      const imgBuffer = Buffer.from(await image.read("base64"), "base64");
      const url = await saveBufferToUploads(imgBuffer, ext);
      return { src: url };
    });

    const result = await mammoth.convertToHtml({ buffer }, { convertImage: imageHandler });
    let html = result.value;

    // mammoth, Word'de bir görsele belirlenen GÖRÜNTÜLEME boyutunu
    // (wp:extent) yok sayıp resmi ham/orijinal piksel boyutuyla
    // döndürüyor - bu da Word'de göründüğünden farklı (genelde daha
    // büyük/farklı en-boy oranlı) görünmesine sebep oluyordu. Bunu
    // .docx'in kendi XML'inden ayrıca okuyup, sırayla eşleştirerek HTML'e
    // geri uyguluyoruz.
    try {
      const zip = await JSZip.loadAsync(buffer);
      const documentXml = await zip.file("word/document.xml")?.async("string");
      if (documentXml) {
        const extents = [];
        const extentRegex = /<wp:extent\s+cx="(\d+)"\s+cy="(\d+)"/g;
        let m;
        while ((m = extentRegex.exec(documentXml)) !== null) {
          // EMU -> CSS piksel: 914400 EMU = 1 inç = 96px
          extents.push({
            width: Math.round(Number(m[1]) / 9525),
            height: Math.round(Number(m[2]) / 9525),
          });
        }

        if (extents.length > 0) {
          let imgIndex = 0;
          html = html.replace(/<img([^>]*?)\/?>/g, (full, attrs) => {
            const extent = extents[imgIndex];
            imgIndex += 1;
            if (!extent) return full;
            const cleanAttrs = attrs.replace(/\/\s*$/, "").trim();
            return `<img ${cleanAttrs} style="width: ${extent.width}px; height: ${extent.height}px;" />`;
          });
        }
      }
    } catch (err) {
      console.error("Word görsel boyutları okunamadı, varsayılan boyut kullanılacak:", err.message);
    }

    return res.json({ data: { html, warnings: result.messages }, error: null });
  }),
);
// uploads/ klasörü dist/ İÇİNDE DEĞİL - her "npm run build" dist/ klasörünü
// yeniden oluşturur ve içindekileri siler, uploads/ ayrı tutulmazsa her
// deploy'da tüm yüklenen görseller kaybolurdu.
// Yüklenen dosyaların adı zaten benzersiz (zaman damgası + rastgele hex),
// yani bir dosya yolu asla farklı bir içerikle değişmez - uzun süre
// cache'lenmesi güvenli.
app.use(
  "/uploads",
  express.static(UPLOADS_DIR, {
    setHeaders: (res) => res.setHeader("Cache-Control", "public, max-age=31536000, immutable"),
  }),
);

// --- Sosyal medya paylaşım önizlemeleri (WhatsApp, Facebook vb.) ----------
// Bu bir tek-sayfa uygulaması (SPA) olduğu için normalde her sayfa AYNI
// index.html'i (ve dolayısıyla aynı sabit og:image/og:title'ı) döndürür.
// WhatsApp/Facebook'un önizleme botları JavaScript çalıştırmadığı için
// React'in sayfa başlığını/görselini sonradan değiştirmesini hiç görmezler.
// Bu yüzden haber/etkinlik/proje/blog detay adresleri için, o içeriğe özel
// meta etiketleriyle DEĞİŞTİRİLMİŞ bir index.html döndürüyoruz - normal
// ziyaretçiler için site yine olağan şekilde çalışmaya devam ediyor,
// React üstüne binip render ediyor.
// ===== SEO MERKEZİ ===========================================================
// Yeni bir sayfa/içerik türü eklerken SEO için yapılacak TEK iş buraya bir kayıt eklemektir:
//  - Sabit sayfa  -> SITE_PAGES: başlık, açıklama, sitemap, "bilinen sayfa" (404 değil), isteğe bağlı bağlantı listesi
//  - İçerik türü  -> DETAIL_META_ROUTES: detay sayfası başlığı/açıklaması/görseli, JSON-LD, ekmek kırıntısı,
//                    düz metin içerik, sitemap ve IndexNow bildirimi (PUBLISH_FILTERS'a da eklenmeli)
// Faaliyetlerimiz sayfaları Ayarlar'dan geldiği için ayrı rotada (/faaliyetlerimiz/...) otomatik işlenir.
const SITE_PAGES = [
  { path: "/", changefreq: "daily", priority: "1.0", list: { table: "news", prefix: "/haber/", titleCol: "baslik", label: "Son haberler" } },
  { path: "/hakkimizda", changefreq: "monthly", priority: "0.9", crumb: "Hakkımızda", title: "Hakkımızda - SPOLDER Spor Politikaları Derneği", description: "SPOLDER Spor Politikaları Derneği hakkında: misyon, vizyon, değerler, yönetim kurulu ve kurumsal kimlik." },
  { path: "/haberler", changefreq: "daily", priority: "0.8", crumb: "Haberler", title: "Haberler - SPOLDER", description: "SPOLDER'den en güncel haberler, duyurular ve spor politikalarındaki gelişmeler.", list: { table: "news", prefix: "/haber/", titleCol: "baslik", label: "Haberler" } },
  { path: "/etkinlikler", changefreq: "weekly", priority: "0.8", crumb: "Etkinlikler", title: "Etkinlikler - SPOLDER", description: "Spor Politikaları Derneği'nin yaklaşan ve geçmiş etkinlikleri, eğitimleri ve toplantıları.", list: { table: "events", prefix: "/etkinlik/", titleCol: "baslik", label: "Etkinlikler" } },
  { path: "/projeler", changefreq: "monthly", priority: "0.8", crumb: "Projeler", title: "Projeler - SPOLDER", description: "Spor politikalarını geliştirmek için Spor Politikaları Derneği'nin (SPOLDER) yürüttüğü projeler.", list: { table: "projects", prefix: "/proje/", titleCol: "title", label: "Projeler" } },
  { path: "/blog", changefreq: "weekly", priority: "0.7", crumb: "Blog", title: "Blog - SPOLDER", description: "Spor politikaları, araştırmalar ve güncel gelişmeler hakkında uzman görüşleri ve analizler.", list: { table: "blog", prefix: "/blog/", titleCol: "title", label: "Blog yazıları" } },
  { path: "/yayinlar", changefreq: "monthly", priority: "0.7", crumb: "Yayınlar", title: "Yayınlar - SPOLDER", description: "SPOLDER'in hazırladığı raporlar, araştırmalar ve politika belgeleri." },
  { path: "/iletisim", changefreq: "yearly", priority: "0.6", crumb: "İletişim", title: "İletişim - SPOLDER", description: "SPOLDER ile iletişime geçin: adres, telefon, e-posta ve mesaj formu." },
  { path: "/gizlilik", changefreq: "yearly", priority: "0.3", crumb: "Gizlilik Politikası", title: "Gizlilik Politikası - SPOLDER", description: "SPOLDER web sitesi gizlilik politikası." },
  { path: "/kvkk", changefreq: "yearly", priority: "0.3", crumb: "KVKK Aydınlatma Metni", title: "KVKK Aydınlatma Metni - SPOLDER", description: "SPOLDER kişisel verilerin korunması (KVKK) aydınlatma metni." },
  // Arama sonuçları dizine alınmaz (sonsuz sayıda adres üretir).
  { path: "/search", sitemap: false, noindex: true, title: "Arama - SPOLDER", description: "SPOLDER sitesinde arama." },
];
const SITE_PAGE_BY_PATH = Object.fromEntries(SITE_PAGES.map((pg) => [pg.path, pg]));

const DETAIL_META_ROUTES = [
  { prefix: "/haber/", table: "news", titleCol: "baslik", descCol: "ozet", imageCol: "gorsel", bodyCol: "icerik", dateCol: "tarih", authorCol: "yazar", catCol: "kategori", ldType: "NewsArticle", sectionLabel: "Haberler", sectionPath: "/haberler" },
  { prefix: "/etkinlik/", table: "events", titleCol: "baslik", descCol: "ozet", imageCol: "gorsel", bodyCol: "icerik", dateCol: "tarih", locationCol: "konum", catCol: "kategori", ldType: "Event", sectionLabel: "Etkinlikler", sectionPath: "/etkinlikler" },
  { prefix: "/proje/", table: "projects", titleCol: "title", descCol: "description", imageCol: "image", bodyCol: "content", dateCol: "start_date", catCol: "category", ldType: "CreativeWork", sectionLabel: "Projeler", sectionPath: "/projeler" },
  { prefix: "/blog/", table: "blog", titleCol: "title", descCol: "excerpt", imageCol: "image", bodyCol: "content", dateCol: "date", authorCol: "author", catCol: "category", ldType: "BlogPosting", sectionLabel: "Blog", sectionPath: "/blog" },
];

// --- SEO yardımcıları --------------------------------------------------------
// Admin editörünün HTML'ini, arama/yapay zekâ botları için DÜZ METİN paragraflarına çevirir
// (etiketler atılır, yalnızca escape edilmiş metin yazılır; böylece XSS riski olmaz).
const decodeBasicEntities = (t) =>
  t
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
const htmlToParagraphs = (html, maxChars = 20000) => {
  const text = decodeBasicEntities(
    String(html || "")
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<\/(p|div|h[1-6]|li|blockquote|tr)>|<br\s*\/?>/gi, "\n")
      .replace(/<[^>]*>/g, " "),
  );
  const paras = text
    .split(/\n+/)
    .map((t) => t.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const out = [];
  let used = 0;
  for (const para of paras) {
    if (used + para.length > maxChars) break;
    out.push(para);
    used += para.length;
  }
  return out;
};
const toIsoDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const jsonLdTag = (obj) =>
  `<script type="application/ld+json">${JSON.stringify(obj).replace(/</g, "\\u003c")}</script>`;
const ORG_LD = { "@type": "Organization", "@id": "https://spolder.org/#organization", name: "SPOLDER", url: "https://spolder.org" };

const SITE_ORIGIN = "https://spolder.org";
const breadcrumbLd = (items) => ({
  "@context": "https://schema.org",
  "@type": "BreadcrumbList",
  itemListElement: items.map((it, i) => ({ "@type": "ListItem", position: i + 1, name: it.name, item: it.url })),
});
// Ekranda görünmeyen ama botların okuyabildiği blok (JavaScript'siz tarayıcılar için).
const hiddenForBots = (inner) =>
  `<div style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap">${inner}</div>`;
const articleFallback = (title, isoDate, paragraphs) =>
  `<article><h1>${escapeHtmlAttr(title)}</h1>` +
  (isoDate ? `<time datetime="${isoDate}">${isoDate.slice(0, 10)}</time>` : "") +
  paragraphs.map((t) => `<p>${escapeHtmlAttr(t)}</p>`).join("") +
  `</article>`;
// Tüm sayfalar için tek SEO uygulayıcısı: başlık, açıklama, anahtar kelime, OG/Twitter, canonical,
// robots, JSON-LD (dizi) ve botlar için düz metin içerik.
//  o = { title, ogTitle?, description?, keywords?, url, image?, ogType?, noindex?, ld?: object[], fallbackHtml? }
const applySeo = (html, o) => {
  const t = escapeHtmlAttr(o.title);
  const ot = escapeHtmlAttr(o.ogTitle || o.title);
  html = setMeta(html, /<title>.*?<\/title>/, `<title>${t}</title>`);
  html = setMeta(html, /<meta property="og:title" content=".*?"\s*\/>/, `<meta property="og:title" content="${ot}" />`);
  html = setMeta(html, /<meta name="twitter:title" content=".*?"\s*\/>/, `<meta name="twitter:title" content="${ot}" />`);
  if (o.description !== undefined) {
    const d = escapeHtmlAttr(o.description);
    html = setMeta(html, /<meta name="description" content=".*?"\s*\/>/, `<meta name="description" content="${d}" />`);
    html = setMeta(html, /<meta property="og:description" content=".*?"\s*\/>/, `<meta property="og:description" content="${d}" />`);
    html = setMeta(html, /<meta name="twitter:description" content=".*?"\s*\/>/, `<meta name="twitter:description" content="${d}" />`);
  }
  if (o.keywords) html = setMeta(html, /<meta name="keywords" content=".*?"\s*\/>/, `<meta name="keywords" content="${escapeHtmlAttr(o.keywords)}" />`);
  if (o.ogType) html = setMeta(html, /<meta property="og:type" content=".*?"\s*\/>/, `<meta property="og:type" content="${o.ogType}" />`);
  if (o.image) {
    html = setMeta(html, /<meta property="og:image" content=".*?"\s*\/>/, `<meta property="og:image" content="${escapeHtmlAttr(o.image)}" />`);
    html = setMeta(html, /<meta name="twitter:image" content=".*?"\s*\/>/, `<meta name="twitter:image" content="${escapeHtmlAttr(o.image)}" />`);
    if (o.image !== DEFAULT_OG_IMAGE) {
      // Sabit 1200x630 ölçüsü yalnızca varsayılan görsel ve sharp ile üretilen görsel için doğrudur.
      html = setMeta(html, /<meta property="og:image:alt" content=".*?"\s*\/>/, `<meta property="og:image:alt" content="${escapeHtmlAttr(o.ogTitle || o.title)}" />`);
      if (!o.imageSized) {
        html = html.replace(/\s*<meta property="og:image:width" content=".*?"\s*\/>/, "").replace(/\s*<meta property="og:image:height" content=".*?"\s*\/>/, "");
      }
    }
  }
  if (o.url) {
    html = setMeta(html, /<meta property="og:url" content=".*?"\s*\/>/, `<meta property="og:url" content="${escapeHtmlAttr(o.url)}" />`);
    html = setCanonical(html, o.url);
  }
  const extra = [];
  if (o.noindex) extra.push('<meta name="robots" content="noindex, follow" />');
  (o.ld || []).forEach((obj) => extra.push(jsonLdTag(obj)));
  if (extra.length) html = html.replace("</head>", () => `    ${extra.join("\n    ")}\n  </head>`);
  if (o.fallbackHtml) html = html.replace('<div id="root"></div>', () => `<div id="root">${hiddenForBots(o.fallbackHtml)}</div>`);
  return html;
};

// dist/index.html kısa süre bellekte tutulur (her istekte diskten okunmasın),
// ama deploy sonrası yeni dosya en geç 30 sn içinde görülür.
let indexHtmlCache = { html: null, at: 0 };
const readIndexHtml = async () => {
  if (indexHtmlCache.html && Date.now() - indexHtmlCache.at < 30000) return indexHtmlCache.html;
  const html = await fs.promises.readFile(path.join(__dirname, "..", "dist", "index.html"), "utf-8");
  indexHtmlCache = { html, at: Date.now() };
  return html;
};
// String.replace'in "$&", "$'" gibi özel dizileri yorumlamaması için fonksiyonla değiştirir.
const setMeta = (html, pattern, replacement) => html.replace(pattern, () => replacement);
const setCanonical = (html, url) =>
  setMeta(html, /<link rel="canonical" href=".*?"\s*\/>/, `<link rel="canonical" href="${escapeHtmlAttr(url)}" />`);
const DEFAULT_OG_IMAGE = "https://spolder.org/spolder-onizleme.png";
const escapeHtmlAttr = (v) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// --- Paylaşım (WhatsApp/Facebook) kapak görseli ------------------------------
// Paylaşım botları çok büyük, base64 (data:) ya da WebP/AVIF görselleri çoğu zaman
// göstermez ve sadece sitenin varsayılan logosuna düşer. Bu uç nokta kapak görselini
// 1200x630 JPEG'e (genelde < 200 KB) çevirip /og-image/<tür>/<id>.jpg olarak sunar.
// "sharp" kurulu değilse sessizce devre dışı kalır (ham görsel adresi kullanılır).
// Yeniden boyutlandırıcı: önce "sharp" (hızlı, yerel); bazı sunuculardaki eski/sanal CPU'larda
// hazır ikili dosyalar çalışmıyor (ör. "Unsupported CPU ... v2 microarchitecture"). O durumda
// tamamen JavaScript ile yazılmış "jimp"e düşülür (daha yavaş ama her yerde çalışır; sonuç
// önbelleğe alındığı için sorun olmaz). İkisi de yoksa özellik kapanır, ham görsel kullanılır.
// Her biri buffer alıp 1200x630 JPEG buffer'ı döndürür.
let ogResize = null;
let thumbResize = null; // medya kütüphanesi küçük önizlemeleri (320px genişlik)
try {
  const sharp = (await import("sharp")).default;
  await sharp({ create: { width: 2, height: 2, channels: 3, background: "#fff" } }).jpeg().toBuffer(); // yükleme/çalışma denemesi
  ogResize = (input) =>
    sharp(input, { failOn: "none" })
      .rotate()
      .resize(1200, 630, { fit: "cover", position: "attention" })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();
  thumbResize = (input) =>
    sharp(input, { failOn: "none" })
      .rotate()
      .resize(320, 320, { fit: "cover" })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 70 })
      .toBuffer();
} catch (error) {
  try {
    const { Jimp } = await import("jimp");
    ogResize = async (input) => {
      const img = await Jimp.read(input);
      img.cover({ w: 1200, h: 630 });
      return img.getBuffer("image/jpeg", { quality: 70 });
    };
    thumbResize = async (input) => {
      const img = await Jimp.read(input);
      img.cover({ w: 320, h: 320 });
      return img.getBuffer("image/jpeg", { quality: 65 });
    };
    console.warn(`[og-image] 'sharp' kullanılamadı (${String(error.message).split("\n")[0]}); 'jimp' kullanılıyor.`);
  } catch {
    console.warn("[og-image] 'sharp' ve 'jimp' yüklenemedi: paylaşım görselleri yeniden boyutlandırılmayacak (cd server && npm install).");
  }
}
const OG_IMAGE_ROUTES = { haber: "/haber/", etkinlik: "/etkinlik/", proje: "/proje/", blog: "/blog/" };
const OG_FIRST_IMG_RE = /<img[^>]+src=["']([^"']+)["']/i;
const ogImageCache = new Map(); // anahtar -> { buf, at }
const OG_CACHE_MAX = 60;
// Kapak adresini (data:, /uploads/..., tam URL) bir Buffer'a çevirir; olmazsa null.
const loadCoverBuffer = async (src) => {
  const v = String(src || "").trim();
  if (!v) return null;
  if (v.startsWith("data:")) {
    const m = v.match(/^data:image\/[\w.+-]+;base64,(.+)$/);
    return m ? Buffer.from(m[1], "base64") : null;
  }
  const local = v.match(/^(?:https?:\/\/(?:www\.)?spolder\.org)?\/uploads\/([\w.-]+)$/i);
  if (local) {
    try {
      return await fs.promises.readFile(path.join(UPLOADS_DIR, path.basename(local[1])));
    } catch {
      return null;
    }
  }
  return null; // dış kaynaklı görseller olduğu gibi kullanılır
};
const ogCoverSource = (item, route) => {
  const cover = String(item.image || "");
  if (cover) return cover;
  const m = String(item.body || "").match(OG_FIRST_IMG_RE); // kapak yoksa içerikteki ilk görsel
  return m ? m[1] : "";
};
app.get(
  /^\/og-image\/(haber|etkinlik|proje|blog)\/(\d{1,9})\.jpg$/,
  asyncHandler(async (req, res) => {
    const route = DETAIL_META_ROUTES.find((r) => r.prefix === OG_IMAGE_ROUTES[req.params[0]]);
    const id = req.params[1];
    if (!route || !ogResize) return res.redirect(302, DEFAULT_OG_IMAGE);
    const [statusCol, publishedVal] = PUBLISH_FILTERS[route.table];
    const result = await queryDatabase(
      `SELECT "${route.imageCol}" AS image, "${route.bodyCol}" AS body FROM "${route.table}" WHERE id = $1 AND "${statusCol}" = $2${trashEnabled ? ' AND "deleted_at" IS NULL' : ""}`,
      [id, publishedVal],
    );
    const item = result.rows[0];
    if (!item) return res.redirect(302, DEFAULT_OG_IMAGE);
    const src = ogCoverSource(item, route);
    const key = `${req.params[0]}:${id}:${crypto.createHash("sha1").update(src).digest("hex").slice(0, 12)}`;
    let entry = ogImageCache.get(key);
    if (!entry) {
      let input = await loadCoverBuffer(src);
      if (!input) return res.redirect(302, /^https?:\/\//i.test(src) ? src : DEFAULT_OG_IMAGE);
      let buf;
      try {
        buf = await ogResize(input);
      } catch {
        return res.redirect(302, DEFAULT_OG_IMAGE);
      }
      entry = { buf, at: Date.now() };
      if (ogImageCache.size >= OG_CACHE_MAX) ogImageCache.delete(ogImageCache.keys().next().value);
      ogImageCache.set(key, entry);
    }
    res.set({ "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=86400" });
    return res.send(entry.buf);
  }),
);

app.get(
  /^\/(haber|etkinlik|proje|blog)\/[^/]+\/?$/,
  asyncHandler(async (req, res, next) => {
    const route = DETAIL_META_ROUTES.find((r) => req.path.startsWith(r.prefix));
    const id = route ? req.path.slice(route.prefix.length).replace(/\/$/, "") : null;
    // 9 haneye kadar: çok büyük sayılar PostgreSQL int taşmasıyla 500 üretmesin.
    if (!route || !id || !/^\d{1,9}$/.test(id)) return next();

    let html;
    try {
      html = await readIndexHtml();
    } catch {
      return next(); // dist henüz yoksa (ör. dev ortamı) normal akışa düş
    }

    // Taslak içeriğin başlığı/görseli paylaşım önizlemesine sızmasın.
    const [statusCol, publishedVal] = PUBLISH_FILTERS[route.table];
    const extraCols = [
      route.bodyCol && `"${route.bodyCol}" AS body`,
      route.dateCol && `"${route.dateCol}" AS item_date`,
      route.authorCol && `"${route.authorCol}" AS author`,
      route.locationCol && `"${route.locationCol}" AS location`,
      route.catCol && `"${route.catCol}" AS category`,
    ].filter(Boolean);
    const result = await queryDatabase(
      `SELECT "${route.titleCol}" AS title, "${route.descCol}" AS description, "${route.imageCol}" AS image, ${extraCols.join(", ")} FROM "${route.table}" WHERE id = $1 AND "${statusCol}" = $2${trashEnabled ? ' AND "deleted_at" IS NULL' : ""}`,
      [id, publishedVal],
    );
    const item = result.rows[0];

    if (item) {
      const rawTitle = String(item.title || "SPOLDER");
      const bodyParagraphs = htmlToParagraphs(item.body);
      // Özet boşsa açıklama içeriğin ilk cümlelerinden üretilir (boş description arama sonuçlarında kötü görünür).
      const rawDescription = (String(item.description || "").replace(/\s+/g, " ").trim() || bodyParagraphs.join(" ").slice(0, 200)).slice(0, 200);
      // base64 (data:) görseller paylaşım botları tarafından getirilemez
      // (gerçek bir URL değiller) - bu durumda varsayılan kapak görseline düşülür.
      const rawImage = item.image || "";
      // Bağıl adresler (/uploads/..., /varsayilan-gorsel.png) paylaşım botları için
      // tam adrese çevrilir.
      let image = rawImage && !rawImage.startsWith("data:") ? rawImage : DEFAULT_OG_IMAGE;
      if (image.startsWith("/")) image = `${SITE_ORIGIN}${image}`;
      // Paylaşım görseli: yeniden boyutlandırıcı (sharp/jimp) varsa 1200x630 JPEG uç noktasından (kapak yoksa içerikteki ilk görselden).
      let ogImageSized = false;
      if (ogResize) {
        const coverSrc = ogCoverSource(item, route);
        const sourceIsLocal = !coverSrc || coverSrc.startsWith("data:") || /^(?:https?:\/\/(?:www\.)?spolder\.org)?\/uploads\//i.test(coverSrc);
        if (coverSrc && sourceIsLocal) {
          const ver = crypto.createHash("sha1").update(coverSrc).digest("hex").slice(0, 8);
          image = `${SITE_ORIGIN}/og-image/${route.prefix.replace(/\//g, "")}/${id}.jpg?v=${ver}`;
          ogImageSized = true;
        }
      }
      const url = `${SITE_ORIGIN}${req.path.replace(/\/$/, "")}`;
      const isoDate = toIsoDate(item.item_date);
      const category = item.category ? String(item.category).split(",")[0].trim() : "";
      const keywords = [category, "SPOLDER", "spor politikaları"].filter(Boolean).join(", ");

      // Yapısal veri (JSON-LD): içeriğin SPOLDER'e ait ORİJİNAL kaynak olduğunu,
      // yayın tarihini ve yayıncıyı arama motorlarına/yapay zekâ özetlerine açıkça bildirir.
      const authorName = item.author ? String(item.author).trim() : "";
      const ld = { "@context": "https://schema.org", "@type": route.ldType, url, mainEntityOfPage: url, inLanguage: "tr" };
      if (route.ldType === "Event") {
        ld.name = rawTitle;
        if (isoDate) ld.startDate = isoDate;
        ld.eventStatus = "https://schema.org/EventScheduled";
        const loc = item.location ? String(item.location).trim() : "";
        // Konum alanında internet adresi / çevrimiçi platform yazıyorsa etkinlik çevrimiçi sayılır.
        const looksOnline = /^(https?:\/\/|www\.)|\.(com|org|net|tv|me|gle)\b|instagram|youtube|zoom|teams|meet|online|çevrimiçi|cevrimici|canlı yayın/i.test(loc);
        if (loc && looksOnline) {
          const hasUrl = /^https?:\/\//i.test(loc);
          const onlineUrl = hasUrl ? loc : /^[\w.-]+\.[a-z]{2,}(\/|$)/i.test(loc) ? `https://${loc}` : url;
          ld.eventAttendanceMode = "https://schema.org/OnlineEventAttendanceMode";
          ld.location = { "@type": "VirtualLocation", url: onlineUrl };
        } else if (loc) {
          ld.eventAttendanceMode = "https://schema.org/OfflineEventAttendanceMode";
          ld.location = { "@type": "Place", name: loc, address: loc };
        }
        ld.organizer = ORG_LD;
      } else {
        ld[route.ldType === "CreativeWork" ? "name" : "headline"] = rawTitle;
        if (isoDate) {
          ld.datePublished = isoDate;
          ld.dateModified = isoDate;
        }
        ld.author = authorName && authorName.toLocaleLowerCase("tr") !== "spolder" ? { "@type": "Person", name: authorName } : ORG_LD;
        ld.publisher = ORG_LD;
      }
      if (rawDescription) ld.description = rawDescription;
      ld.image = [image];
      if (category) ld.articleSection = category;

      html = applySeo(html, {
        title: `${rawTitle} - SPOLDER`,
        ogTitle: rawTitle,
        description: rawDescription,
        keywords,
        url,
        image,
        imageSized: ogImageSized,
        ogType: route.ldType === "Event" ? "website" : "article",
        ld: [
          ld,
          breadcrumbLd([
            { name: "Ana Sayfa", url: SITE_ORIGIN },
            { name: route.sectionLabel, url: `${SITE_ORIGIN}${route.sectionPath}` },
            { name: rawTitle, url },
          ]),
        ],
        // JavaScript çalıştırmayan botlar (çoğu yapay zekâ tarayıcısı) için içeriğin düz metni.
        fallbackHtml: bodyParagraphs.length > 0 ? articleFallback(rawTitle, isoDate, bodyParagraphs) : "",
      });
    }

    res.set("Content-Type", "text/html; charset=UTF-8");
    // İçerik yoksa (silinmiş/taslak/hatalı numara) arama motorları "soft 404" görmesin diye
    // 404 durum koduyla döner; sayfa yine açılır ve "bulunamadı" ekranını gösterir.
    return res.status(item ? 200 : 404).send(html);
  }),
);

// --- Static frontend (dist/) + SPA fallback --------------------------------
// --- Dinamik site haritası (sitemap.xml) -----------------------------------
// Önceki statik dosya sadece liste sayfalarını (haberler, etkinlikler vb.)
// içeriyordu, tek tek her haber/etkinlik/proje/blog yazısının kendi
// adresini AYRI AYRI listemiyordu - bu da Google'ın bu sayfaları keşfetme
// ve yeniden tarama hızını yavaşlatıyordu. Bu, veritabanından her istekte
// güncel içerikle üretiliyor; yeni bir haber eklendiğinde otomatik olarak
// site haritasına dahil olur, elle güncellemeye gerek kalmaz.
const SITEMAP_STATIC_PAGES = SITE_PAGES.filter((pg) => pg.sitemap !== false).map((pg) => ({ loc: pg.path, changefreq: pg.changefreq, priority: pg.priority }));

// Başlıktan sayfa adresi üretir (src/lib/faaliyetler.ts'teki slugify ile aynı).
const slugifyTr = (value) =>
  String(value)
    .toLocaleLowerCase("tr")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

// Site haritası 10 dakika önbelleğe alınır (her istekte dört sorgu çalışmasın).
let sitemapCache = { xml: null, at: 0 };

app.get(
  "/sitemap.xml",
  asyncHandler(async (req, res) => {
    if (sitemapCache.xml && Date.now() - sitemapCache.at < 10 * 60 * 1000) {
      res.set("Content-Type", "application/xml; charset=UTF-8");
      return res.send(sitemapCache.xml);
    }
    const urls = SITEMAP_STATIC_PAGES.map(
      (p) => `  <url>\n    <loc>https://spolder.org${p.loc}</loc>\n    <changefreq>${p.changefreq}</changefreq>\n    <priority>${p.priority}</priority>\n  </url>`,
    );

    // İçerik türleri DETAIL_META_ROUTES kaydından gelir: yeni tür eklenince sitemap'e kendiliğinden girer.
    const contentQueries = DETAIL_META_ROUTES.map((r) => ({
      table: r.table,
      prefix: r.prefix,
      dateCol: r.dateCol,
      statusCol: PUBLISH_FILTERS[r.table][0],
      publishedVal: PUBLISH_FILTERS[r.table][1],
    }));

    for (const q of contentQueries) {
      try {
        const result = await queryDatabase(
          `SELECT id, "${q.dateCol}" AS d FROM "${q.table}" WHERE "${q.statusCol}" = $1${trashEnabled ? ' AND "deleted_at" IS NULL' : ""} ORDER BY id DESC`,
          [q.publishedVal],
        );
        result.rows.forEach((row) => {
          const lastmod = row.d ? `\n    <lastmod>${String(row.d).slice(0, 10)}</lastmod>` : "";
          urls.push(
            `  <url>\n    <loc>https://spolder.org${q.prefix}${row.id}</loc>${lastmod}\n    <changefreq>monthly</changefreq>\n    <priority>0.6</priority>\n  </url>`,
          );
        });
      } catch (err) {
        console.error(`Sitemap: ${q.table} tablosu okunamadı:`, err.message);
      }
    }

    // Faaliyetlerimiz sayfaları (Ayarlar'daki listeden).
    try {
      const fs_ = await queryDatabase(`SELECT value FROM settings WHERE "key" = 'footer_services'`);
      const list = fs_.rows[0]?.value ? JSON.parse(fs_.rows[0].value) : [];
      const postsRow = await queryDatabase(`SELECT value FROM settings WHERE "key" = 'faaliyet_posts'`);
      let postsMap = {};
      try {
        postsMap = postsRow.rows[0]?.value ? JSON.parse(postsRow.rows[0].value) : {};
      } catch {
        postsMap = {};
      }
      (Array.isArray(list) ? list : []).forEach((item) => {
        const slug = item?.label ? slugifyTr(item.label) : "";
        if (!slug) return;
        urls.push(
          `  <url>\n    <loc>https://spolder.org/faaliyetlerimiz/${slug}</loc>\n    <changefreq>monthly</changefreq>\n    <priority>0.6</priority>\n  </url>`,
        );
        const id = item.id || slug;
        (Array.isArray(postsMap[id]) ? postsMap[id] : []).forEach((post) => {
          if (!post?.id) return;
          urls.push(
            `  <url>\n    <loc>https://spolder.org/faaliyetlerimiz/${slug}/${encodeURIComponent(post.id)}</loc>\n    <changefreq>monthly</changefreq>\n    <priority>0.5</priority>\n  </url>`,
          );
        });
      });
    } catch (err) {
      console.error("Sitemap: faaliyetler okunamadı:", err.message);
    }

    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>`;
    sitemapCache = { xml, at: Date.now() };
    res.set("Content-Type", "application/xml; charset=UTF-8");
    return res.send(xml);
  }),
);

// --- Faaliyetlerimiz sayfaları (Ayarlar'dan gelen içerik) -----------------------
// /faaliyetlerimiz/<ad> ve /faaliyetlerimiz/<ad>/<gönderi> için başlık/açıklama/JSON-LD/düz metin.
// Yeni faaliyet veya gönderi admin panelinden eklenince bunlar da kendiliğinden devreye girer.
const DEFAULT_FOOTER_SERVICE_LABELS = ["Araştırma & Analiz", "Eğitim Programları", "Politika Önerileri", "Spor Danışmanlığı", "Uluslararası İşbirlikleri"];
const safeJson = (raw, fallback) => {
  try {
    const v = raw ? JSON.parse(raw) : fallback;
    return v ?? fallback;
  } catch {
    return fallback;
  }
};
const loadFaaliyetData = async () => {
  const rows = await queryDatabase(`SELECT "key", value FROM settings WHERE "key" = ANY($1)`, [["footer_services", "faaliyet_pages", "faaliyet_posts"]]);
  const byKey = Object.fromEntries(rows.rows.map((r) => [r.key, r.value]));
  const list = safeJson(byKey.footer_services, []);
  const base = Array.isArray(list) && list.length > 0 ? list : DEFAULT_FOOTER_SERVICE_LABELS.map((label) => ({ label }));
  const services = base
    .filter((x) => x && x.label)
    .map((x) => ({ id: x.id || slugifyTr(x.label), label: String(x.label), slug: slugifyTr(x.label) }));
  const pages = safeJson(byKey.faaliyet_pages, {});
  const posts = safeJson(byKey.faaliyet_posts, {});
  return { services, pages: pages && typeof pages === "object" ? pages : {}, posts: posts && typeof posts === "object" ? posts : {} };
};
const absoluteImage = (img) => {
  if (!img || String(img).startsWith("data:")) return DEFAULT_OG_IMAGE;
  return String(img).startsWith("/") ? `${SITE_ORIGIN}${img}` : String(img);
};

app.get(
  /^\/faaliyetlerimiz\/([^/]+)(?:\/([^/]+))?\/?$/,
  asyncHandler(async (req, res, next) => {
    let html;
    try {
      html = await readIndexHtml();
    } catch {
      return next();
    }
    let slug;
    let postId;
    try {
      slug = decodeURIComponent(req.params[0]);
      postId = req.params[1] ? decodeURIComponent(req.params[1]) : null;
    } catch {
      return next();
    }
    const { services, pages, posts } = await loadFaaliyetData();
    const service = services.find((sv) => sv.slug === slug);
    const url = `${SITE_ORIGIN}/faaliyetlerimiz/${encodeURIComponent(slug)}${postId ? `/${encodeURIComponent(postId)}` : ""}`;
    res.set("Content-Type", "text/html; charset=UTF-8");
    if (!service) {
      return res.status(404).send(applySeo(html, { title: "Sayfa Bulunamadı | SPOLDER", noindex: true }));
    }
    const page = pages[service.id] && typeof pages[service.id] === "object" ? pages[service.id] : {};
    const postList = (Array.isArray(posts[service.id]) ? posts[service.id] : []).filter((x) => x && x.id && x.title);
    const crumbs = [
      { name: "Ana Sayfa", url: SITE_ORIGIN },
      { name: service.label, url: `${SITE_ORIGIN}/faaliyetlerimiz/${encodeURIComponent(service.slug)}` },
    ];

    if (postId) {
      let post = postList.find((x) => String(x.id) === postId);
      if (!post && postId === "sayfa" && (page.content || page.image)) {
        post = { id: "sayfa", title: service.label, summary: page.summary || "", image: page.image || "", content: page.content || "" };
      }
      if (!post) return res.status(404).send(applySeo(html, { title: "Sayfa Bulunamadı | SPOLDER", noindex: true }));
      const paras = htmlToParagraphs(post.content);
      const desc = (String(post.summary || "").replace(/\s+/g, " ").trim() || paras.join(" ")).slice(0, 200);
      const image = absoluteImage(post.image);
      const isoDate = toIsoDate(post.date);
      const ld = { "@context": "https://schema.org", "@type": "Article", headline: String(post.title), url, mainEntityOfPage: url, inLanguage: "tr", image: [image], author: ORG_LD, publisher: ORG_LD, articleSection: service.label };
      if (desc) ld.description = desc;
      if (isoDate) {
        ld.datePublished = isoDate;
        ld.dateModified = isoDate;
      }
      return res.send(
        applySeo(html, {
          title: `${post.title} - ${service.label} - SPOLDER`,
          ogTitle: String(post.title),
          description: desc,
          keywords: `${service.label}, SPOLDER, spor politikaları`,
          url,
          image,
          ogType: "article",
          ld: [ld, breadcrumbLd([...crumbs, { name: String(post.title), url }])],
          fallbackHtml: paras.length > 0 ? articleFallback(String(post.title), isoDate, paras) : "",
        }),
      );
    }

    // Faaliyet ana sayfası: açıklama + gönderilerin bağlantıları + sayfa metni
    const paras = htmlToParagraphs(page.content);
    const desc = (String(page.summary || "").replace(/\s+/g, " ").trim() || `${service.label} kapsamındaki çalışmalarımız ve içeriklerimiz`).slice(0, 200);
    const links = postList
      .map((x) => `<li><a href="/faaliyetlerimiz/${encodeURIComponent(service.slug)}/${encodeURIComponent(String(x.id))}">${escapeHtmlAttr(String(x.title))}</a></li>`)
      .join("");
    const ld = { "@context": "https://schema.org", "@type": "CollectionPage", name: service.label, url, inLanguage: "tr", description: desc, publisher: ORG_LD };
    return res.send(
      applySeo(html, {
        title: `${service.label} - SPOLDER`,
        ogTitle: service.label,
        description: desc,
        url,
        image: absoluteImage(page.image),
        ld: [ld, breadcrumbLd(crumbs)],
        fallbackHtml:
          `<article><h1>${escapeHtmlAttr(service.label)}</h1><p>${escapeHtmlAttr(desc)}</p>${paras.map((t) => `<p>${escapeHtmlAttr(t)}</p>`).join("")}` +
          (links ? `<nav aria-label="${escapeHtmlAttr(service.label)}"><ul>${links}</ul></nav>` : "") +
          `</article>`,
      }),
    );
  }),
);

// Vite, her build'de dist/assets/ içine yeni hash'li dosya adları
// (ör. index-DIphAxY9.js) üretip eskilerini siler. Bu yüzden:
//  - /assets/* dosyaları TARAYICIDA UZUN SÜRE (1 yıl, immutable) cache'lenebilir;
//    hash değiştiği için içerik değiştiğinde zaten yeni bir dosya adı gelir.
//  - index.html ASLA cache'lenmemeli; yoksa bir deploy sonrası tarayıcısında
//    eski index.html duran bir ziyaretçi, artık sunucuda olmayan eski hash'li
//    JS/CSS dosyasını ister ve sayfa bozuk/yavaş açılır.
// Önceden ikisi de aynı (zayıf, varsayılan) şekilde cache'leniyordu.
app.use(
  express.static(path.join(__dirname, "..", "dist"), {
    // "/" için index.html'i doğrudan sunma: ana sayfa da aşağıdaki akıştan (canonical, bağlantı listesi) geçsin.
    index: false,
    setHeaders: (res, filePath) => {
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      } else {
        res.setHeader("Cache-Control", "no-cache");
      }
    },
  }),
);
// Var olmayan /uploads ve /assets dosyaları HTML (index.html) yerine 404 dönsün;
// aksi halde eksik bir JS/CSS dosyası "geçerli HTML" gibi görünüp sayfayı bozar.
app.get(/^\/(uploads|assets)\//, (_req, res) => res.status(404).end());

// Sitenin gerçek sayfaları; bunların dışındaki adresler için React "Sayfa bulunamadı"
// ekranını gösterir ama HTTP durumu 404 olur (arama motorları yanlış sayfaları dizinlemesin).
// Sitenin gerçek sayfaları: SITE_PAGES kaydı + yönetim paneli. Bunların dışındaki adresler için React
// "Sayfa bulunamadı" ekranını gösterir ama HTTP durumu 404 olur (arama motorları yanlış sayfaları dizinlemesin).
const KNOWN_PAGE_PATHS = new Set(SITE_PAGES.map((pg) => pg.path));
const KNOWN_PAGE_PREFIXES = ["/haber/", "/etkinlik/", "/proje/", "/blog/", "/faaliyetlerimiz/", "/admin"];
app.get(
  /^\/(?!api\/).*/,
  asyncHandler(async (req, res) => {
    res.set("Cache-Control", "no-cache");
    const cleanPath = req.path.length > 1 ? req.path.replace(/\/+$/, "") : req.path;
    const known = KNOWN_PAGE_PATHS.has(cleanPath) || KNOWN_PAGE_PREFIXES.some((pfx) => cleanPath.startsWith(pfx));
    const isAdmin = cleanPath.startsWith("/admin");
    // Yönetim paneli ve 404 sayfaları arama motoru dizinine alınmasın.
    if (isAdmin || !known) res.set("X-Robots-Tag", "noindex, nofollow");
    let html;
    try {
      html = await readIndexHtml();
    } catch {
      return res.sendFile(path.join(__dirname, "..", "dist", "index.html"));
    }
    if (known && !isAdmin) {
      const pg = SITE_PAGE_BY_PATH[cleanPath];
      const url = `${SITE_ORIGIN}${cleanPath === "/" ? "" : cleanPath}`;
      const seo = { url, title: pg?.title, description: pg?.description, noindex: !!pg?.noindex, ld: [] };
      if (pg?.crumb) seo.ld.push(breadcrumbLd([{ name: "Ana Sayfa", url: SITE_ORIGIN }, { name: pg.crumb, url }]));
      // Liste sayfalarına (ve ana sayfaya) JavaScript'siz botlar için düz bağlantı listesi:
      // Google ve yapay zekâ tarayıcıları detay sayfalarını doğrudan bu bağlantılardan keşfeder.
      if (pg?.list) {
        try {
          const [statusCol, publishedVal] = PUBLISH_FILTERS[pg.list.table];
          const rows = await queryDatabase(
            `SELECT id, "${pg.list.titleCol}" AS title FROM "${pg.list.table}" WHERE "${statusCol}" = $1${trashEnabled ? ' AND "deleted_at" IS NULL' : ""} ORDER BY id DESC LIMIT ${cleanPath === "/" ? 10 : 100}`,
            [publishedVal],
          );
          const links = rows.rows
            .filter((r) => r.title)
            .map((r) => `<li><a href="${pg.list.prefix}${r.id}">${escapeHtmlAttr(r.title)}</a></li>`)
            .join("");
          if (links) seo.fallbackHtml = `<nav aria-label="${escapeHtmlAttr(pg.list.label)}"><ul>${links}</ul></nav>`;
        } catch (err) {
          console.error("Liste bağlantıları eklenemedi:", err.message);
        }
      }
      if (pg?.title) html = applySeo(html, { ...seo, title: pg.title });
      else html = applySeo(html, { url, ld: seo.ld, fallbackHtml: seo.fallbackHtml, title: "SPOLDER - Spor Politikaları Derneği", description: undefined });
    } else if (!known) {
      html = applySeo(html, { title: "Sayfa Bulunamadı | SPOLDER", noindex: true });
    }
    res.status(known ? 200 : 404);
    res.set("Content-Type", "text/html; charset=UTF-8");
    return res.send(html);
  }),
);

// --- Error handler (must be last) ------------------------------------------
app.use((err, req, res, _next) => {
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: { message: err.message } });
  }
  // body-parser hataları (bozuk JSON -> 400, çok büyük gövde -> 413) kendi durum kodlarıyla dönsün.
  if (err && (err.status === 400 || err.status === 413 || err.type === "entity.too.large" || err.type === "entity.parse.failed")) {
    const status = err.status || (err.type === "entity.too.large" ? 413 : 400);
    return res.status(status).json({
      error: { message: status === 413 ? "Gönderilen veri çok büyük" : "Geçersiz istek verisi" },
    });
  }
  // İzin verilmeyen Origin (CORS): sunucu hatası değil, yasak.
  if (err && err.message === "Not allowed by CORS") {
    return res.status(403).json({ error: { message: "Bu kaynaktan erişime izin verilmiyor" } });
  }
  console.error(err);
  return res.status(500).json({ error: { message: "Sunucu hatası" } });
});

// Oturum parmak izleri yüklendikten SONRA dinlemeye başlanır (aksi halde ilk
// saniyelerde geçerli çerezler de reddedilirdi).
const startServer = async () => {
  await startSessionRefresh();
  // Blog yazar paneli (yazar ünvanı + fotoğrafı) için kolonlar; yoksa eklenir, varsa dokunulmaz.
  try {
    await queryDatabase(`ALTER TABLE IF EXISTS blog ADD COLUMN IF NOT EXISTS author_title text, ADD COLUMN IF NOT EXISTS author_image text`);
  } catch (error) {
    console.warn("[migrate] blog.author_title/author_image eklenemedi (elle: ALTER TABLE blog ADD COLUMN author_title text, ADD COLUMN author_image text):", error.message);
  }
  const server = app.listen(PORT, "127.0.0.1", () => {
    console.log(`SPOLDER backend listening on 127.0.0.1:${PORT}`);
  });
  // PM2 yeniden başlatırken açık istekleri bitirip veritabanı bağlantılarını kapat.
  const shutdown = () => {
    server.close(() => pool.end().finally(() => process.exit(0)));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
};
startServer();
