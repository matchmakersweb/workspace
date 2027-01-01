// Admin panel (/mm) — login with admin id/password, then add/remove users.
const $ = (s) => document.querySelector(s);
const SECTION_LABEL = { frontend: "Frontend", backend: "Backend", ai: "AI Models" };
let state = { members: [], tasks: [] };

const esc = (s = "") => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const initials = (name = "?") => name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();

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
function showPanel() {
  $("#adminLoginBox").classList.add("hidden");
  $("#adminPanel").classList.remove("hidden");
  renderMembers();
}
function showLogin() {
  $("#adminPanel").classList.add("hidden");
  $("#adminLoginBox").classList.remove("hidden");
  $("#adminUser").focus();
}

function renderMembers() {
  $("#adminMemberList").innerHTML = state.members.length
    ? state.members.map((m) => {
        const open = state.tasks.filter((t) => t.assigneeEmail === m.email && t.status !== "done").length;
        return `<div class="member-row"><span class="avatar">${esc(initials(m.name))}</span>
          <span><strong>${esc(m.name)}</strong><small>${esc(m.email)}</small></span>
          ${m.section ? `<span class="pill field-pill">${esc(SECTION_LABEL[m.section] || m.section)}</span>` : ""}
          <span class="count">${open} open task${open === 1 ? "" : "s"}</span>
          <button class="btn danger-btn" data-remove="${esc(m.id)}" data-name="${esc(m.name)}">Remove</button></div>`;
      }).join("")
    : `<p class="muted">No users yet. Add people above — only they can log in.</p>`;
  document.querySelectorAll("[data-remove]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm(`Remove "${b.dataset.name}"? They will no longer be able to log in. Their tasks stay on the board.`)) return;
      try {
        const d = await api(`/api/admin/members/${b.dataset.remove}`, { method: "DELETE" });
        state = d.state; renderMembers(); toast("User removed");
      } catch (err) { toast(err.message); }
    }));
}

$("#adminLoginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#adminError").textContent = "";
  try {
    const d = await api("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ username: $("#adminUser").value.trim(), password: $("#adminPass").value }),
    });
    state = d.state; showPanel(); toast("Welcome, admin");
  } catch (err) { $("#adminError").textContent = err.message; }
});

$("#addMemberForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const d = await api("/api/admin/members", {
      method: "POST",
      body: JSON.stringify({
        name: $("#memberName").value.trim(),
        email: $("#memberEmail").value.trim(),
        section: $("#memberSection").value,
      }),
    });
    state = d.state; $("#memberName").value = ""; $("#memberEmail").value = "";
    renderMembers(); toast("User added — they can now log in with that name + email");
  } catch (err) { toast(err.message); }
});

$("#adminLogoutBtn").addEventListener("click", async () => {
  try { await api("/api/logout", { method: "POST" }); } catch { /* already logged out */ }
  showLogin();
});

(async () => {
  try {
    const d = await api("/api/admin/me");
    state = d.state; showPanel();
  } catch { showLogin(); }
})();
