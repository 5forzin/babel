/**
 * Minimalist studio web portal served at https://babel.sforzin.dev/
 * Displays Babel's Cloud Component Registry (with live previews), Free/Plus/Pro plans,
 * Invite Code redemption, Account login, and Admin console.
 */
export function renderCloudPortalHtml(publicUrl: string): string {
  const safeOrigin = publicUrl.replace(/"/g, "&quot;");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none'%3E%3Crect width='24' height='24' rx='5.5' fill='%230D0E11'/%3E%3Cg transform='translate(2.4 2.4) scale(0.8)'%3E%3Cpath d='M12 2.2L17.4 6.6L12 9.8L6.6 6.6L12 2.2Z' fill='%23EBEDEF'/%3E%3Cpath d='M5.2 9.1L12 13.1L18.8 9.1L20.4 12.4L12 17.3L3.6 12.4L5.2 9.1Z' fill='%23EBEDEF'/%3E%3Cpath d='M3.1 15.1L12 20.2L20.9 15.1L21.7 17.4L12 22.4L2.3 17.4L3.1 15.1Z' fill='%23EBEDEF'/%3E%3C/g%3E%3C/svg%3E" />
  <title>Babel Cloud — Modular AI Agent Harness &amp; Component Registry</title>
  <style>
    :root {
      --bg: #0D0E11;
      --s1: #131518;
      --s2: #1B1D20;
      --s3: #232529;
      --ink1: #EBEDEF;
      --ink2: #A2A5AA;
      --ink3: #7D8085;
      --hair: rgba(255,255,255,0.08);
      --strong: rgba(255,255,255,0.16);
      --accent: #6893F8;
      --ok: #4ADE80;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; background: var(--bg); color: var(--ink1);
      font-family: "Geist Variable", "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      font-size: 14px; line-height: 1.5; -webkit-font-smoothing: antialiased;
    }
    a { color: inherit; text-decoration: none; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 0 24px; }
    header {
      position: sticky; top: 0; z-index: 20;
      border-bottom: 1px solid var(--hair);
      background: rgba(13,14,17,0.88); backdrop-filter: blur(12px);
    }
    .nav { height: 60px; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 600; font-size: 15px; letter-spacing: -0.02em; }
    .nav-links { display: flex; align-items: center; gap: 10px; }
    .btn {
      height: 34px; padding: 0 14px; border-radius: 8px; border: 1px solid var(--hair);
      background: transparent; color: var(--ink1); font: inherit; font-size: 13px; font-weight: 500;
      cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
    }
    .btn:hover { background: rgba(255,255,255,0.06); }
    .btn-primary { background: var(--ink1); color: #0D0E11; border-color: transparent; }
    .btn-primary:hover { background: #fff; }
    .hero { padding: 64px 0 40px; text-align: center; }
    .hero h1 { font-size: clamp(32px, 5vw, 48px); line-height: 1.1; letter-spacing: -0.03em; margin: 0; font-weight: 600; }
    .hero p { max-width: 620px; margin: 16px auto 0; color: var(--ink2); font-size: 16px; }
    .hero-actions { margin-top: 24px; display: flex; justify-content: center; gap: 10px; flex-wrap: wrap; }
    .tabs { display: flex; gap: 6px; border-bottom: 1px solid var(--hair); padding-bottom: 12px; margin-bottom: 24px; }
    .tab { height: 34px; padding: 0 14px; border-radius: 8px; border: 0; background: transparent; color: var(--ink2); font: inherit; font-weight: 500; cursor: pointer; }
    .tab.active { background: var(--s2); color: var(--ink1); box-shadow: inset 0 0 0 1px var(--strong); }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 16px; }
    .card {
      border-radius: 14px; border: 1px solid var(--hair); background: var(--s1);
      padding: 18px; display: flex; flex-direction: column; justify-content: space-between; gap: 14px;
    }
    .card.featured { border-color: var(--strong); background: var(--s2); }
    .pill {
      display: inline-flex; align-items: center; padding: 2px 8px; border-radius: 999px;
      font-size: 11px; font-weight: 500; border: 1px solid var(--hair); color: var(--ink2);
    }
    .pill.plus { color: #93C5FD; border-color: rgba(147,197,253,0.3); }
    .pill.pro { color: #FCD34D; border-color: rgba(252,211,77,0.35); }
    .preview-frame { width: 100%; height: 152px; border: 1px solid var(--hair); border-radius: 10px; background: #0D0E11; }
    .input {
      height: 38px; width: 100%; border-radius: 10px; border: 1px solid var(--hair);
      background: var(--s2); color: var(--ink1); padding: 0 12px; font: inherit;
    }
    textarea.input { height: auto; padding: 10px 12px; }
    .modal-bg {
      position: fixed; inset: 0; background: rgba(0,0,0,0.65); display: none;
      align-items: center; justify-content: center; padding: 16px; z-index: 50;
    }
    .modal-bg.open { display: flex; }
    .modal {
      width: 100%; max-width: 480px; border-radius: 16px; background: var(--s3);
      border: 1px solid var(--strong); padding: 22px; display: flex; flex-direction: column; gap: 14px;
    }
    .price { font-size: 34px; font-weight: 600; letter-spacing: -0.03em; margin: 10px 0; }
    .muted { color: var(--ink3); font-size: 13px; }
    pre.code {
      margin: 0; max-height: 280px; overflow: auto; background: #0D0E11;
      border: 1px solid var(--hair); border-radius: 10px; padding: 12px; font-size: 12px; color: var(--ink1);
      white-space: pre-wrap; word-break: break-word;
    }
    .hidden { display: none !important; }
    footer { margin-top: 64px; border-top: 1px solid var(--hair); padding: 24px 0; color: var(--ink3); font-size: 12px; display: flex; justify-content: space-between; }
  </style>
</head>
<body>
  <header>
    <div class="wrap nav">
      <a class="brand" href="/">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
          <path d="M12 2.2L17.4 6.6L12 9.8L6.6 6.6L12 2.2Z" fill="#EBEDEF"/>
          <path d="M5.2 9.1L12 13.1L18.8 9.1L20.4 12.4L12 17.3L3.6 12.4L5.2 9.1Z" fill="#EBEDEF"/>
          <path d="M3.1 15.1L12 20.2L20.9 15.1L21.7 17.4L12 22.4L2.3 17.4L3.1 15.1Z" fill="#EBEDEF"/>
        </svg>
        <span>Babel Cloud</span>
      </a>
      <div class="nav-links">
        <a class="btn" href="https://github.com/5forzin/babel" target="_blank" rel="noreferrer">GitHub (MIT)</a>
        <span id="userPill" class="pill hidden"></span>
        <button id="authBtn" class="btn btn-primary" onclick="openAuth()">Sign in</button>
        <button id="logoutBtn" class="btn hidden" onclick="logout()">Sign out</button>
      </div>
    </div>
  </header>

  <main class="wrap">
    <section class="hero">
      <h1>Open-source agent harness.<br/>Cloud-synced living library &amp; relay.</h1>
      <p>Run Babel locally for free with your own API keys, or upgrade to Plus or Pro for curated component packs, cross-machine Sync, and zero-config Babel Node Relay.</p>
      <div class="hero-actions">
        <a class="btn btn-primary" href="https://github.com/5forzin/babel" target="_blank" rel="noreferrer">Download Open Source Harness</a>
        <button class="btn" onclick="switchTab('plans')">View Plus &amp; Pro Plans</button>
      </div>
    </section>

    <div class="tabs">
      <button class="tab active" data-tab="registry" onclick="switchTab('registry')">Component Registry</button>
      <button class="tab" data-tab="plans" onclick="switchTab('plans')">Plans (Free · Plus · Pro)</button>
      <button class="tab hidden" id="adminTabBtn" data-tab="admin" onclick="switchTab('admin')">Admin Console</button>
    </div>

    <section id="panel-registry">
      <div style="display:flex;gap:10px;margin-bottom:18px;flex-wrap:wrap">
        <input id="regSearch" class="input" style="max-width:420px" placeholder="Search curated UI components, tags, frameworks..." oninput="loadRegistry()" />
        <button id="publishBtn" class="btn btn-primary hidden" onclick="openPublish()">+ Publish Component</button>
      </div>
      <div id="registryGrid" class="grid"></div>
    </section>

    <section id="panel-plans" class="hidden">
      <div class="grid">
        <div class="card">
          <div>
            <span class="pill">Open Source · MIT</span>
            <h3 style="margin:10px 0 4px">Local (Free)</h3>
            <div class="price">$0<span class="muted"> / forever</span></div>
            <p class="muted">Full local-first Babel Desktop + Daemon with BYOK models, Embedded Browser, Integrated Terminal, FTS5 Library, and LAN/SSH Nodes.</p>
          </div>
          <a class="btn" href="https://github.com/5forzin/babel" target="_blank" rel="noreferrer" style="justify-content:center">Use Free Locally</a>
        </div>
        <div class="card featured">
          <div>
            <span class="pill plus">Most Popular</span>
            <h3 style="margin:10px 0 4px">Babel Plus</h3>
            <div class="price">$9<span class="muted"> / month</span></div>
            <p class="muted">Voice Dictation &amp; real-time Live Voice included (no API keys), Cloud Sync across machines, Plus Component Registry packs, and Managed Babel Relay for up to 5 remote machines.</p>
          </div>
          <button class="btn btn-primary" style="justify-content:center" onclick="startUpgrade('plus')">Upgrade to Plus</button>
        </div>
        <div class="card">
          <div>
            <span class="pill pro">Power &amp; Teams</span>
            <h3 style="margin:10px 0 4px">Babel Pro</h3>
            <div class="price">$24<span class="muted"> / month</span></div>
            <p class="muted">Everything in Plus (including Voice Dictation &amp; Live Voice) + Unlimited Babel Relay Nodes, 24/7 Cloud Automations, Exclusive Pro UI/Cyber Packs, and shared team workspaces.</p>
          </div>
          <button class="btn" style="justify-content:center" onclick="startUpgrade('pro')">Upgrade to Pro</button>
        </div>
      </div>

      <div class="card" style="margin-top:20px;max-width:520px">
        <div style="font-weight:500">Have an invite or gift code?</div>
        <div style="display:flex;gap:8px">
          <input id="inviteInput" class="input" placeholder="BABEL-PRO-..." />
          <button class="btn btn-primary" onclick="redeemInvite()">Redeem</button>
        </div>
        <div id="inviteMsg" class="muted"></div>
      </div>
    </section>

    <section id="panel-admin" class="hidden">
      <div class="grid">
        <div class="card">
          <h3 style="margin:0">Generate Invite / Gift Code</h3>
          <select id="adminInvitePlan" class="input">
            <option value="plus">Babel Plus</option>
            <option value="pro" selected>Babel Pro</option>
          </select>
          <input id="adminInviteUses" class="input" type="number" value="5" min="1" placeholder="Max uses" />
          <button class="btn btn-primary" onclick="createInvite()">Create Code</button>
          <div id="adminInviteOut" class="muted"></div>
        </div>
        <div class="card">
          <h3 style="margin:0">Accounts</h3>
          <div id="adminUsersList" style="display:flex;flex-direction:column;gap:8px"></div>
        </div>
      </div>
    </section>

    <footer>
      <span>Babel Cloud · ${safeOrigin}</span>
      <span>Open-source core licensed under MIT</span>
    </footer>
  </main>

  <div id="authModal" class="modal-bg" onclick="if(event.target===this)closeModals()">
    <div class="modal">
      <h3 id="authTitle" style="margin:0">Sign in to Babel Cloud</h3>
      <input id="authName" class="input hidden" placeholder="Your name" />
      <input id="authEmail" class="input" type="text" placeholder="Username or email" />
      <input id="authPass" class="input" type="password" placeholder="Password (min 8 chars)" />
      <div id="authErr" style="color:#f87171;font-size:12px"></div>
      <div style="display:flex;justify-content:space-between;align-items:center">
        <button class="btn" onclick="toggleAuthMode()" id="authSwitchBtn">Create account</button>
        <button class="btn btn-primary" onclick="submitAuth()">Continue</button>
      </div>
    </div>
  </div>

  <div id="codeModal" class="modal-bg" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="max-width:680px">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <h3 id="codeTitle" style="margin:0"></h3>
        <button class="btn" onclick="copyModalCode()">Copy Code</button>
      </div>
      <pre id="codeBody" class="code"></pre>
    </div>
  </div>

  <div id="publishModal" class="modal-bg" onclick="if(event.target===this)closeModals()">
    <div class="modal" style="max-width:620px">
      <h3 style="margin:0">Publish Component to Babel Cloud</h3>
      <input id="pubTitle" class="input" placeholder="Component title" />
      <input id="pubDesc" class="input" placeholder="Short description" />
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <input id="pubTags" class="input" placeholder="react, tailwind, hero" />
        <select id="pubPlan" class="input">
          <option value="free">Free Tier</option>
          <option value="plus">Plus Tier</option>
          <option value="pro">Pro Tier</option>
        </select>
      </div>
      <textarea id="pubCode" class="input" rows="6" placeholder="Component TSX / CSS code..."></textarea>
      <textarea id="pubPreview" class="input" rows="3" placeholder="Optional standalone HTML snippet for visual preview..."></textarea>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button class="btn" onclick="closeModals()">Cancel</button>
        <button class="btn btn-primary" onclick="submitPublish()">Publish</button>
      </div>
    </div>
  </div>

  <script>
    let token = localStorage.getItem("babel_cloud_token") || "";
    let currentUser = null;
    let isRegister = false;
    let currentModalCode = "";

    function headers() {
      const h = { "content-type": "application/json" };
      if (token) h.authorization = "Bearer " + token;
      return h;
    }

    function switchTab(id) {
      document.querySelectorAll(".tab").forEach(b => b.classList.toggle("active", b.dataset.tab === id));
      ["registry","plans","admin"].forEach(p => {
        document.getElementById("panel-" + p).classList.toggle("hidden", p !== id);
      });
      if (id === "admin") loadAdmin();
    }

    function closeModals() {
      document.querySelectorAll(".modal-bg").forEach(m => m.classList.remove("open"));
    }

    function openAuth() {
      document.getElementById("authErr").textContent = "";
      document.getElementById("authModal").classList.add("open");
    }

    function toggleAuthMode() {
      isRegister = !isRegister;
      document.getElementById("authTitle").textContent = isRegister ? "Create Babel Cloud account" : "Sign in to Babel Cloud";
      document.getElementById("authSwitchBtn").textContent = isRegister ? "Have an account? Sign in" : "Create account";
      document.getElementById("authName").classList.toggle("hidden", !isRegister);
    }

    async function submitAuth() {
      const email = document.getElementById("authEmail").value.trim();
      const password = document.getElementById("authPass").value;
      const name = document.getElementById("authName").value.trim();
      const res = await fetch(isRegister ? "/api/auth/register" : "/api/auth/login", {
        method: "POST", headers: headers(), body: JSON.stringify({ email, password, name })
      });
      const data = await res.json();
      if (!res.ok) { document.getElementById("authErr").textContent = data.error || "Auth failed"; return; }
      token = data.token;
      localStorage.setItem("babel_cloud_token", token);
      closeModals();
      await loadMe();
      await loadRegistry();
    }

    function logout() {
      token = ""; currentUser = null;
      localStorage.removeItem("babel_cloud_token");
      renderAuthState();
      loadRegistry();
    }

    function renderAuthState() {
      const pill = document.getElementById("userPill");
      const authBtn = document.getElementById("authBtn");
      const logoutBtn = document.getElementById("logoutBtn");
      const adminBtn = document.getElementById("adminTabBtn");
      const pubBtn = document.getElementById("publishBtn");
      if (currentUser) {
        pill.textContent = currentUser.name + " · " + currentUser.plan.toUpperCase();
        pill.className = "pill " + (currentUser.plan !== "free" ? currentUser.plan : "");
        pill.classList.remove("hidden");
        authBtn.classList.add("hidden");
        logoutBtn.classList.remove("hidden");
        pubBtn.classList.remove("hidden");
        adminBtn.classList.toggle("hidden", currentUser.role !== "admin");
      } else {
        pill.classList.add("hidden");
        authBtn.classList.remove("hidden");
        logoutBtn.classList.add("hidden");
        pubBtn.classList.add("hidden");
        adminBtn.classList.add("hidden");
      }
    }

    async function loadMe() {
      if (!token) { currentUser = null; renderAuthState(); return; }
      const res = await fetch("/api/auth/me", { headers: headers() });
      if (!res.ok) { logout(); return; }
      const data = await res.json();
      currentUser = data.account;
      renderAuthState();
    }

    async function loadRegistry() {
      const q = document.getElementById("regSearch").value.trim();
      const res = await fetch("/api/registry" + (q ? "?q=" + encodeURIComponent(q) : ""), { headers: headers() });
      const data = await res.json();
      const grid = document.getElementById("registryGrid");
      grid.innerHTML = "";
      for (const item of (data.items || [])) {
        const card = document.createElement("div");
        card.className = "card";
        const planBadge = item.requiredPlan === "free" ? "Free" : item.requiredPlan.toUpperCase();
        card.innerHTML =
          '<div>' +
            '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">' +
              '<strong>' + escapeHtml(item.title) + '</strong>' +
              '<span class="pill ' + item.requiredPlan + '">' + planBadge + '</span>' +
            '</div>' +
            '<p class="muted" style="margin:6px 0 10px">' + escapeHtml(item.description) + '</p>' +
            (item.previewHtml ? '<iframe class="preview-frame" sandbox="allow-scripts" srcdoc="' + escapeAttr(item.previewHtml) + '"></iframe>' : '') +
          '</div>' +
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">' +
            '<span class="muted">' + escapeHtml(item.framework) + ' · ' + item.downloads + ' installs</span>' +
            (item.locked
              ? '<button class="btn" onclick="switchTab(\\'plans\\')">Requires ' + planBadge + '</button>'
              : '<button class="btn btn-primary" data-id="' + escapeAttr(item.id) + '">View Code</button>') +
          '</div>';
        const btn = card.querySelector("button[data-id]");
        if (btn) btn.onclick = () => openCode(item);
        grid.appendChild(card);
      }
    }

    function openCode(item) {
      currentModalCode = item.code || "";
      document.getElementById("codeTitle").textContent = item.title;
      document.getElementById("codeBody").textContent = currentModalCode;
      document.getElementById("codeModal").classList.add("open");
    }
    function copyModalCode() { navigator.clipboard?.writeText(currentModalCode); }
    function openPublish() { document.getElementById("publishModal").classList.add("open"); }

    async function submitPublish() {
      const res = await fetch("/api/registry", {
        method: "POST", headers: headers(),
        body: JSON.stringify({
          title: document.getElementById("pubTitle").value,
          description: document.getElementById("pubDesc").value,
          tags: document.getElementById("pubTags").value.split(",").map(s => s.trim()).filter(Boolean),
          requiredPlan: document.getElementById("pubPlan").value,
          code: document.getElementById("pubCode").value,
          previewHtml: document.getElementById("pubPreview").value || null
        })
      });
      if (res.ok) { closeModals(); loadRegistry(); }
    }

    async function redeemInvite() {
      if (!currentUser) { openAuth(); return; }
      const code = document.getElementById("inviteInput").value.trim();
      const res = await fetch("/api/auth/redeem", { method: "POST", headers: headers(), body: JSON.stringify({ code }) });
      const data = await res.json();
      document.getElementById("inviteMsg").textContent = res.ok ? ("Activated " + data.account.plan.toUpperCase() + "!") : (data.error || "Invalid code");
      if (res.ok) { await loadMe(); await loadRegistry(); }
    }

    async function startUpgrade(plan) {
      if (!currentUser) { openAuth(); return; }
      const res = await fetch("/api/billing/checkout", { method: "POST", headers: headers(), body: JSON.stringify({ plan }) });
      const data = await res.json();
      if (data.checkoutUrl) { location.href = data.checkoutUrl; return; }
      alert(data.message || data.error || "Checkout is not enabled yet. Use an invite code or configure Stripe keys on the server.");
    }

    async function loadAdmin() {
      const res = await fetch("/api/admin/users", { headers: headers() });
      if (!res.ok) return;
      const data = await res.json();
      const box = document.getElementById("adminUsersList");
      box.innerHTML = "";
      for (const u of (data.users || [])) {
        const row = document.createElement("div");
        row.style.cssText = "display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px;border-radius:8px;background:#0d0e11";
        row.innerHTML = '<div><div style="font-weight:500">' + escapeHtml(u.email) + '</div><div class="muted">' + escapeHtml(u.name) + ' · ' + u.plan + '</div></div>';
        const sel = document.createElement("select");
        sel.className = "input"; sel.style.width = "100px";
        ["free","plus","pro"].forEach(p => { const o = document.createElement("option"); o.value = p; o.textContent = p; o.selected = u.plan === p; sel.appendChild(o); });
        sel.onchange = async () => {
          await fetch("/api/admin/users/" + encodeURIComponent(u.id), { method: "PATCH", headers: headers(), body: JSON.stringify({ plan: sel.value }) });
          loadAdmin();
        };
        row.appendChild(sel);
        box.appendChild(row);
      }
    }

    async function createInvite() {
      const res = await fetch("/api/admin/invites", {
        method: "POST", headers: headers(),
        body: JSON.stringify({ plan: document.getElementById("adminInvitePlan").value, maxUses: Number(document.getElementById("adminInviteUses").value) || 1 })
      });
      const data = await res.json();
      document.getElementById("adminInviteOut").textContent = data.code ? ("Code: " + data.code) : (data.error || "Error");
    }

    function escapeHtml(s) { return String(s || "").replace(/[&<>"]/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c])); }
    function escapeAttr(s) { return escapeHtml(s).replace(/'/g, "&#39;"); }

    loadMe().then(loadRegistry);
  </script>
</body>
</html>`;
}
