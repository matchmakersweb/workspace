// Team Workspace frontend — vanilla JS, no build step.
const $ = (s) => document.querySelector(s);
const SECTIONS = [
  { key: "frontend", label: "Frontend", color: "var(--frontend)" },
  { key: "backend", label: "Backend", color: "var(--backend)" },
  { key: "ai", label: "AI Models", color: "var(--ai)" },
];
const SECTION_LABEL = Object.fromEntries(SECTIONS.map((s) => [s.key, s.label]));
const COLUMNS = [
  { key: "todo", label: "To Do", color: "var(--todo)" },
  { key: "in-progress", label: "In Progress", color: "var(--progress)" },
  { key: "done", label: "Done", color: "var(--done)" },
];
let selectedBoardSection = SECTIONS.some((s) => s.key === localStorage.getItem("tw_board_section"))
  ? localStorage.getItem("tw_board_section") : "frontend";
let state = { workspace: { name: "Team Workspace" }, members: [], tasks: [] };
let me = JSON.parse(localStorage.getItem("tw_user") || "null");

const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const initials = (name = "?") => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
const memberByEmail = (email) => state.members.find((m) => m.email === email);

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", headers: { "Content-Type": "application/json" }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg; t.classList.remove("hidden");
  setTimeout(() => t.classList.add("hidden"), 2200);
}

/* ---------- Login (admin-added name + email only; no signup) ---------- */
$("#joinForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#joinError").textContent = "";
  try {
    const name = $("#joinName").value.trim(), email = $("#joinEmail").value.trim();
    const { member, state: s } = await api("/api/login", { method: "POST", body: JSON.stringify({ name, email }) });
    me = { name: member.name, email: member.email };
    localStorage.setItem("tw_user", JSON.stringify(me));
    state = s; enterApp();
    toast(`Welcome, ${member.name.split(" ")[0]}!`);
  } catch (err) { $("#joinError").textContent = err.message; }
});
$("#leaveBtn").addEventListener("click", async () => {
  if (!confirm("Log out? Your tasks will stay in the workspace.")) return;
  try { await api("/api/logout", { method: "POST" }); } catch { /* cookie may already be gone */ }
  localStorage.removeItem("tw_user"); me = null; location.reload();
});

/* ---------- Views ---------- */
document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b === btn));
    const team = btn.dataset.view === "team";
    $("#boardView").classList.toggle("hidden", team);
    $("#teamView").classList.toggle("hidden", !team);
  });
});
document.querySelectorAll("[data-section-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    selectedBoardSection = btn.dataset.sectionTab;
    localStorage.setItem("tw_board_section", selectedBoardSection);
    render();
  });
});

/* ---------- Rendering ---------- */
function render() {
  $("#wsName").textContent = "✓  " + state.workspace.name;
  $("#memberCount").textContent = state.members.length;
  if (me) { $("#myAvatar").textContent = initials(me.name); $("#myName").textContent = me.name; $("#myEmail").textContent = me.email; }

  const q = $("#search").value.trim().toLowerCase();
  const who = $("#filterAssignee").value;
  const visible = state.tasks.filter((t) =>
    (!who || t.assigneeEmail === who) &&
    (!q || (t.title + " " + t.description).toLowerCase().includes(q)));

  const sectionTasks = state.tasks.filter((t) => (t.section || "frontend") === selectedBoardSection);
  const done = sectionTasks.filter((t) => t.status === "done").length;
  $("#stats").textContent = `${SECTION_LABEL[selectedBoardSection]} · ${sectionTasks.length} tasks · ${sectionTasks.length - done} open · ${done} done`;
  document.querySelectorAll("[data-section-tab]").forEach((btn) => {
    const active = btn.dataset.sectionTab === selectedBoardSection;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
  });

  // Assignee filter options (keep current selection)
  const prevWho = $("#filterAssignee").value;
  $("#filterAssignee").innerHTML = `<option value="">Everyone</option>` +
    state.members.map((m) => `<option value="${esc(m.email)}" ${m.email === prevWho ? "selected" : ""}>${esc(m.name)}</option>`).join("");

  $("#board").innerHTML = COLUMNS.map((col) => {
    const tasks = visible.filter((t) =>
      (t.section || "frontend") === selectedBoardSection && (t.status || "todo") === col.key
    );
    return `<div class="column" data-status="${col.key}">
      <div class="col-head"><span class="dot" style="background:${col.color}"></span>${col.label}
        <span class="col-count">${tasks.length}</span>
        <button class="add-btn" data-add="${col.key}" title="Add task to ${col.label}">+</button></div>
      ${tasks.length ? tasks.map(taskHtml).join("") : `<div class="empty">No tasks here</div>`}
    </div>`;
  }).join("");

  $("#memberList").innerHTML = state.members.length
    ? state.members.map((m) => {
        const open = state.tasks.filter((t) => t.assigneeEmail === m.email && t.status !== "done").length;
        return `<div class="member-row"><span class="avatar">${esc(initials(m.name))}</span>
          <span><strong>${esc(m.name)}</strong><small>${esc(m.email)}</small></span>
          ${m.section ? `<span class="pill field-pill">${esc(SECTION_LABEL[m.section] || m.section)}</span>` : ""}
          <span class="count">${open} open task${open === 1 ? "" : "s"}</span></div>`;
      }).join("")
    : `<p class="muted">No team members yet. Ask the admin to add people at /mm.</p>`;

  bindBoardEvents();
}

function taskHtml(t) {
  const assignee = memberByEmail(t.assigneeEmail);
  const today = new Date().toISOString().slice(0, 10);
  const overdue = t.due && t.due < today && t.status !== "done";
  return `<article class="task" draggable="true" data-id="${t.id}">
    <h4>${esc(t.title)}</h4>
    ${t.description ? `<p class="task-desc">${esc(t.description)}</p>` : ""}
    <div class="task-meta">
      ${t.priority ? `<span class="pill ${esc(t.priority)}">${esc(t.priority)}</span>` : ""}
      ${t.due ? `<span class="${overdue ? "overdue" : ""}">📅 ${esc(t.due)}${overdue ? " (overdue)" : ""}</span>` : ""}
      ${assignee ? `<span class="avatar" title="${esc(assignee.name)}">${esc(initials(assignee.name))}</span>` : ""}
      <span class="task-actions">
        <button data-edit="${t.id}" title="Edit">✎</button>
        <button data-delete="${t.id}" title="Delete">🗑</button>
      </span>
    </div></article>`;
}

function bindBoardEvents() {
  document.querySelectorAll("[data-add]").forEach((b) =>
    b.addEventListener("click", () => openTaskModal(null, selectedBoardSection, b.dataset.add)));
  document.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", (e) => { e.stopPropagation(); openTaskModal(b.dataset.edit); }));
  document.querySelectorAll("[data-delete]").forEach((b) =>
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      const task = state.tasks.find((t) => t.id === b.dataset.delete);
      if (!confirm(`Delete "${task ? task.title : "this task"}"?`)) return;
      try { const d = await api(`/api/tasks/${b.dataset.delete}`, { method: "DELETE" }); state = d.state; render(); toast("Task deleted"); }
      catch (err) { toast(err.message); }
    }));
  document.querySelectorAll(".task").forEach((el) => {
    el.addEventListener("dragstart", (e) => e.dataTransfer.setData("text/plain", el.dataset.id));
    el.addEventListener("dblclick", () => openTaskModal(el.dataset.id));
  });
  document.querySelectorAll(".column").forEach((col) => {
    col.addEventListener("dragover", (e) => { e.preventDefault(); col.classList.add("drag-over"); });
    col.addEventListener("dragleave", () => col.classList.remove("drag-over"));
    col.addEventListener("drop", async (e) => {
      e.preventDefault(); col.classList.remove("drag-over");
      const id = e.dataTransfer.getData("text/plain");
      const task = state.tasks.find((t) => t.id === id);
      if (!task || (task.section || "frontend") !== selectedBoardSection || task.status === col.dataset.status) return;
      const prev = task.status; task.status = col.dataset.status; render(); // optimistic
      try { const d = await api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify({ status: col.dataset.status }) }); state = d.state; render(); }
      catch (err) { task.status = prev; render(); toast(err.message); }
    });
  });
}

/* ---------- Task modal ---------- */
function fillAssignees(selected = "") {
  $("#taskAssignee").innerHTML = `<option value="">Unassigned</option>` +
    state.members.map((m) => `<option value="${esc(m.email)}" ${m.email === selected ? "selected" : ""}>${esc(m.name)}</option>`).join("");
}
function openTaskModal(id = null, section = selectedBoardSection, status = "todo") {
  $("#taskError").textContent = "";
  const task = id ? state.tasks.find((t) => t.id === id) : null;
  $("#taskModalTitle").textContent = task ? "Edit task" : "New task";
  $("#taskId").value = task ? task.id : "";
  $("#taskTitle").value = task ? task.title : "";
  $("#taskDesc").value = task ? task.description : "";
  $("#taskPriority").value = task ? task.priority : "Medium";
  $("#taskDue").value = task ? task.due : "";
  $("#taskStatus").value = task ? task.status : status;
  $("#taskSection").value = task ? (task.section || "frontend") : section;
  fillAssignees(task ? task.assigneeEmail : (me ? me.email : ""));
  $("#taskModal").classList.remove("hidden");
  $("#taskTitle").focus();
}
function closeTaskModal() { $("#taskModal").classList.add("hidden"); }
$("#newTaskBtn").addEventListener("click", () => openTaskModal());
$("#cancelTask").addEventListener("click", closeTaskModal);
$("#taskModal").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeTaskModal(); });
$("#taskForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#taskError").textContent = "";
  const payload = {
    title: $("#taskTitle").value.trim(), description: $("#taskDesc").value.trim(),
    assigneeEmail: $("#taskAssignee").value, priority: $("#taskPriority").value,
    due: $("#taskDue").value, status: $("#taskStatus").value, section: $("#taskSection").value,
  };
  const id = $("#taskId").value;
  try {
    const d = id
      ? await api(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify(payload) })
      : await api("/api/tasks", { method: "POST", body: JSON.stringify(payload) });
    state = d.state; closeTaskModal(); render(); toast(id ? "Task updated" : "Task created");
  } catch (err) { $("#taskError").textContent = err.message; }
});

/* Team is read-only here — members are added/removed by the admin at /mm. */

/* ---------- Toolbar / workspace name ---------- */
$("#search").addEventListener("input", render);
$("#filterAssignee").addEventListener("change", render);
$("#wsName").addEventListener("click", async () => {
  const name = prompt("Workspace name:", state.workspace.name);
  if (!name || !name.trim() || name.trim() === state.workspace.name) return;
  try { state = await api("/api/workspace", { method: "PATCH", body: JSON.stringify({ name: name.trim() }) }); render(); }
  catch (err) { toast(err.message); }
});

/* ---------- Boot ---------- */
async function refresh() { state = await api("/api/state"); }
function enterApp() { $("#joinScreen").classList.add("hidden"); $("#app").classList.remove("hidden"); render(); }
function showLogin(msg = "") {
  localStorage.removeItem("tw_user"); me = null;
  $("#joinScreen").classList.remove("hidden");
  if (msg) $("#joinError").textContent = msg;
  $("#joinName").focus();
}
(async () => {
  try {
    // Server session cookie is the source of truth (re-checked server-side,
    // so a user removed by the admin is logged out on next load/request).
    const who = await api("/api/me");
    if (who.member) {
      me = { name: who.member.name, email: who.member.email };
      localStorage.setItem("tw_user", JSON.stringify(me));
    } else {
      me = { name: "Admin", email: "" };
    }
    await refresh(); enterApp();
  } catch (err) {
    if (/log in/i.test(err.message)) showLogin();
    else showLogin("Could not reach the server. Is it running?");
  }
})();
