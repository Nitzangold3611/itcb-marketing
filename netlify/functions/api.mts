import type { Config, Context } from "@netlify/functions";
import { getStore } from "@netlify/blobs";
import { scryptSync, randomBytes, timingSafeEqual, createHmac, createHash, randomUUID } from "node:crypto";
import seed from "./lib/seed.mjs";

const store = () => getStore({ name: "itcb-marketing", consistency: "strong" });

type Role = "admin" | "editor" | "viewer";
interface User { username: string; name: string; phone?: string; mustChange?: boolean; role: Role; salt: string; hash: string; createdAt: string; lastLogin?: string; pwAt?: number; resetSentAt?: number; resetRequestedAt?: string }
interface Section { id: string; title: string; detail: string }
interface Row { id: string; sectionId: string; [k: string]: string }
interface YearDoc { sections: Section[]; rows: Row[]; updatedAt?: string; updatedBy?: string; budgetNumeric?: boolean; locked?: { by: string; at: string; note?: string } | null; options?: Record<string, string[]> }

const ROW_FIELDS = ["task", "taskDetail", "updates", "status", "budget", "owner", "date", "priority", "income", "expense", "notes", "sectionId", "startDate", "endDate"];
const SESSION_HOURS = 24 * 14;
const SYSTEM_STATUSES = ["לא החל", "בעבודה", "הסתיים", "הועבר לשנה אחרי", "בוטל"];
const OPTION_FIELDS = ["status", "owner", "priority"];
const DEFAULT_PRIORITIES = ["1", "2", "3", "4", "5"];

// ---------- activity log (יומן שינויים) ----------
type LogEntry = { t: string; who: string; email?: string; action: string; year?: string; text?: string; changes?: { f: string; from: any; to: any }[] };
const LOG_SKIP = new Set(["id", "updatedAt", "updatedBy"]);
function diffObj(a: any, b: any) {
  const out: { f: string; from: any; to: any }[] = [];
  for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
    if (LOG_SKIP.has(k)) continue;
    const x = a?.[k] ?? "", y = b?.[k] ?? "";
    if (String(x) !== String(y)) out.push({ f: k, from: x, to: y });
  }
  return out;
}
async function writeLog(entries: LogEntry[]) {
  if (!entries.length) return;
  const month = new Date().toISOString().slice(0, 7);
  const key = `log-${month}`;
  const list = (((await store().get(key, { type: "json" })) as LogEntry[]) || []).concat(entries).slice(-5000);
  await store().setJSON(key, list);
  const months = ((await store().get("log-months", { type: "json" })) as string[]) || [];
  if (!months.includes(month)) await store().setJSON("log-months", [...months, month].sort());
}
const rowLabel = (r: any) => [r?.task, r?.taskDetail].filter((x) => x && String(x).trim()).join(" · ").replace(/\s+/g, " ").slice(0, 140) || "משימה";

const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const err = (message: string, status = 400) => json({ error: message }, status);

// ---------- crypto helpers ----------
const hashPw = (pw: string, salt = randomBytes(16).toString("hex")) => ({ salt, hash: scryptSync(pw, salt, 64).toString("hex") });
const checkPw = (pw: string, u: User) => {
  const h = scryptSync(pw, u.salt, 64);
  const ref = Buffer.from(u.hash, "hex");
  return h.length === ref.length && timingSafeEqual(h, ref);
};
const secret = () => {
  const s = Netlify.env.get("SESSION_SECRET");
  if (!s) throw new Error("SESSION_SECRET is not configured");
  return s;
};
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const sign = (payload: object) => {
  const p = b64(JSON.stringify(payload));
  return `${p}.${createHmac("sha256", secret()).update(p).digest("base64url")}`;
};
const verify = (token: string): { u: string; exp: number; v: number; iat?: number } | null => {
  const [p, s] = token.split(".");
  if (!p || !s) return null;
  const expect = createHmac("sha256", secret()).update(p).digest("base64url");
  if (expect.length !== s.length || !timingSafeEqual(Buffer.from(expect), Buffer.from(s))) return null;
  try {
    const data = JSON.parse(Buffer.from(p, "base64url").toString());
    return data.exp > Date.now() ? data : null;
  } catch { return null; }
};

// ---------- storage ----------
async function getUsers(): Promise<User[]> {
  const s = store();
  let users = (await s.get("users", { type: "json" })) as User[] | null;
  if (!users || users.length === 0) {
    const pw = Netlify.env.get("ADMIN_PASSWORD");
    if (!pw) throw new Error("ADMIN_PASSWORD is not configured");
    const username = (Netlify.env.get("ADMIN_EMAIL") || "admin@itcb.org.il").trim().toLowerCase();
    users = [{ username, name: Netlify.env.get("ADMIN_NAME") || "מנהל מערכת", role: "admin", ...hashPw(pw), createdAt: new Date().toISOString() }];
    await s.setJSON("users", users);
  }
  return users;
}
function envAdminMatch(username: string, password: string) {
  const e = (Netlify.env.get("ADMIN_EMAIL") || "").trim().toLowerCase(), p = Netlify.env.get("ADMIN_PASSWORD") || "";
  if (!e || p.length < 8 || username !== e) return false;
  const a = createHash("sha256").update(password).digest(), b = createHash("sha256").update(p).digest();
  return timingSafeEqual(a, b);
}
const saveUsers = (users: User[]) => store().setJSON("users", users);
const publicUser = (u: User) => ({ username: u.username, name: u.name, phone: u.phone || "", mustChange: !!u.mustChange, role: u.role, createdAt: u.createdAt, lastLogin: u.lastLogin, resetRequestedAt: u.resetRequestedAt || null });

async function getYears(): Promise<string[]> {
  const s = store();
  let years = (await s.get("years", { type: "json" })) as string[] | null;
  if (!years) {
    years = Object.keys(seed).sort();
    for (const y of years) {
      if (!(await s.get(`year-${y}`))) await s.setJSON(`year-${y}`, seed[y as keyof typeof seed]);
    }
    await s.setJSON("years", years);
  }
  return years;
}
// "13,000 ש״ח" / "₪3800" / " 2500 " -> "13000" / "3800" / "2500"; anything else (words, formulas, $) -> null
function normalizeMoney(v: string): string | null {
  const t = String(v ?? "").replace(/[,\s₪]/g, "").replace(/ש״ח|ש"ח|שח|ש''ח/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  return String(Number(t));
}
// One-time move to numeric budgets: clear amounts become numbers, any other text moves to notes unchanged.
function migrateBudgets(doc: YearDoc): boolean {
  if (doc.budgetNumeric) return false;
  for (const r of doc.rows) {
    const b = (r.budget || "").trim();
    if (!b) { r.budget = ""; continue; }
    const n = normalizeMoney(b);
    if (n !== null) { r.budget = n; continue; }
    r.notes = [r.notes, `תקציב (טקסט מקורי): ${b}`].filter((x) => x && x.trim()).join("\n");
    r.budget = "";
  }
  doc.budgetNumeric = true;
  return true;
}
async function getYear(y: string): Promise<YearDoc | null> {
  const years = await getYears();
  if (!years.includes(y)) return null;
  const doc = (await store().get(`year-${y}`, { type: "json" })) as YearDoc | null;
  if (doc && migrateBudgets(doc)) await store().setJSON(`year-${y}`, doc);
  return doc;
}
const saveYear = (y: string, doc: YearDoc, by: string) => {
  doc.updatedAt = new Date().toISOString();
  doc.updatedBy = by;
  return store().setJSON(`year-${y}`, doc);
};

// ---------- auth ----------
async function auth(req: Request): Promise<User | null> {
  const h = req.headers.get("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!token) return null;
  const data = verify(token);
  if (!data) return null;
  const users = await getUsers();
  const u = users.find((x) => x.username === data.u);
  // a password reset ends every session opened before it
  if (!u || (u.pwAt && (data.iat || 0) < u.pwAt)) return null;
  return u;
}
const canEdit = (u: User) => u.role === "admin" || u.role === "editor";

const clean = (s: unknown, max = 20000) => (typeof s === "string" ? s.slice(0, max) : "");

export default async (req: Request, context: Context) => {
  const L: LogEntry[] = [];
  const res = await handle(req, context, L);
  if (res.status < 300 && L.length) { try { await writeLog(L); } catch (e) { console.error("log failed", e); } }
  return res;
};

// value typed on a row is added to that field's managed list (when the list is managed)
function syncOptions(doc: YearDoc, row: Row) {
  if (!doc.options) return;
  for (const f of OPTION_FIELDS) {
    const list = doc.options[f];
    if (!Array.isArray(list)) continue;
    const vals = f === "owner" ? String(row[f] || "").split(/[,،\n]/).map((x) => x.trim()).filter(Boolean) : [String(row[f] || "").trim()].filter(Boolean);
    for (const v of vals) if (!list.includes(v)) list.push(v);
  }
}

// ---------- password reset by email (v1.11) ----------
const RESET_MINUTES = 60;
const RESET_COOLDOWN_MS = 60e3;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
async function getResets(): Promise<Record<string, { u: string; exp: number }>> {
  const all = ((await store().get("resets", { type: "json" })) as Record<string, { u: string; exp: number }>) || {};
  for (const [k, v] of Object.entries(all)) if (!v || v.exp < Date.now()) delete all[k];
  return all;
}
// the link goes back to the address the user came from, but only to hosts of this site
function siteOrigin(req: Request) {
  const host = (req.headers.get("x-forwarded-host") || req.headers.get("host") || "").toLowerCase();
  if (/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return `http://${host}`;
  if (/^[a-z0-9.-]+\.(itcb\.org\.il|netlify\.app)$/.test(host)) return `https://${host}`;
  return (Netlify.env.get("URL") || "https://itcb-marketing.itcb.org.il").replace(/\/$/, "");
}
async function sendMail(to: string, subject: string, html: string) {
  const res = await fetch(Netlify.env.get("RESEND_API_URL") || "https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${Netlify.env.get("RESEND_API_KEY")}`, "content-type": "application/json" },
    body: JSON.stringify({ from: Netlify.env.get("MAIL_FROM") || "ITCB <noreply@itcb.org.il>", to: [to], subject, html }),
  });
  if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 300)}`);
}
const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const resetMail = (name: string, link: string) => `<!doctype html><html dir="rtl" lang="he"><body style="margin:0;background:#f3f5fa;font-family:Arial,Helvetica,sans-serif;color:#1d2440">
<div style="max-width:520px;margin:24px auto;background:#fff;border-radius:16px;padding:28px 26px;direction:rtl;text-align:right">
<h2 style="margin:0 0 12px;font-size:20px;color:#1f2a5c">איפוס סיסמה</h2>
<p style="margin:0 0 10px;font-size:15px;line-height:1.6">שלום ${escHtml(name)},</p>
<p style="margin:0 0 18px;font-size:15px;line-height:1.6">קיבלנו בקשה לאיפוס הסיסמה שלך למערכת ניהול תוכנית השיווק של ITCB. לבחירת סיסמה חדשה לחץ על הכפתור:</p>
<p style="margin:0 0 18px"><a href="${link}" style="display:inline-block;background:#1f2a5c;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px">בחירת סיסמה חדשה</a></p>
<p style="margin:0 0 8px;font-size:13px;color:#5b6380;line-height:1.6">הקישור תקף לשעה אחת ולשימוש אחד בלבד.</p>
<p style="margin:0;font-size:13px;color:#5b6380;line-height:1.6">אם לא ביקשת איפוס, אפשר להתעלם מהמייל הזה. הסיסמה שלך לא תשתנה.</p>
</div></body></html>`;

async function handle(req: Request, context: Context, L: LogEntry[]): Promise<Response> {
  try {
    const url = new URL(req.url);
    const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
    const method = req.method;
    const body = method === "GET" || method === "DELETE" ? {} : await req.json().catch(() => ({}));

    // ---- public: login ----
    if (parts[0] === "login" && method === "POST") {
      const users = await getUsers();
      const username = clean(body.username, 100).trim().toLowerCase();
      const password = clean(body.password, 200);
      let u = users.find((x) => x.username === username);
      // Break-glass (v1.11.2): the admin email + password set in Netlify env vars always work.
      // Only whoever controls the Netlify project can set them. It creates or updates that admin.
      if (envAdminMatch(username, password) && !(u && checkPw(password, u))) {
        if (!u) { u = { username, name: Netlify.env.get("ADMIN_NAME") || "מנהל מערכת", role: "admin", ...hashPw(password), createdAt: new Date().toISOString() }; users.push(u); }
        else Object.assign(u, hashPw(password), { role: "admin" as Role });
        u.mustChange = false; u.pwAt = Date.now(); delete u.resetRequestedAt;
        L.push({ t: new Date().toISOString(), who: u.name || u.username, email: u.username, action: "password.reset", text: "כניסת חירום עם פרטי המנהל שהוגדרו ב-Netlify" });
      }
      if (!u || !checkPw(password, u)) return err("מייל או סיסמה שגויים", 401);
      u.lastLogin = new Date().toISOString();
      await saveUsers(users);
      L.push({ t: u.lastLogin, who: u.name || u.username, email: u.username, action: "login", text: "כניסה למערכת" });
      const token = sign({ u: u.username, iat: Date.now(), exp: Date.now() + SESSION_HOURS * 3600e3, v: 1 });
      return json({ token, user: publicUser(u) });
    }

    // ---- public: forgot password -> one-time link by email (v1.11) ----
    if (parts[0] === "forgot" && method === "POST") {
      const username = clean(body.username, 100).trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) return err("כתובת מייל לא תקינה");
      const users = await getUsers();
      const u = users.find((x) => x.username === username);
      // default (no mail service configured): the request goes to the admins inside the site
      if (!Netlify.env.get("RESEND_API_KEY")) {
        if (u && !u.resetRequestedAt) {
          u.resetRequestedAt = new Date().toISOString();
          await saveUsers(users);
          L.push({ t: u.resetRequestedAt, who: u.name || u.username, email: u.username, action: "password.request", text: "בקשת איפוס סיסמה מהמנהל" });
        }
        return json({ ok: true, via: "admin" });
      }
      // same answer whether or not the email exists, so the form can't be used to discover users
      if (u && !(u.resetSentAt && Date.now() - u.resetSentAt < RESET_COOLDOWN_MS)) {
        const token = randomBytes(32).toString("base64url");
        const resets = await getResets();
        for (const [k, v] of Object.entries(resets)) if (v.u === u.username) delete resets[k];
        resets[sha(token)] = { u: u.username, exp: Date.now() + RESET_MINUTES * 60e3 };
        const link = `${siteOrigin(req)}/#reset=${token}`;
        try {
          await sendMail(u.username, "ITCB · איפוס סיסמה למערכת תוכנית השיווק", resetMail(u.name || u.username, link));
        } catch (e) {
          console.error("reset mail failed", e);
          return err("שליחת המייל נכשלה. נסה שוב בעוד כמה דקות או פנה למנהל המערכת.", 502);
        }
        await store().setJSON("resets", resets);
        u.resetSentAt = Date.now();
        await saveUsers(users);
        L.push({ t: new Date().toISOString(), who: u.name || u.username, email: u.username, action: "password.forgot", text: "בקשת קישור לאיפוס סיסמה במייל" });
      }
      return json({ ok: true, via: "email" });
    }
    if (parts[0] === "reset" && method === "POST") {
      const token = clean(body.token, 200);
      const resets = await getResets();
      const entry = token ? resets[sha(token)] : undefined;
      if (!entry) return err("הקישור לאיפוס אינו תקף או שכבר נעשה בו שימוש. בקש קישור חדש.", 400);
      const np = clean(body.next, 200);
      if (np.length < 8) return err("הסיסמה החדשה חייבת להכיל לפחות 8 תווים");
      const users = await getUsers();
      const u = users.find((x) => x.username === entry.u);
      delete resets[sha(token)];
      if (!u) { await store().setJSON("resets", resets); return err("הקישור לאיפוס אינו תקף או שכבר נעשה בו שימוש. בקש קישור חדש.", 400); }
      Object.assign(u, hashPw(np));
      u.mustChange = false;
      u.pwAt = Date.now();
      delete u.resetSentAt; delete u.resetRequestedAt;
      await saveUsers(users);
      await store().setJSON("resets", resets);
      L.push({ t: new Date().toISOString(), who: u.name || u.username, email: u.username, action: "password.reset", text: "איפוס סיסמה דרך קישור במייל" });
      return json({ ok: true, username: u.username });
    }

    const me = await auth(req);
    if (!me) return err("נדרשת התחברות", 401);

    if (parts[0] === "me") {
      const resetRequests = me.role === "admin" ? (await getUsers()).filter((x) => x.resetRequestedAt).length : 0;
      return json({ user: publicUser(me), resetRequests });
    }
    const who = me.name || me.username;
    const log = (e: Omit<LogEntry, "t" | "who" | "email">) => L.push({ t: new Date().toISOString(), who, email: me.username, ...e });
    if (me.mustChange && parts[0] !== "password") return json({ error: "יש לבחור סיסמה חדשה לפני הכניסה", code: "MUST_CHANGE" }, 403);

    if (parts[0] === "password" && method === "POST") {
      const users = await getUsers();
      const u = users.find((x) => x.username === me.username)!;
      if (!checkPw(clean(body.current, 200), u)) return err("הסיסמה הנוכחית שגויה", 403);
      const np = clean(body.next, 200);
      if (np.length < 8) return err("הסיסמה החדשה חייבת להכיל לפחות 8 תווים");
      if (checkPw(np, u)) return err("הסיסמה החדשה חייבת להיות שונה מהנוכחית");
      Object.assign(u, hashPw(np));
      u.mustChange = false;
      await saveUsers(users);
      log({ action: "password", text: "שינוי סיסמה אישית" });
      return json({ ok: true });
    }

    // ---- users (admin) ----
    if (parts[0] === "users") {
      if (me.role !== "admin") return err("אין הרשאה", 403);
      const users = await getUsers();
      const target = parts[1]?.toLowerCase();
      if (method === "GET") return json({ users: users.map(publicUser) });
      if (method === "POST" && !target) {
        const username = clean(body.username, 60).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) return err("כתובת מייל לא תקינה");
        if (users.some((u) => u.username === username)) return err("כבר קיים משתמש עם המייל הזה");
        const pw = clean(body.password, 200);
        if (pw.length < 8) return err("הסיסמה חייבת להכיל לפחות 8 תווים");
        const role = (["admin", "editor", "viewer"].includes(body.role) ? body.role : "viewer") as Role;
        users.push({ username, name: clean(body.name, 100) || username, phone: clean(body.phone, 30).replace(/[^\d+]/g, ""), role, mustChange: true, ...hashPw(pw), createdAt: new Date().toISOString() });
        await saveUsers(users);
        log({ action: "user.add", text: `הוספת משתמש ${username} (${role})` });
        return json({ users: users.map(publicUser) });
      }
      const u = users.find((x) => x.username === target);
      if (!u) return err("משתמש לא נמצא", 404);
      if (method === "PUT") {
        const before = { name: u.name, phone: u.phone || "", role: u.role };
        if (body.name !== undefined) u.name = clean(body.name, 100) || u.username;
        if (body.phone !== undefined) u.phone = clean(body.phone, 30).replace(/[^\d+]/g, "");
        if (body.role && ["admin", "editor", "viewer"].includes(body.role)) {
          if (u.role === "admin" && body.role !== "admin" && users.filter((x) => x.role === "admin").length === 1) return err("חייב להישאר לפחות מנהל אחד");
          u.role = body.role;
        }
        if (body.password) {
          if (String(body.password).length < 8) return err("הסיסמה חייבת להכיל לפחות 8 תווים");
          Object.assign(u, hashPw(clean(body.password, 200)));
          u.mustChange = u.username !== me.username;
          if (u.mustChange) u.pwAt = Date.now();
          delete u.resetRequestedAt;
        }
        await saveUsers(users);
        log({ action: "user.update", text: `עדכון משתמש ${u.username}${body.password ? " – איפוס סיסמה" : ""}`, changes: diffObj(before, { name: u.name, phone: u.phone || "", role: u.role }) });
        return json({ users: users.map(publicUser) });
      }
      if (method === "DELETE") {
        if (u.username === me.username) return err("אי אפשר למחוק את המשתמש שלך");
        if (u.role === "admin" && users.filter((x) => x.role === "admin").length === 1) return err("חייב להישאר לפחות מנהל אחד");
        const rest = users.filter((x) => x !== u);
        await saveUsers(rest);
        log({ action: "user.delete", text: `מחיקת משתמש ${u.username}` });
        return json({ users: rest.map(publicUser) });
      }
    }

    // ---- activity log ----
    if (parts[0] === "log" && method === "GET") {
      const months = (((await store().get("log-months", { type: "json" })) as string[]) || []).slice().sort().reverse();
      const q = url.searchParams.get("month") || "";
      const month = /^\d{4}-\d{2}$/.test(q) ? q : months[0];
      const entries = month ? (((await store().get(`log-${month}`, { type: "json" })) as LogEntry[]) || []) : [];
      return json({ months, month: month || null, entries: entries.slice().reverse() });
    }

    // ---- years ----
    if (parts[0] === "years") {
      if (method === "GET") {
        const years = await getYears();
        const locked: Record<string, any> = {};
        for (const yy of years) { const d = await getYear(yy); if (d?.locked) locked[yy] = d.locked; }
        return json({ years, locked });
      }
      if (method === "POST") {
        if (me.role !== "admin") return err("אין הרשאה", 403);
        const y = clean(body.year, 4);
        if (!/^20\d\d$/.test(y)) return err("שנה לא תקינה");
        const years = await getYears();
        if (years.includes(y)) return err("השנה כבר קיימת");
        let doc: YearDoc = { sections: [], rows: [], budgetNumeric: true };
        if (body.copyFrom && years.includes(body.copyFrom)) {
          const src = (await getYear(body.copyFrom))!;
          doc = {
            budgetNumeric: true,
            sections: src.sections.map((s) => ({ ...s })),
            rows: src.rows.map((r) => ({
              ...r, id: randomUUID(), status: "לא החל", income: "", expense: "",
              updates: body.keepUpdates ? r.updates : "",
              date: (r.date || "").replaceAll(String(body.copyFrom), y),
              updatedAt: "", updatedBy: "",
            })),
          };
        }
        await saveYear(y, doc, me.username);
        const next = [...years, y].sort();
        await store().setJSON("years", next);
        log({ action: "year.create", year: y, text: body.copyFrom ? `הוספת שנת ${y} מהעתקת ${body.copyFrom}` : `הוספת שנת ${y} ריקה` });
        return json({ years: next });
      }
    }

    if (parts[0] === "year" && parts[1]) {
      const y = parts[1];
      const doc = await getYear(y);
      if (!doc) return err("שנה לא נמצאה", 404);
      if (method === "GET" && parts.length === 2) return json(doc);
      if (!canEdit(me)) return err("אין לך הרשאת עריכה", 403);

      if (parts[2] === "lock") {
        if (me.role !== "admin") return err("רק מנהל יכול לנעול או לפתוח שנה", 403);
        const lock = method === "POST";
        doc.locked = lock ? { by: who, at: new Date().toISOString(), note: clean(body.note, 300) } : null;
        await saveYear(y, doc, me.username);
        log({ action: lock ? "year.lock" : "year.unlock", year: y, text: lock ? `נעילת שנת ${y}${body.note ? " – " + clean(body.note, 100) : ""}` : `פתיחת הנעילה של שנת ${y}` });
        return json(doc);
      }
      if (doc.locked) return err(`שנת ${y} נעולה לעריכה (ננעלה ע״י ${doc.locked.by}). מנהל יכול לפתוח אותה בהגדרות.`, 423);

      // value lists: status / owner / priority — add, rename (updates rows), delete (moves rows)
      if (parts[2] === "options" && method === "PUT") {
        const field = String(body.field || "");
        if (!OPTION_FIELDS.includes(field)) return err("שדה לא תקין");
        const name = clean(body.name, 120).trim(), to = clean(body.to, 120).trim();
        if (!name) return err("חסר ערך");
        if (field === "status" && SYSTEM_STATUSES.includes(name) && body.op !== "add") return err(`"${name}" הוא סטטוס מערכת שהגרפים והסיכומים נשענים עליו ולא ניתן לשנות או למחוק אותו`);
        doc.options = doc.options || {};
        const fromRows = (f: string) => [...new Set(doc.rows.flatMap((r) => f === "owner" ? String(r[f] || "").split(/[,،\n]/).map((x) => x.trim()) : [String(r[f] || "").trim()]).filter(Boolean))];
        const list = Array.isArray(doc.options[field]) ? doc.options[field] : field === "status" ? [...SYSTEM_STATUSES, ...fromRows("status").filter((x) => !SYSTEM_STATUSES.includes(x))]
          : field === "priority" ? [...new Set([...DEFAULT_PRIORITIES, ...fromRows("priority")])] : fromRows(field).sort((a, b) => a.localeCompare(b, "he"));
        let moved = 0;
        const stamp = { updatedAt: new Date().toISOString(), updatedBy: who };
        const replaceIn = (r: Row, val: string) => {
          if (field === "owner") {
            const parts2 = String(r.owner || "").split(/[,،\n]/).map((x) => x.trim()).filter(Boolean);
            if (!parts2.includes(name)) return false;
            const next = [...new Set(parts2.flatMap((x) => (x === name ? (val ? [val] : []) : [x])))];
            r.owner = next.join(", ");
            return true;
          }
          if (String(r[field] || "").trim() !== name) return false;
          r[field] = val;
          return true;
        };
        if (body.op === "add") {
          if (list.includes(name)) return err("הערך כבר קיים");
          list.push(name);
        } else if (body.op === "rename") {
          if (!to) return err("חסר ערך חדש");
          for (const r of doc.rows) if (replaceIn(r, to)) { Object.assign(r, stamp); moved++; }
          const i = list.indexOf(name); if (i >= 0) list.splice(i, 1);
          if (!list.includes(to)) list.push(to);
        } else if (body.op === "delete") {
          const used = doc.rows.filter((r) => field === "owner" ? String(r.owner || "").split(/[,،\n]/).map((x) => x.trim()).includes(name) : String(r[field] || "").trim() === name);
          if (used.length && !to && !body.clear) return err(`יש ${used.length} משימות עם הערך – יש לבחור לאן להעביר אותן`);
          for (const r of used) { replaceIn(r, to); Object.assign(r, stamp); moved++; }
          const i = list.indexOf(name); if (i >= 0) list.splice(i, 1);
          if (to && !list.includes(to)) list.push(to);
        } else return err("פעולה לא תקינה");
        doc.options[field] = list;
        await saveYear(y, doc, me.username);
        const FL: any = { status: "סטטוס", owner: "אחראי", priority: "קדימות" };
        log({ action: "option." + body.op, year: y, text: body.op === "add" ? `הוספת ערך "${name}" ל${FL[field]}` : body.op === "rename" ? `שינוי ערך ב${FL[field]}: "${name}" ← "${to}" (${moved} משימות)` : `מחיקת ערך "${name}" מ${FL[field]}${moved ? ` – ${moved} משימות ${to ? `הועברו ל-"${to}"` : "נוקו"}` : ""}` });
        return json(doc);
      }

      if (parts[2] === "row") {
        if (method === "DELETE" && parts[3]) {
          const gone = doc.rows.find((r) => r.id === parts[3]);
          doc.rows = doc.rows.filter((r) => r.id !== parts[3]);
          await saveYear(y, doc, me.username);
          if (gone) log({ action: "row.delete", year: y, text: `מחיקת משימה: ${rowLabel(gone)}`, changes: diffObj(gone, {}) });
          return json(doc);
        }
        if (method === "PUT" || method === "POST") {
          const id = parts[3] || randomUUID();
          let row = doc.rows.find((r) => r.id === id);
          const isNew = !row;
          if (!row) row = { id, sectionId: "" } as Row;
          const prevSection = row.sectionId;
          const prevTask = row.task;
          const before = { ...row };
          if (body.budget !== undefined && String(body.budget).trim() !== "") {
            const n = normalizeMoney(clean(body.budget, 100));
            if (n === null) return err("התקציב חייב להיות מספר (סכום בש״ח)");
            body.budget = n;
          }
          for (const f of ROW_FIELDS) if (body[f] !== undefined) row[f] = clean(body[f]);
          if (!doc.sections.some((s) => s.id === row!.sectionId)) return err("יש לבחור סעיף");
          for (const f of ["startDate", "endDate"]) if (row[f] && !/^\d{4}-\d{2}-\d{2}$/.test(row[f])) return err("תאריך לא תקין");
          if (row.startDate && row.endDate && row.endDate < row.startDate) return err("תאריך הסיום לפני תאריך ההתחלה");
          row.updatedAt = new Date().toISOString();
          row.updatedBy = me.name || me.username;
          syncOptions(doc, row);
          const secName = (sid: string) => doc.sections.find((s) => s.id === sid)?.title || "";
          const ch = diffObj({ ...before, sectionId: isNew ? "" : secName(before.sectionId) }, { ...row, sectionId: secName(row.sectionId) });
          if (isNew) log({ action: body.duplicateOf ? "row.duplicate" : "row.add", year: y, text: `${body.duplicateOf ? "שכפול" : "הוספת"} משימה: ${rowLabel(row)}` });
          else if (ch.length) log({ action: "row.update", year: y, text: `עריכת משימה: ${rowLabel(row)}`, changes: ch });
          const moved = !isNew && (prevSection !== row.sectionId || prevTask !== row.task);
          if (moved) doc.rows = doc.rows.filter((r) => r !== row);
          if (isNew || moved) {
            // insert after the last row of the same section (and same task if given)
            let idx = -1;
            doc.rows.forEach((r, i) => { if (r.sectionId === row!.sectionId && (!row!.task || r.task === row!.task)) idx = i; });
            if (idx < 0) doc.rows.forEach((r, i) => { if (r.sectionId === row!.sectionId) idx = i; });
            if (idx < 0) {
              const secIdx = doc.sections.findIndex((s) => s.id === row!.sectionId);
              doc.rows.forEach((r, i) => { if (doc.sections.findIndex((s) => s.id === r.sectionId) < secIdx) idx = i; });
            }
            doc.rows.splice(idx + 1, 0, row);
          }
          await saveYear(y, doc, me.username);
          return json(doc);
        }
      }
      if (parts[2] === "section") {
        if (method === "POST") {
          const title = clean(body.title, 500).trim();
          if (!title) return err("יש להזין שם סעיף");
          doc.sections.push({ id: randomUUID(), title, detail: clean(body.detail) });
          await saveYear(y, doc, me.username);
          log({ action: "section.add", year: y, text: `הוספת סעיף "${title}"` });
          return json(doc);
        }
        const sec = doc.sections.find((s) => s.id === parts[3]);
        if (!sec) return err("סעיף לא נמצא", 404);
        if (method === "PUT") {
          const before = { title: sec.title, detail: sec.detail };
          if (body.title !== undefined) sec.title = clean(body.title, 500).trim() || sec.title;
          if (body.detail !== undefined) sec.detail = clean(body.detail);
          await saveYear(y, doc, me.username);
          const ch = diffObj(before, { title: sec.title, detail: sec.detail });
          if (ch.length) log({ action: "section.update", year: y, text: `עריכת סעיף "${sec.title}"`, changes: ch });
          return json(doc);
        }
        if (method === "DELETE") {
          const moveTo = url.searchParams.get("moveTo") || "";
          const used = doc.rows.filter((r) => r.sectionId === sec.id);
          if (used.length) {
            const target = doc.sections.find((s) => s.id === moveTo && s !== sec);
            if (!target) return err("אי אפשר למחוק סעיף שיש בו משימות – יש לבחור סעיף להעברת המשימות");
            // keep plan order: moved rows go after the target section's rows
            doc.rows = doc.rows.filter((r) => r.sectionId !== sec.id);
            let idx = -1; doc.rows.forEach((r, i) => { if (r.sectionId === target.id) idx = i; });
            for (const r of used) { r.sectionId = target.id; r.updatedAt = new Date().toISOString(); r.updatedBy = who; }
            doc.rows.splice(idx + 1, 0, ...used);
          }
          doc.sections = doc.sections.filter((s) => s !== sec);
          await saveYear(y, doc, me.username);
          log({ action: "section.delete", year: y, text: `מחיקת סעיף "${sec.title}"${used.length ? ` – ${used.length} משימות הועברו ל"${doc.sections.find((s) => s.id === moveTo)?.title}"` : ""}` });
          return json(doc);
        }
      }
    }
    return err("לא נמצא", 404);
  } catch (e) {
    console.error(e);
    return err("שגיאת שרת: " + (e instanceof Error ? e.message : String(e)), 500);
  }
}

export const config: Config = { path: "/api/*" };
