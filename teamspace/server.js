// Team workspace server. Data: Neon Postgres if DATABASE_URL is set
// (see db.js), otherwise local data/db.json.
// Access: only members added by the admin (at /mm) can log in with the exact
// name + email the admin entered. There is no self-signup.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, "public");

// Admin credentials: defaults are admin / 1234 (as requested) — override with
// ADMIN_USER / ADMIN_PASSWORD env vars. 1234 is weak; change it in production.
const ADMIN_USER = process.env.ADMIN_USER || "admin";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "1234";
// Signs session cookies. Set SESSION_SECRET in production so logins survive restarts.
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
const SESSION_MS = 7 * 24 * 60 * 60 * 1000;

const emailOk = (e) => typeof e === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim());
const clean = (v, max = 500) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const STATUSES = ["todo", "in-progress", "done"];
const PRIORITIES = ["Low", "Medium", "High"];
const SECTIONS = db.SECTIONS;

/* ---------------- signed session cookies ---------------- */
const b64 = (s) => Buffer.from(s).toString("base64url");
function sign(payload) {
  const body = b64(JSON.stringify({ ...payload, exp: Date.now() + SESSION_MS }));
  const sig = crypto.createHmac("sha256", SECRET).update(body).digest("base64url");
  return `${body}.${sig}`;
}
function verify(token) {
  if (!token || !token.includes(".")) return null;
  const [body, sig] = token.split(".");
  const want = crypto.createHmac("sha256", SECRET).update(body).digest();
  const got = Buffer.from(sig || "", "base64url");
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function pushCookie(res, cookie) {
  const prev = res.getHeader("Set-Cookie");
  res.setHeader("Set-Cookie", prev ? [...(Array.isArray(prev) ? prev : [prev]), cookie] : cookie);
}
function setCookie(req, res, name, value) {
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  pushCookie(res,
    `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${secure}`);
}
function clearCookie(res, name) {
  pushCookie(res, `${name}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}
// Returns { role:"admin" } | { role:"member", member } | null.
// Member tokens are re-checked against the DB so a removed member loses
// access immediately, not just at token expiry.
async function currentUser(req) {
  const c = parseCookies(req);
  const admin = verify(c.tw_admin);
  if (admin && admin.role === "admin") return { role: "admin", name: ADMIN_USER, email: "" };
  const p = verify(c.tw_session);
  if (p && p.role === "member" && p.id) {
    const member = await db.getMemberById(p.id);
    if (member) return { role: "member", member };
  }
  return null;
}

function sendJson(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on("end", () => { try { resolve(JSON.parse(data || "{}")); } catch { resolve({}); } });
  });
}
const safeEq = (a, b) => {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};

const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".json": "application/json" };

async function handleApi(req, res, pathname) {
  const method = req.method;

  if (pathname === "/api/health" && method === "GET") {
    try { return sendJson(res, 200, await db.health()); }
    catch { return sendJson(res, 500, { ok: false, db: db.MODE }); }
  }

  /* -------- member login (admin-added name+email only; no signup) -------- */
  if ((pathname === "/api/login" || pathname === "/api/join") && method === "POST") {
    const body = await readBody(req);
    const name = clean(body.name, 80);
    const email = clean(body.email, 120).toLowerCase();
    if (!name || !emailOk(email)) return sendJson(res, 400, { error: "Please enter your name and email." });
    const member = await db.findMemberForLogin(name, email);
    if (!member) return sendJson(res, 403, { error: "Access denied. This name/email is not registered. Ask the admin to add you first." });
    setCookie(req, res, "tw_session", sign({ role: "member", id: member.id }));
    return sendJson(res, 200, { member, state: await db.getState() });
  }

  if (pathname === "/api/logout" && method === "POST") {
    clearCookie(res, "tw_session"); clearCookie(res, "tw_admin");
    return sendJson(res, 200, { ok: true });
  }

  /* -------- admin (at /mm): id/password, then add/remove users -------- */
  if (pathname === "/api/admin/login" && method === "POST") {
    const body = await readBody(req);
    const user = clean(body.username || body.id, 80);
    const pass = typeof body.password === "string" ? body.password : "";
    if (!safeEq(user, ADMIN_USER) || !safeEq(pass, ADMIN_PASSWORD)) {
      return sendJson(res, 401, { error: "Invalid admin id or password." });
    }
    setCookie(req, res, "tw_admin", sign({ role: "admin" }));
    return sendJson(res, 200, { ok: true, state: await db.getState() });
  }

  if (pathname === "/api/admin/me" && method === "GET") {
    const a = verify(parseCookies(req).tw_admin);
    if (!a || a.role !== "admin") return sendJson(res, 401, { error: "Admin login required." });
    return sendJson(res, 200, { ok: true, state: await db.getState() });
  }

  const adminMembers = pathname.match(/^\/api\/admin\/members(?:\/([^/]+))?$/);
  if (adminMembers && (method === "POST" || method === "DELETE")) {
    const a = verify(parseCookies(req).tw_admin);
    if (!a || a.role !== "admin") return sendJson(res, 401, { error: "Admin login required." });
    if (method === "POST" && !adminMembers[1]) {
      const body = await readBody(req);
      const name = clean(body.name, 80);
      const email = clean(body.email, 120).toLowerCase();
      if (!name || !emailOk(email)) return sendJson(res, 400, { error: "Please enter a valid name and email." });
      const section = SECTIONS.includes(body.section) ? body.section : "";
      const { member, state } = await db.upsertMember({
        id: crypto.randomUUID(), name, email, section, joinedAt: new Date().toISOString(),
      });
      return sendJson(res, 200, { member, state });
    }
    if (method === "DELETE" && adminMembers[1]) {
      const state = await db.removeMember(decodeURIComponent(adminMembers[1]));
      if (!state) return sendJson(res, 404, { error: "User not found." });
      return sendJson(res, 200, { state });
    }
    return sendJson(res, 404, { error: "Not found." });
  }

  /* -------- everything below requires a logged-in member (or admin) -------- */
  if (pathname === "/api/me" && method === "GET") {
    const u = await currentUser(req);
    if (!u) return sendJson(res, 401, { error: "Please log in." });
    return sendJson(res, 200, u.role === "admin" ? { admin: true } : { member: u.member });
  }

  const user = await currentUser(req);
  if (!user) return sendJson(res, 401, { error: "Please log in." });

  if (pathname === "/api/state" && method === "GET") return sendJson(res, 200, await db.getState());

  if (pathname === "/api/workspace" && method === "PATCH") {
    const body = await readBody(req);
    const name = clean(body.name, 80);
    if (!name) return sendJson(res, 400, { error: "Workspace name is required." });
    return sendJson(res, 200, await db.setWorkspaceName(name));
  }

  if (pathname === "/api/tasks" && method === "POST") {
    const b = await readBody(req);
    const title = clean(b.title, 200);
    if (!title) return sendJson(res, 400, { error: "Task title is required." });
    const task = {
      id: crypto.randomUUID(), title,
      description: clean(b.description, 1000),
      assigneeEmail: emailOk(b.assigneeEmail) ? clean(b.assigneeEmail, 120).toLowerCase() : "",
      priority: PRIORITIES.includes(b.priority) ? b.priority : "Medium",
      due: /^\d{4}-\d{2}-\d{2}$/.test(b.due || "") ? b.due : "",
      section: SECTIONS.includes(b.section) ? b.section : "frontend",
      status: STATUSES.includes(b.status) ? b.status : "todo",
      createdAt: new Date().toISOString(),
    };
    return sendJson(res, 201, await db.createTask(task));
  }

  const taskMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (taskMatch) {
    const id = decodeURIComponent(taskMatch[1]);
    if (method === "PATCH") {
      const b = await readBody(req);
      const patch = {};
      if ("title" in b) { const t = clean(b.title, 200); if (!t) return sendJson(res, 400, { error: "Task title is required." }); patch.title = t; }
      if ("description" in b) patch.description = clean(b.description, 1000);
      if ("assigneeEmail" in b) patch.assigneeEmail = emailOk(b.assigneeEmail) ? clean(b.assigneeEmail, 120).toLowerCase() : "";
      if ("priority" in b && PRIORITIES.includes(b.priority)) patch.priority = b.priority;
      if ("due" in b) patch.due = /^\d{4}-\d{2}-\d{2}$/.test(b.due || "") ? b.due : "";
      if ("section" in b) patch.section = SECTIONS.includes(b.section) ? b.section : "frontend";
      if ("status" in b && STATUSES.includes(b.status)) patch.status = b.status;
      const updated = await db.updateTask(id, patch);
      if (!updated) return sendJson(res, 404, { error: "Task not found." });
      return sendJson(res, 200, updated);
    }
    if (method === "DELETE") {
      if (!(await db.getTaskById(id))) return sendJson(res, 404, { error: "Task not found." });
      return sendJson(res, 200, { state: await db.deleteTask(id) });
    }
  }
  return sendJson(res, 404, { error: "Not found." });
}

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "index.html"
    : (pathname === "/mm" || pathname === "/mm/") ? "admin.html"
    : pathname.replace(/^\/+/, "");
  const filePath = path.join(PUBLIC, rel);
  if (!path.resolve(filePath).startsWith(PUBLIC) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404); return res.end("Not found");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(filePath)] || "text/plain" });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  try {
    if (pathname.startsWith("/api/")) return await handleApi(req, res, pathname);
    serveStatic(req, res, pathname);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: "Server error." });
  }
});

db.init()
  .then(() => server.listen(PORT, () => console.log(`Team Workspace running at http://localhost:${PORT} (admin panel: /mm)`)))
  .catch((err) => { console.error(err); process.exit(1); });
