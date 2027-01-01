// Database layer: Neon Postgres when DATABASE_URL is set, data/db.json otherwise.
// Both backends expose the same async API and return the same state shape
// the frontend already expects: { workspace: { name }, members: [...], tasks: [...] }
const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");

// Minimal .env loader (no dependency). Real env vars (hosting dashboard) win.
(function loadEnvFile() {
  try {
    for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/);
      if (!m || process.env[m[1]] !== undefined) continue;
      process.env[m[1]] = (m[2] || "").replace(/^['"]|['"]$/g, "");
    }
  } catch { /* no .env file — fine */ }
})();

const DATABASE_URL = process.env.DATABASE_URL || "";
const MODE = DATABASE_URL ? "neon" : "file";

/* ---------------- file fallback (original behaviour) ---------------- */
function defaultDb() {
  return { workspace: { name: "Team Workspace" }, members: [], tasks: [] };
}
const SECTIONS = ["frontend", "backend", "ai"];
const normSection = (s) => (SECTIONS.includes(s) ? s : "frontend");

function loadFileDb() {
  try {
    const db = { ...defaultDb(), ...JSON.parse(fs.readFileSync(DB_FILE, "utf8")) };
    db.members = (db.members || []).map((m) => ({ joinedAt: new Date().toISOString(), ...m, section: m.section || "" }));
    db.tasks = (db.tasks || []).map((t) => ({ ...t, section: normSection(t.section) }));
    return db;
  } catch { return defaultDb(); }
}
function saveFileDb(db) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

/* ---------------- Neon / Postgres ---------------- */
let pool = null;

const iso = (v) => (v instanceof Date ? v.toISOString() : v);
const memberRow = (r) => ({ id: r.id, name: r.name, email: r.email, section: r.section || "", joinedAt: iso(r.joined_at) });
const taskRow = (r) => ({
  id: r.id, title: r.title, description: r.description,
  assigneeEmail: r.assignee_email, priority: r.priority, due: r.due,
  section: normSection(r.section),
  status: r.status, createdAt: iso(r.created_at),
});

async function initPg() {
  const { Pool } = require("pg");
  // Neon strings end with ?sslmode=require (&channel_binding=require on newer
  // ones). Recent pg warns/chokes on those, so strip them and require TLS
  // explicitly instead (encryption on; works with Neon's pooled endpoint).
  let connectionString = DATABASE_URL;
  let useSsl = true; // Neon requires TLS; only a plain local Postgres opts out
  try {
    const u = new URL(DATABASE_URL);
    useSsl = /\.neon\.tech$/i.test(u.hostname) || u.searchParams.has("sslmode");
    u.searchParams.delete("sslmode");
    u.searchParams.delete("channel_binding");
    connectionString = u.toString();
  } catch { /* unparsable — pass through with TLS */ }
  pool = new Pool({
    connectionString,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    max: 5,
  });
  pool.on("error", (err) => console.error("Postgres pool error:", err.message));

  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspace (
      id        INT PRIMARY KEY CHECK (id = 1),
      name      TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS members (
      id         UUID PRIMARY KEY,
      name       TEXT NOT NULL,
      email      TEXT NOT NULL UNIQUE,
      section    TEXT NOT NULL DEFAULT '',
      joined_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id              UUID PRIMARY KEY,
      title           TEXT NOT NULL,
      description     TEXT NOT NULL DEFAULT '',
      assignee_email  TEXT NOT NULL DEFAULT '',
      priority        TEXT NOT NULL DEFAULT 'Medium',
      due             TEXT NOT NULL DEFAULT '',
      section         TEXT NOT NULL DEFAULT 'frontend',
      status          TEXT NOT NULL DEFAULT 'todo',
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE members ADD COLUMN IF NOT EXISTS section TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN IF NOT EXISTS section TEXT NOT NULL DEFAULT 'frontend';
    CREATE INDEX IF NOT EXISTS tasks_status_idx ON tasks (status);
    CREATE INDEX IF NOT EXISTS tasks_assignee_idx ON tasks (assignee_email);
    INSERT INTO workspace (id, name) VALUES (1, 'Team Workspace')
      ON CONFLICT (id) DO NOTHING;
  `);
  await seedFromFileIfEmpty();
}

// One-time migration: if Neon is empty but data/db.json has data, copy it over
// so switching to cloud does not lose existing members/tasks.
async function seedFromFileIfEmpty() {
  const { rows } = await pool.query(
    "SELECT (SELECT count(*) FROM members) + (SELECT count(*) FROM tasks) AS n"
  );
  if (Number(rows[0].n) !== 0) return;
  const local = loadFileDb();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (local.workspace.name && local.workspace.name !== "Team Workspace") {
      await client.query("UPDATE workspace SET name = $1 WHERE id = 1", [local.workspace.name]);
    }
    for (const m of local.members || []) {
      await client.query(
        "INSERT INTO members (id, name, email, section, joined_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING",
        [m.id, m.name, String(m.email).toLowerCase(), m.section || "", m.joinedAt || new Date().toISOString()]
      );
    }
    for (const t of local.tasks || []) {
      await client.query(
        `INSERT INTO tasks (id, title, description, assignee_email, priority, due, section, status, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
        [t.id, t.title, t.description || "", t.assigneeEmail || "", t.priority || "Medium",
         t.due || "", normSection(t.section), t.status || "todo", t.createdAt || new Date().toISOString()]
      );
    }
    await client.query("COMMIT");
    if (local.members.length || local.tasks.length) {
      console.log(`Seeded Neon from data/db.json (${local.members.length} members, ${local.tasks.length} tasks).`);
    }
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

/* ---------------- shared API (used by server.js) ---------------- */
async function init() {
  if (MODE === "neon") {
    // Fail fast with a clear message instead of silently serving from a file
    // while the user thinks data is in the cloud.
    try { await initPg(); }
    catch (err) {
      console.error("\nCould not connect to Neon using DATABASE_URL.");
      console.error("Check that .env / hosting env var contains the full Neon connection string");
      console.error("(Project > Connect > Connection string, pooled endpoint, usually ends with ?sslmode=require).\n");
      throw err;
    }
    console.log("Database: Neon Postgres (DATABASE_URL set)");
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(DB_FILE)) saveFileDb(defaultDb());
    console.log("Database: local file data/db.json (DATABASE_URL not set — set it to use Neon)");
  }
}

async function getState() {
  if (MODE === "file") return loadFileDb();
  // Sequential on purpose: tiny tables, and it avoids opening parallel
  // pool connections for a single read.
  const ws = await pool.query("SELECT name FROM workspace WHERE id = 1");
  const members = await pool.query("SELECT * FROM members ORDER BY joined_at ASC");
  const tasks = await pool.query("SELECT * FROM tasks ORDER BY created_at ASC");
  return {
    workspace: { name: ws.rows[0]?.name || "Team Workspace" },
    members: members.rows.map(memberRow),
    tasks: tasks.rows.map(taskRow),
  };
}

async function setWorkspaceName(name) {
  if (MODE === "file") {
    const db = loadFileDb(); db.workspace.name = name; saveFileDb(db); return db;
  }
  await pool.query("UPDATE workspace SET name = $1 WHERE id = 1", [name]);
  return getState();
}

// Returns the upserted member (creates with joinedAt/member fields supplied).
async function upsertMember(member) {
  if (MODE === "file") {
    const db = loadFileDb();
    const found = db.members.find((m) => m.email === member.email);
    if (found) { found.name = member.name; found.section = member.section || ""; saveFileDb(db); return { member: found, state: db }; }
    db.members.push(member); saveFileDb(db);
    return { member, state: db };
  }
  const { rows } = await pool.query(
    `INSERT INTO members (id, name, email, section, joined_at) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name, section = EXCLUDED.section
     RETURNING *`,
    [member.id, member.name, member.email, member.section || "", member.joinedAt]
  );
  return { member: memberRow(rows[0]), state: await getState() };
}

async function getMemberById(id) {
  if (MODE === "file") return loadFileDb().members.find((m) => m.id === id) || null;
  const { rows } = await pool.query("SELECT * FROM members WHERE id = $1", [id]);
  return rows[0] ? memberRow(rows[0]) : null;
}

// Login check: BOTH name (case-insensitive) and email must match an
// admin-added member exactly. Never creates a member.
async function findMemberForLogin(name, email) {
  const n = String(name || "").trim().toLowerCase();
  const e = String(email || "").trim().toLowerCase();
  if (MODE === "file") {
    return loadFileDb().members.find(
      (m) => m.email === e && m.name.trim().toLowerCase() === n
    ) || null;
  }
  const { rows } = await pool.query(
    "SELECT * FROM members WHERE email = $1 AND lower(name) = $2", [e, n]
  );
  return rows[0] ? memberRow(rows[0]) : null;
}

// Admin removal. Tasks are kept (assigneeEmail left as-is); returns state
// or null if the member does not exist.
async function removeMember(id) {
  if (MODE === "file") {
    const db = loadFileDb();
    if (!db.members.some((m) => m.id === id)) return null;
    db.members = db.members.filter((m) => m.id !== id); saveFileDb(db);
    return db;
  }
  const { rowCount } = await pool.query("DELETE FROM members WHERE id = $1", [id]);
  return rowCount ? getState() : null;
}

async function createTask(task) {
  if (MODE === "file") {
    const db = loadFileDb(); db.tasks.push(task); saveFileDb(db);
    return { task, state: db };
  }
  const { rows } = await pool.query(
    `INSERT INTO tasks (id, title, description, assignee_email, priority, due, section, status, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [task.id, task.title, task.description, task.assigneeEmail, task.priority, task.due,
     normSection(task.section), task.status, task.createdAt]
  );
  return { task: taskRow(rows[0]), state: await getState() };
}

async function getTaskById(id) {
  if (MODE === "file") return loadFileDb().tasks.find((t) => t.id === id) || null;
  const { rows } = await pool.query("SELECT * FROM tasks WHERE id = $1", [id]);
  return rows[0] ? taskRow(rows[0]) : null;
}

// patch uses API field names; returns { task, state } or null if not found.
async function updateTask(id, patch) {
  const col = {
    title: "title", description: "description", assigneeEmail: "assignee_email",
    priority: "priority", due: "due", section: "section", status: "status",
  };
  if (patch.section !== undefined) patch.section = normSection(patch.section);
  if (MODE === "file") {
    const db = loadFileDb();
    const task = db.tasks.find((t) => t.id === id);
    if (!task) return null;
    Object.assign(task, patch); saveFileDb(db);
    return { task, state: db };
  }
  const keys = Object.keys(patch).filter((k) => col[k]);
  if (!keys.length) {
    const task = await getTaskById(id);
    return task ? { task, state: await getState() } : null;
  }
  const sets = keys.map((k, i) => `${col[k]} = $${i + 2}`).join(", ");
  const { rows } = await pool.query(
    `UPDATE tasks SET ${sets} WHERE id = $1 RETURNING *`,
    [id, ...keys.map((k) => patch[k])]
  );
  return rows[0] ? { task: taskRow(rows[0]), state: await getState() } : null;
}

async function deleteTask(id) {
  if (MODE === "file") {
    const db = loadFileDb();
    db.tasks = db.tasks.filter((t) => t.id !== id); saveFileDb(db);
    return db;
  }
  await pool.query("DELETE FROM tasks WHERE id = $1", [id]);
  return getState();
}

async function health() {
  if (MODE === "file") return { ok: true, db: "file" };
  await pool.query("SELECT 1");
  return { ok: true, db: "neon" };
}

module.exports = { MODE, SECTIONS, normSection, init, getState, setWorkspaceName, upsertMember, getMemberById, findMemberForLogin, removeMember, createTask, getTaskById, updateTask, deleteTask, health };
