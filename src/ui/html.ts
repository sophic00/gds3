import { randomHex } from "../util/crypto.js";

export function buildUiHtmlResponse(isHttps = true): Response {
  const nonce = randomHex(16);
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");

  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": csp,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
  });
  if (isHttps) {
    headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }

  const html = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>gds3</title>
<style nonce="${nonce}">
:root, [data-theme="dark"] {
  --bg: #000000;
  --surface: #0a0a0a;
  --fg: #ffffff;
  --muted: #9a9a9a;
  --border: #262626;
  --border-strong: #404040;
  --inv-bg: #ffffff;
  --inv-fg: #000000;
}
[data-theme="light"] {
  --bg: #ffffff;
  --surface: #fafafa;
  --fg: #000000;
  --muted: #525252;
  --border: #e5e5e5;
  --border-strong: #a3a3a3;
  --inv-bg: #000000;
  --inv-fg: #ffffff;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 14px;
  line-height: 1.45;
  min-height: 100vh;
}
.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-variant-numeric: tabular-nums;
}
.hidden { display: none !important; }
button, input, select {
  font: inherit;
  color: inherit;
  background: transparent;
  border: 1px solid var(--border-strong);
  border-radius: 2px;
  padding: 6px 10px;
}
button {
  cursor: pointer;
  white-space: nowrap;
}
button:hover:not(:disabled) {
  border-color: var(--fg);
}
button:focus-visible, input:focus-visible, select:focus-visible {
  outline: 2px solid var(--fg);
  outline-offset: 2px;
}
button:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.btn-primary {
  background: var(--inv-bg);
  color: var(--inv-fg);
  border-color: var(--inv-bg);
  font-weight: 600;
}
.btn-primary:hover:not(:disabled) {
  opacity: 0.88;
}
.btn-sm {
  padding: 4px 8px;
  font-size: 12px;
}
input {
  background: var(--bg);
  min-width: 0;
}
.topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.brand {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.brand-name {
  font-size: 16px;
  font-weight: 700;
  letter-spacing: 0.04em;
}
.brand-sub {
  font-size: 12px;
  color: var(--muted);
}
.status-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 14px;
  font-size: 12px;
  color: var(--muted);
}
.status-item strong {
  color: var(--fg);
  font-weight: 600;
}
.topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.scrub-banner {
  padding: 10px 16px;
  border-bottom: 1px solid var(--fg);
  background: var(--inv-bg);
  color: var(--inv-fg);
  font-size: 13px;
  font-weight: 600;
}
.login-wrap {
  min-height: calc(100vh - 54px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
}
.login-card {
  width: 100%;
  max-width: 380px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  padding: 24px;
}
.login-card h1 {
  margin: 0 0 6px 0;
  font-size: 18px;
  font-weight: 600;
}
.login-card p {
  margin: 0 0 16px 0;
  color: var(--muted);
  font-size: 13px;
}
.auth-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  margin-bottom: 16px;
  border: 1px solid var(--border-strong);
}
.auth-tab {
  border: 0;
  padding: 8px;
  font-size: 13px;
}
.auth-tab.active {
  background: var(--inv-bg);
  color: var(--inv-fg);
  font-weight: 600;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 12px;
}
.field label {
  font-size: 12px;
  color: var(--muted);
}
.error-msg {
  border: 1px solid var(--fg);
  padding: 8px 10px;
  margin-bottom: 12px;
  font-size: 13px;
}
.workspace {
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  min-height: calc(100vh - 54px);
}
.sidebar {
  border-right: 1px solid var(--border);
  background: var(--surface);
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.bucket-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.bucket-btn {
  width: 100%;
  text-align: left;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  border: 1px solid transparent;
  padding: 7px 8px;
}
.bucket-btn:hover {
  border-color: var(--border-strong);
}
.bucket-btn.active {
  border-color: var(--fg);
  background: var(--inv-bg);
  color: var(--inv-fg);
}
.bucket-meta {
  font-size: 11px;
  opacity: 0.75;
}
.bucket-create {
  display: flex;
  gap: 6px;
}
.bucket-create input {
  flex: 1;
}
.main-pane {
  padding: 16px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.breadcrumbs {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 13px;
}
.crumb-btn {
  border: 0;
  padding: 2px 6px;
  text-decoration: underline;
  text-underline-offset: 3px;
}
.toolbar-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.upload-panel {
  border: 1px solid var(--border-strong);
  background: var(--surface);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.upload-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.progress-track {
  width: 100%;
  height: 8px;
  border: 1px solid var(--border-strong);
  background: var(--bg);
}
.progress-fill {
  height: 100%;
  width: 0%;
  background: var(--fg);
}
.table-wrap {
  border: 1px solid var(--border);
  overflow-x: auto;
}
table {
  width: 100%;
  border-collapse: collapse;
  text-align: left;
}
th, td {
  padding: 9px 12px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
th {
  font-size: 12px;
  color: var(--muted);
  font-weight: 500;
  background: var(--surface);
}
tr:last-child td {
  border-bottom: 0;
}
tbody tr:hover {
  background: var(--surface);
}
.row-btn {
  border: 0;
  padding: 0;
  text-align: left;
  font-weight: 500;
  word-break: break-all;
}
.row-btn:hover {
  text-decoration: underline;
}
.empty-state {
  padding: 28px 16px;
  text-align: center;
  color: var(--muted);
}
.drawer-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.65);
  display: flex;
  justify-content: flex-end;
  z-index: 50;
}
.drawer {
  width: 100%;
  max-width: 520px;
  height: 100%;
  overflow-y: auto;
  background: var(--bg);
  border-left: 1px solid var(--border-strong);
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
.drawer-title {
  margin: 0;
  font-size: 15px;
  word-break: break-all;
}
.preview-box {
  border: 1px solid var(--border);
  background: var(--surface);
  padding: 12px;
  display: flex;
  justify-content: center;
  align-items: center;
}
.preview-box img {
  max-width: 100%;
  max-height: 320px;
  display: block;
}
.preview-box audio {
  width: 100%;
}
.actions-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.kv-grid {
  display: grid;
  grid-template-columns: 120px minmax(0, 1fr);
  gap: 8px 12px;
  font-size: 13px;
}
.kv-key { color: var(--muted); }
.kv-val { word-break: break-all; }
.nowrap { white-space: nowrap; }
.presign-out {
  border: 1px solid var(--border-strong);
  background: var(--surface);
  padding: 8px;
  font-size: 12px;
  word-break: break-all;
}
.rename-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.rename-row input { flex: 1; min-width: 160px; }
@media (max-width: 768px) {
  .workspace {
    grid-template-columns: 1fr;
    min-height: auto;
  }
  .sidebar {
    border-right: 0;
    border-bottom: 1px solid var(--border);
    padding: 12px;
  }
  .bucket-list {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 6px;
  }
  .bucket-btn {
    width: auto;
    border: 1px solid var(--border-strong);
  }
  .col-type, .col-date {
    display: none;
  }
  .drawer {
    max-width: 100%;
    border-left: 0;
  }
  .kv-grid {
    grid-template-columns: 98px minmax(0, 1fr);
  }
}
</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="brand-name mono">gds3</span>
    <span class="brand-sub">S3 Gateway / Google Drive</span>
  </div>
  <div id="status-strip" class="status-strip mono hidden">
    <span class="status-item">Objects: <strong id="st-objects">0</strong></span>
    <span class="status-item">Size: <strong id="st-bytes">0 B</strong></span>
    <span class="status-item">GC queue: <strong id="st-gc">0</strong></span>
    <span class="status-item">Backup: <strong id="st-backup">never</strong></span>
  </div>
  <div class="topbar-actions">
    <button id="theme-toggle" type="button" class="btn-sm">Light mode</button>
    <button id="logout-btn" type="button" class="btn-sm hidden">Sign out</button>
  </div>
</header>

<div id="scrub-banner" class="scrub-banner hidden"></div>

<main id="login-view" class="login-wrap hidden">
  <section class="login-card">
    <h1>Sign in to gds3</h1>
    <p>Personal S3 object browser and uploader.</p>
    <div class="auth-tabs">
      <button id="tab-password" type="button" class="auth-tab active">Password</button>
      <button id="tab-s3" type="button" class="auth-tab">S3 Keys</button>
    </div>
    <div id="login-error" class="error-msg hidden"></div>
    <form id="login-form">
      <div id="password-fields">
        <div class="field">
          <label for="inp-password">Admin password</label>
          <input id="inp-password" type="password" autocomplete="current-password">
        </div>
      </div>
      <div id="s3-fields" class="hidden">
        <div class="field">
          <label for="inp-ak">Access Key ID</label>
          <input id="inp-ak" type="text" class="mono" autocomplete="username">
        </div>
        <div class="field">
          <label for="inp-sk">Secret Access Key</label>
          <input id="inp-sk" type="password" class="mono" autocomplete="current-password">
        </div>
      </div>
      <button id="login-submit" type="submit" class="btn-primary">Sign in</button>
    </form>
  </section>
</main>

<main id="app-view" class="workspace hidden">
  <aside class="sidebar">
    <div class="sidebar-head">
      <span>Buckets</span>
      <button id="delete-bucket-btn" type="button" class="btn-sm">Delete empty</button>
    </div>
    <ul id="bucket-list" class="bucket-list"></ul>
    <form id="create-bucket-form" class="bucket-create">
      <input id="new-bucket-name" type="text" placeholder="new-bucket" class="mono" aria-label="New bucket name">
      <button type="submit" class="btn-sm btn-primary">Create</button>
    </form>
  </aside>

  <section class="main-pane">
    <div class="toolbar">
      <div id="breadcrumbs" class="breadcrumbs mono"></div>
      <div class="toolbar-controls">
        <input id="prefix-filter" type="text" placeholder="Filter prefix..." class="mono" aria-label="Filter prefix">
        <button id="prefix-go" type="button" class="btn-sm">Go</button>
        <input id="file-input" type="file" class="hidden">
        <button id="upload-btn" type="button" class="btn-sm btn-primary">Upload file</button>
      </div>
    </div>

    <div id="upload-panel" class="upload-panel hidden">
      <div class="upload-row">
        <span id="upload-label" class="mono">Preparing...</span>
        <button id="upload-cancel" type="button" class="btn-sm">Cancel</button>
      </div>
      <div class="progress-track"><div id="upload-fill" class="progress-fill"></div></div>
      <div id="upload-detail" class="mono bucket-meta"></div>
    </div>

    <div id="app-error" class="error-msg hidden"></div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Key</th>
            <th class="col-type">Type</th>
            <th>Size</th>
            <th class="col-date">Modified</th>
          </tr>
        </thead>
        <tbody id="objects-tbody"></tbody>
      </table>
      <div id="empty-state" class="empty-state hidden">No objects at this prefix.</div>
    </div>

    <div>
      <button id="load-more-btn" type="button" class="btn-sm hidden">Load more</button>
    </div>
  </section>
</main>

<div id="drawer-backdrop" class="drawer-backdrop hidden" role="dialog" aria-modal="true">
  <aside class="drawer">
    <div class="drawer-head">
      <h2 id="drawer-title" class="drawer-title mono"></h2>
      <button id="drawer-close" type="button" class="btn-sm">Close</button>
    </div>

    <div id="drawer-preview" class="preview-box hidden"></div>

    <div class="actions-grid">
      <button id="act-download" type="button" class="btn-sm btn-primary">Download</button>
      <button id="act-presign-1h" type="button" class="btn-sm">Presign 1h</button>
      <button id="act-presign-24h" type="button" class="btn-sm">Presign 24h</button>
      <button id="act-presign-7d" type="button" class="btn-sm">Presign 7d</button>
      <button id="act-delete" type="button" class="btn-sm">Delete</button>
    </div>

    <div id="presign-box" class="presign-out mono hidden"></div>

    <div class="rename-row">
      <input id="rename-input" type="text" class="mono" placeholder="target/key">
      <button id="act-copy" type="button" class="btn-sm">Copy</button>
      <button id="act-rename" type="button" class="btn-sm">Rename</button>
    </div>

    <div id="drawer-kv" class="kv-grid mono"></div>

    <div>
      <div class="sidebar-head"><span>Chunks</span></div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>#</th>
              <th>Offset</th>
              <th>Length</th>
              <th>SHA-256</th>
            </tr>
          </thead>
          <tbody id="drawer-parts"></tbody>
        </table>
      </div>
    </div>
  </aside>
</div>

<script nonce="${nonce}">
(function () {
  const MULTIPART_THRESHOLD = 64 * 1024 * 1024;
  const CHUNK_SIZE = 64 * 1024 * 1024;

  const state = {
    theme: localStorage.getItem("gds3_theme") === "light" ? "light" : "dark",
    authMode: "password",
    buckets: [],
    currentBucket: null,
    prefix: "",
    nextToken: null,
    selectedKey: null,
    uploadAbort: null,
  };

  const $ = (id) => document.getElementById(id);

  function applyTheme(t) {
    state.theme = t;
    document.documentElement.setAttribute("data-theme", t);
    localStorage.setItem("gds3_theme", t);
    $("theme-toggle").textContent = t === "dark" ? "Light mode" : "Dark mode";
  }

  function fmtBytes(n) {
    if (!n) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return (i === 0 ? String(v) : v.toFixed(1)) + " " + units[i];
  }

  function fmtDate(ms) {
    if (!ms) return "never";
    return new Date(ms).toISOString().replace("T", " ").slice(0, 19) + "Z";
  }

  async function api(path, opts = {}) {
    const headers = new Headers(opts.headers || {});
    if (opts.method && opts.method !== "GET" && opts.method !== "HEAD") {
      headers.set("X-GDS3-CSRF", "1");
    }
    if (opts.json !== undefined) {
      headers.set("Content-Type", "application/json");
      opts.body = JSON.stringify(opts.json);
      delete opts.json;
    }
    const resp = await fetch("/_ui/api" + path, { ...opts, headers });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || "Request failed (" + resp.status + ")");
    }
    return data;
  }

  function showAppError(msg) {
    const el = $("app-error");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
    } else {
      el.textContent = msg;
      el.classList.remove("hidden");
    }
  }

  function setAuthMode(mode) {
    state.authMode = mode;
    $("tab-password").classList.toggle("active", mode === "password");
    $("tab-s3").classList.toggle("active", mode === "s3");
    $("password-fields").classList.toggle("hidden", mode !== "password");
    $("s3-fields").classList.toggle("hidden", mode !== "s3");
  }

  async function init() {
    applyTheme(state.theme);
    const sess = await api("/session");
    if (!sess.passwordEnabled) {
      setAuthMode("s3");
    }
    if (sess.authenticated) {
      await showApp();
    } else {
      showLogin();
    }
  }

  function showLogin() {
    $("login-view").classList.remove("hidden");
    $("app-view").classList.add("hidden");
    $("status-strip").classList.add("hidden");
    $("logout-btn").classList.add("hidden");
    $("scrub-banner").classList.add("hidden");
  }

  async function showApp() {
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    $("status-strip").classList.remove("hidden");
    $("logout-btn").classList.remove("hidden");
    await refreshStatus();
    if (state.currentBucket) {
      await loadObjects(false);
    }
  }

  async function refreshStatus() {
    const data = await api("/status");
    $("st-objects").textContent = String(data.stats.totalObjects);
    $("st-bytes").textContent = fmtBytes(data.stats.totalBytes);
    $("st-gc").textContent = String(data.stats.pendingGcBlobs);
    $("st-backup").textContent = data.lastBackupAt ? fmtDate(data.lastBackupAt) : "never";

    const banner = $("scrub-banner");
    if (data.lastScrub && Array.isArray(data.lastScrub.issues) && data.lastScrub.issues.length > 0) {
      banner.textContent =
        "Integrity scrub detected " +
        data.lastScrub.issues.length +
        " issue(s) out of " +
        data.lastScrub.checked +
        " sampled blob(s).";
      banner.classList.remove("hidden");
    } else {
      banner.classList.add("hidden");
    }

    state.buckets = data.buckets;
    if (!state.currentBucket && state.buckets.length > 0) {
      state.currentBucket = state.buckets[0].name;
    } else if (
      state.currentBucket &&
      !state.buckets.some((b) => b.name === state.currentBucket)
    ) {
      state.currentBucket = state.buckets[0] ? state.buckets[0].name : null;
      state.prefix = "";
    }
    renderBuckets();
  }

  function renderBuckets() {
    const list = $("bucket-list");
    list.innerHTML = "";
    for (const b of state.buckets) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bucket-btn mono" + (b.name === state.currentBucket ? " active" : "");
      const nameSpan = document.createElement("span");
      nameSpan.textContent = b.name;
      const metaSpan = document.createElement("span");
      metaSpan.className = "bucket-meta";
      metaSpan.textContent = b.object_count + " / " + fmtBytes(b.total_bytes);
      btn.append(nameSpan, metaSpan);
      btn.addEventListener("click", async () => {
        state.currentBucket = b.name;
        state.prefix = "";
        $("prefix-filter").value = "";
        renderBuckets();
        await loadObjects(false);
      });
      li.appendChild(btn);
      list.appendChild(li);
    }
    $("delete-bucket-btn").disabled = !state.currentBucket;
    $("upload-btn").disabled = !state.currentBucket;
  }

  function renderBreadcrumbs() {
    const bc = $("breadcrumbs");
    bc.innerHTML = "";
    if (!state.currentBucket) {
      bc.textContent = "Select or create a bucket";
      return;
    }
    const rootBtn = document.createElement("button");
    rootBtn.type = "button";
    rootBtn.className = "crumb-btn";
    rootBtn.textContent = state.currentBucket + "/";
    rootBtn.addEventListener("click", async () => {
      state.prefix = "";
      $("prefix-filter").value = "";
      await loadObjects(false);
    });
    bc.appendChild(rootBtn);

    if (state.prefix) {
      const parts = state.prefix.split("/").filter(Boolean);
      let acc = "";
      for (const part of parts) {
        acc += part + "/";
        const targetPrefix = acc;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "crumb-btn";
        btn.textContent = part + "/";
        btn.addEventListener("click", async () => {
          state.prefix = targetPrefix;
          $("prefix-filter").value = targetPrefix;
          await loadObjects(false);
        });
        bc.appendChild(btn);
      }
    }
  }

  async function loadObjects(append) {
    showAppError("");
    renderBreadcrumbs();
    const tbody = $("objects-tbody");
    if (!append) {
      tbody.innerHTML = "";
      state.nextToken = null;
    }
    if (!state.currentBucket) {
      $("empty-state").classList.remove("hidden");
      $("load-more-btn").classList.add("hidden");
      return;
    }

    const q = new URLSearchParams({
      prefix: state.prefix,
      delimiter: "/",
      maxKeys: "100",
    });
    if (append && state.nextToken) {
      q.set("token", state.nextToken);
    }

    const data = await api(
      "/buckets/" + encodeURIComponent(state.currentBucket) + "/objects?" + q.toString(),
    );

    for (const cp of data.commonPrefixes) {
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "row-btn mono";
      const display = cp.startsWith(state.prefix) ? cp.slice(state.prefix.length) : cp;
      btn.textContent = "[DIR] " + display;
      btn.addEventListener("click", async () => {
        state.prefix = cp;
        $("prefix-filter").value = cp;
        await loadObjects(false);
      });
      tdName.appendChild(btn);

      const tdType = document.createElement("td");
      tdType.className = "col-type mono";
      tdType.textContent = "prefix";

      const tdSize = document.createElement("td");
      tdSize.className = "mono";
      tdSize.textContent = "-";

      const tdDate = document.createElement("td");
      tdDate.className = "col-date mono";
      tdDate.textContent = "-";

      tr.append(tdName, tdType, tdSize, tdDate);
      tbody.appendChild(tr);
    }

    for (const obj of data.objects) {
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "row-btn mono";
      btn.textContent = obj.key.startsWith(state.prefix)
        ? obj.key.slice(state.prefix.length)
        : obj.key;
      btn.addEventListener("click", () => openDrawer(obj.key));
      tdName.appendChild(btn);

      const tdType = document.createElement("td");
      tdType.className = "col-type mono";
      tdType.textContent = obj.contentType;

      const tdSize = document.createElement("td");
      tdSize.className = "mono";
      tdSize.textContent = fmtBytes(obj.size);

      const tdDate = document.createElement("td");
      tdDate.className = "col-date mono";
      tdDate.textContent = fmtDate(obj.createdAt);

      tr.append(tdName, tdType, tdSize, tdDate);
      tbody.appendChild(tr);
    }

    const empty = tbody.children.length === 0;
    $("empty-state").classList.toggle("hidden", !empty);
    state.nextToken = data.nextToken;
    $("load-more-btn").classList.toggle("hidden", !data.isTruncated);
  }

  async function openDrawer(key) {
    if (!state.currentBucket) return;
    state.selectedKey = key;
    const data = await api(
      "/buckets/" +
        encodeURIComponent(state.currentBucket) +
        "/object?key=" +
        encodeURIComponent(key),
    );
    $("drawer-title").textContent = data.bucket + "/" + data.key;
    $("rename-input").value = data.key;
    $("presign-box").classList.add("hidden");
    $("presign-box").textContent = "";

    const preview = $("drawer-preview");
    preview.innerHTML = "";
    preview.classList.add("hidden");
    const contentUrl =
      "/_ui/api/buckets/" +
      encodeURIComponent(data.bucket) +
      "/content?key=" +
      encodeURIComponent(data.key);

    if (
      data.contentType.startsWith("image/") ||
      /\.(png|jpe?g|gif|webp|avif)$/i.test(data.key)
    ) {
      const img = document.createElement("img");
      img.src = contentUrl;
      img.alt = data.key;
      preview.appendChild(img);
      preview.classList.remove("hidden");
    } else if (
      data.contentType.startsWith("audio/") ||
      /\.(mp3|m4a|m4b|wav|ogg|flac)$/i.test(data.key)
    ) {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.preload = "metadata";
      audio.src = contentUrl;
      preview.appendChild(audio);
      preview.classList.remove("hidden");
    }

    const kv = $("drawer-kv");
    kv.innerHTML = "";
    const pairs = [
      ["Size", data.size + " bytes (" + fmtBytes(data.size) + ")"],
      ["ETag", data.etag],
      ["Content-Type", data.contentType],
      ["Modified", fmtDate(data.createdAt)],
      ["Multipart", data.isMultipart ? "yes (" + data.partCount + " parts)" : "no"],
      ["Version ID", data.versionId],
    ];
    for (const [k, v] of pairs) {
      const dk = document.createElement("div");
      dk.className = "kv-key";
      dk.textContent = k;
      const dv = document.createElement("div");
      dv.className = "kv-val";
      dv.textContent = v;
      kv.append(dk, dv);
    }

    const partsBody = $("drawer-parts");
    partsBody.innerHTML = "";
    for (const p of data.parts) {
      const tr = document.createElement("tr");
      const tdN = document.createElement("td");
      tdN.className = "mono";
      tdN.textContent = String(p.partNumber);
      const tdOff = document.createElement("td");
      tdOff.className = "mono";
      tdOff.textContent = String(p.byteOffset);
      const tdLen = document.createElement("td");
      tdLen.className = "mono nowrap";
      tdLen.textContent = fmtBytes(p.byteLength);
      const tdSha = document.createElement("td");
      tdSha.className = "mono";
      tdSha.textContent = p.sha256.slice(0, 16) + "...";
      tdSha.title = p.sha256;
      tr.append(tdN, tdOff, tdLen, tdSha);
      partsBody.appendChild(tr);
    }

    $("drawer-backdrop").classList.remove("hidden");
  }

  function xhrPut(url, body, contentType, onProgress, registerCancel) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url, true);
      if (contentType) {
        xhr.setRequestHeader("Content-Type", contentType);
      }
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress(ev.loaded);
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(xhr.getResponseHeader("ETag") || "");
        } else {
          reject(new Error("Upload failed (" + xhr.status + ")"));
        }
      };
      xhr.onerror = () => reject(new Error("Network error during upload"));
      xhr.onabort = () => reject(new Error("Upload cancelled"));
      registerCancel(() => xhr.abort());
      xhr.send(body);
    });
  }

  async function uploadFile(file) {
    if (!state.currentBucket) return;
    const bucket = state.currentBucket;
    const key = state.prefix + file.name;
    const panel = $("upload-panel");
    const fill = $("upload-fill");
    const detail = $("upload-detail");
    const label = $("upload-label");

    panel.classList.remove("hidden");
    fill.style.width = "0%";
    label.textContent = key;
    detail.textContent = "0 / " + fmtBytes(file.size);

    let cancelled = false;
    let activeAbort = () => {};
    let activeUploadId = null;

    state.uploadAbort = async () => {
      cancelled = true;
      activeAbort();
      if (activeUploadId) {
        await api("/buckets/" + encodeURIComponent(bucket) + "/multipart/abort", {
          method: "POST",
          json: { key, uploadId: activeUploadId },
        }).catch(() => {});
      }
    };

    try {
      if (file.size < MULTIPART_THRESHOLD) {
        const { url } = await api("/buckets/" + encodeURIComponent(bucket) + "/presign", {
          method: "POST",
          json: { key, method: "PUT", expiresSeconds: 3600 },
        });
        await xhrPut(
          url,
          file,
          file.type || "application/octet-stream",
          (loaded) => {
            const pct = file.size > 0 ? Math.min(100, Math.round((loaded / file.size) * 100)) : 100;
            fill.style.width = pct + "%";
            detail.textContent = fmtBytes(loaded) + " / " + fmtBytes(file.size);
          },
          (fn) => {
            activeAbort = fn;
          },
        );
      } else {
        const totalParts = Math.ceil(file.size / CHUNK_SIZE);
        const created = await api(
          "/buckets/" + encodeURIComponent(bucket) + "/multipart/create",
          {
            method: "POST",
            json: { key, contentType: file.type || "application/octet-stream" },
          },
        );
        activeUploadId = created.uploadId;

        const completedParts = [];
        let uploadedBytes = 0;

        for (let partNum = 1; partNum <= totalParts; partNum++) {
          if (cancelled) throw new Error("Upload cancelled");
          const start = (partNum - 1) * CHUNK_SIZE;
          const end = Math.min(start + CHUNK_SIZE, file.size);
          const slice = file.slice(start, end);

          const { url } = await api(
            "/buckets/" + encodeURIComponent(bucket) + "/multipart/presign-part",
            {
              method: "POST",
              json: { key, uploadId: activeUploadId, partNumber: partNum },
            },
          );

          const etag = await xhrPut(
            url,
            slice,
            null,
            (partLoaded) => {
              const totalLoaded = uploadedBytes + partLoaded;
              const pct = Math.min(100, Math.round((totalLoaded / file.size) * 100));
              fill.style.width = pct + "%";
              detail.textContent =
                "Part " +
                partNum +
                "/" +
                totalParts +
                " — " +
                fmtBytes(totalLoaded) +
                " / " +
                fmtBytes(file.size);
            },
            (fn) => {
              activeAbort = fn;
            },
          );
          uploadedBytes += slice.size;
          completedParts.push({ partNumber: partNum, etag });
        }

        await api("/buckets/" + encodeURIComponent(bucket) + "/multipart/complete", {
          method: "POST",
          json: { key, uploadId: activeUploadId, parts: completedParts },
        });
      }

      fill.style.width = "100%";
      await refreshStatus();
      await loadObjects(false);
    } catch (err) {
      showAppError(err instanceof Error ? err.message : String(err));
    } finally {
      state.uploadAbort = null;
      panel.classList.add("hidden");
    }
  }

  $("theme-toggle").addEventListener("click", () => {
    applyTheme(state.theme === "dark" ? "light" : "dark");
  });

  $("tab-password").addEventListener("click", () => setAuthMode("password"));
  $("tab-s3").addEventListener("click", () => setAuthMode("s3"));

  $("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("login-error").classList.add("hidden");
    try {
      const payload =
        state.authMode === "password"
          ? { password: $("inp-password").value }
          : { accessKeyId: $("inp-ak").value, secretAccessKey: $("inp-sk").value };
      await api("/login", { method: "POST", json: payload });
      $("inp-password").value = "";
      $("inp-sk").value = "";
      await showApp();
    } catch (err) {
      $("login-error").textContent = err instanceof Error ? err.message : String(err);
      $("login-error").classList.remove("hidden");
    }
  });

  $("logout-btn").addEventListener("click", async () => {
    await api("/logout", { method: "POST" });
    state.currentBucket = null;
    state.prefix = "";
    showLogin();
  });

  $("create-bucket-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = $("new-bucket-name").value.trim();
    if (!name) return;
    showAppError("");
    try {
      await api("/buckets", { method: "POST", json: { name } });
      $("new-bucket-name").value = "";
      state.currentBucket = name;
      state.prefix = "";
      await refreshStatus();
      await loadObjects(false);
    } catch (err) {
      showAppError(err instanceof Error ? err.message : String(err));
    }
  });

  $("delete-bucket-btn").addEventListener("click", async () => {
    if (!state.currentBucket) return;
    showAppError("");
    try {
      await api("/buckets/" + encodeURIComponent(state.currentBucket), {
        method: "DELETE",
      });
      state.currentBucket = null;
      state.prefix = "";
      await refreshStatus();
      await loadObjects(false);
    } catch (err) {
      showAppError(err instanceof Error ? err.message : String(err));
    }
  });

  $("prefix-go").addEventListener("click", async () => {
    state.prefix = $("prefix-filter").value;
    await loadObjects(false);
  });

  $("prefix-filter").addEventListener("keydown", async (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      state.prefix = $("prefix-filter").value;
      await loadObjects(false);
    }
  });

  $("load-more-btn").addEventListener("click", async () => {
    await loadObjects(true);
  });

  $("upload-btn").addEventListener("click", () => {
    $("file-input").value = "";
    $("file-input").click();
  });

  $("file-input").addEventListener("change", () => {
    const f = $("file-input").files && $("file-input").files[0];
    if (f) {
      uploadFile(f);
    }
  });

  $("upload-cancel").addEventListener("click", () => {
    if (state.uploadAbort) state.uploadAbort();
  });

  function closeDrawer() {
    $("drawer-backdrop").classList.add("hidden");
    $("drawer-preview").innerHTML = "";
  }

  $("drawer-close").addEventListener("click", closeDrawer);

  $("drawer-backdrop").addEventListener("click", (e) => {
    if (e.target === $("drawer-backdrop")) {
      closeDrawer();
    }
  });

  $("act-download").addEventListener("click", () => {
    if (!state.currentBucket || !state.selectedKey) return;
    window.location.href =
      "/_ui/api/buckets/" +
      encodeURIComponent(state.currentBucket) +
      "/content?key=" +
      encodeURIComponent(state.selectedKey) +
      "&download=1";
  });

  async function handlePresign(ttl) {
    if (!state.currentBucket || !state.selectedKey) return;
    const data = await api(
      "/buckets/" + encodeURIComponent(state.currentBucket) + "/presign",
      {
        method: "POST",
        json: { key: state.selectedKey, method: "GET", expiresSeconds: ttl },
      },
    );
    $("presign-box").textContent = data.url;
    $("presign-box").classList.remove("hidden");
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(data.url).catch(() => {});
    }
  }

  $("act-presign-1h").addEventListener("click", () => handlePresign(3600));
  $("act-presign-24h").addEventListener("click", () => handlePresign(86400));
  $("act-presign-7d").addEventListener("click", () => handlePresign(604800));

  async function handleCopyOrRename(deleteSource) {
    if (!state.currentBucket || !state.selectedKey) return;
    const destKey = $("rename-input").value.trim();
    if (!destKey) return;
    await api("/buckets/" + encodeURIComponent(state.currentBucket) + "/copy", {
      method: "POST",
      json: {
        sourceKey: state.selectedKey,
        destBucket: state.currentBucket,
        destKey,
        deleteSource,
      },
    });
    $("drawer-backdrop").classList.add("hidden");
    await refreshStatus();
    await loadObjects(false);
  }

  $("act-copy").addEventListener("click", () => handleCopyOrRename(false));
  $("act-rename").addEventListener("click", () => handleCopyOrRename(true));

  $("act-delete").addEventListener("click", async () => {
    if (!state.currentBucket || !state.selectedKey) return;
    await api(
      "/buckets/" +
        encodeURIComponent(state.currentBucket) +
        "/object?key=" +
        encodeURIComponent(state.selectedKey),
      { method: "DELETE" },
    );
    closeDrawer();
    await refreshStatus();
    await loadObjects(false);
  });

  init().catch((err) => showAppError(err instanceof Error ? err.message : String(err)));
})();
</script>
</body>
</html>`;

  return new Response(html, { status: 200, headers });
}
