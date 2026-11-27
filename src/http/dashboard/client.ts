export const DASHBOARD_JS = `const THEME_KEY = "gemspace-ui-theme";
const VALID_TABS = new Set(["status", "live", "history"]);

const state = {
  activeTab: "status",
  liveEvents: [],
  pausedBuffer: [],
  paused: false,
  liveCat: "",
  liveFailOnly: false,
  liveSearch: "",
  expandedLiveIds: new Set(),
  expandedHistIds: new Set(),
  histItems: [],
  histHasMore: false,
  histLastId: null,
  overviewData: null,
  uptimeBaseSec: null,
  uptimeSyncedAt: 0,
  theme: "auto",
};

const $ = (id) => document.getElementById(id);

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtDuration(sec) {
  if (!Number.isFinite(sec)) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (d > 0) return d + "d " + h + "h";
  if (h > 0) return h + "h " + m + "m";
  if (m > 0) return m + "m " + s + "s";
  return s + "s";
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return "—";
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MiB";
  if (bytes >= 1024) return Math.round(bytes / 1024) + " KiB";
  return bytes + " B";
}

function fmtClock(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toTimeString().slice(0, 8);
}

function fmtRelative(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  const ms = d.getTime();
  if (Number.isNaN(ms)) return String(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return diffSec + "s 前";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + "m 前";
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return diffHr + "h 前";
  return Math.floor(diffHr / 24) + "d 前";
}

function fmtFullTime(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

function baseName(fullPath) {
  if (!fullPath) return "—";
  const parts = String(fullPath).split(/[\\\\/]/).filter(Boolean);
  return parts[parts.length - 1] || fullPath;
}

function pill(text, kind = "muted") {
  return '<span class="pill pill-' + kind + '">' + esc(text) + "</span>";
}

let toastTimer = null;
function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2200);
}

async function copyText(text, label = "已复制") {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label + (text.length <= 42 ? ": " + text : ""));
  } catch {
    showToast("复制失败，请手动选择");
  }
}

function applyTheme(mode) {
  const normalized = mode === "dark" || mode === "light" ? mode : "auto";
  state.theme = normalized;
  if (normalized === "auto") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", normalized);
  }
  const label = $("theme-label");
  if (label) {
    label.textContent =
      normalized === "dark" ? "主题: 深色" : normalized === "light" ? "主题: 浅色" : "主题: 自动";
  }
  try {
    localStorage.setItem(THEME_KEY, normalized);
  } catch {}
}

function initTheme() {
  let saved = "auto";
  try {
    saved = localStorage.getItem(THEME_KEY) || "auto";
  } catch {}
  applyTheme(saved);
}

function setConnectionOnline(online, message) {
  const banner = $("conn-banner");
  const dot = $("brand-dot");
  if (dot) dot.classList.toggle("offline", !online);
  if (!banner) return;
  if (online) {
    banner.hidden = true;
  } else {
    const textEl = $("conn-banner-text");
    if (textEl && message) textEl.textContent = message;
    banner.hidden = false;
  }
}

function updateUptimePill() {
  if (state.uptimeBaseSec === null) return;
  const elapsed = Math.max(0, Math.floor((Date.now() - state.uptimeSyncedAt) / 1000));
  const srvEl = $("srv-pill");
  if (srvEl) {
    srvEl.textContent = "在线 · " + fmtDuration(state.uptimeBaseSec + elapsed);
    srvEl.className = "pill pill-ok";
  }
}

function switchTab(tab, updateHash = true) {
  const targetTab = VALID_TABS.has(tab) ? tab : "status";
  state.activeTab = targetTab;
  document.querySelectorAll(".tab").forEach((b) => {
    const on = b.dataset.tab === targetTab;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll(".panel").forEach((p) => {
    p.classList.toggle("active", p.id === "panel-" + targetTab);
  });
  if (updateHash && window.location.hash !== "#" + targetTab) {
    history.replaceState(null, "", "#" + targetTab);
  }
  if (targetTab === "history" && state.histItems.length === 0) {
    fetchHistory(false).catch(() => {});
  }
}

function filterHistoryByWorkspace(wsId) {
  $("hist-ws").value = wsId;
  switchTab("history");
  fetchHistory(false).catch(() => {});
}

function filterHistoryByTool(toolName) {
  $("hist-cat").value = "tool";
  $("hist-tool").value = toolName;
  switchTab("history");
  fetchHistory(false).catch(() => {});
}

function renderEventRow(ev, expandedSet, scope) {
  const isOk = ev.success === true;
  const isFail = ev.success === false || ev.level === "error";
  const isWarn = !isFail && ev.level === "warn";
  const rowStateClass = isFail ? "is-fail" : isWarn ? "is-warn" : isOk ? "is-ok" : "";
  const expanded = expandedSet.has(ev.id);

  const badge = isFail
    ? pill("失败", "err")
    : isWarn
      ? pill("告警", "warn")
      : isOk
        ? pill("成功", "ok")
        : pill(ev.category || "info", "muted");

  const title = ev.tool || ev.event || "event";
  const titleHtml = ev.tool
    ? '<span class="ev-tool clickable" title="点击按此工具筛选历史" data-filter-tool="' + esc(ev.tool) + '">' + esc(title) + "</span>"
    : '<span class="ev-tool">' + esc(title) + "</span>";
  const dur = ev.durationMs !== undefined ? esc(ev.durationMs) + "ms" : "";
  const wsTag = ev.workspaceId
    ? '<span class="ev-ws-tag" title="点击按此工作区筛选历史" data-filter-ws="' + esc(ev.workspaceId) + '">' + esc(ev.workspaceId) + "</span>"
    : "";

  const payload = {
    id: ev.id,
    at: ev.at,
    level: ev.level,
    category: ev.category,
    event: ev.event,
    ...(ev.tool ? { tool: ev.tool } : {}),
    ...(ev.workspaceId ? { workspaceId: ev.workspaceId } : {}),
    ...(ev.durationMs !== undefined ? { durationMs: ev.durationMs } : {}),
    ...(ev.details ? { details: ev.details } : {}),
  };

  return (
    '<div class="ev-row ' + rowStateClass + (expanded ? " expanded" : "") + '" data-ev-id="' + esc(ev.id) + '" data-ev-scope="' + esc(scope) + '">' +
      '<div class="ev-line">' +
        '<span class="ev-time" title="' + esc(fmtFullTime(ev.at)) + '">' + esc(fmtClock(ev.at)) + "</span>" +
        badge +
        titleHtml +
        '<span class="ev-summary" title="' + esc(ev.summary) + '">' + esc(ev.summary) + "</span>" +
        wsTag +
        '<span class="ev-dur">' + dur + "</span>" +
        '<span class="ev-caret" aria-hidden="true">' + (expanded ? "▾" : "▸") + "</span>" +
      "</div>" +
      '<div class="ev-detail-pane">' +
        '<div class="ev-detail-head">' +
          '<span class="muted mono">' + esc(fmtFullTime(ev.at)) + " · " + esc(ev.category) + " · #" + esc(ev.id) + "</span>" +
          '<div class="ev-detail-actions">' +
            (ev.tool ? '<button class="btn btn-xs" type="button" data-filter-tool="' + esc(ev.tool) + '">审计此工具</button>' : "") +
            (ev.workspaceId ? '<button class="btn btn-xs" type="button" data-filter-ws="' + esc(ev.workspaceId) + '">审计工作区</button>' : "") +
            '<button class="btn btn-xs" type="button" data-copy-json="' + esc(JSON.stringify(payload)) + '">复制 JSON</button>' +
          "</div>" +
        "</div>" +
        "<pre>" + esc(JSON.stringify(payload, null, 2)) + "</pre>" +
      "</div>" +
    "</div>"
  );
}

function renderLiveMetrics() {
  const box = $("live-metrics");
  if (!box) return;
  const total = state.liveEvents.length;
  const fails = state.liveEvents.filter((ev) => ev.success === false || ev.level === "error").length;
  const toolEvs = state.liveEvents.filter((ev) => ev.category === "tool");
  const toolOk = toolEvs.filter((ev) => ev.success === true).length;
  const toolRate = toolEvs.length > 0 ? Math.round((toolOk / toolEvs.length) * 100) + "%" : "—";
  const durs = toolEvs.map((ev) => ev.durationMs).filter((d) => typeof d === "number" && Number.isFinite(d));
  const avgMs = durs.length > 0 ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) + "ms" : "—";

  box.innerHTML = [
    { k: "缓冲事件", v: String(total), cls: "" },
    { k: "工具调用", v: String(toolEvs.length), cls: "" },
    { k: "工具成功率", v: toolRate, cls: toolEvs.length > 0 && toolOk === toolEvs.length ? "ok" : "" },
    { k: "平均耗时 / 失败", v: avgMs + " · " + fails + " err", cls: fails > 0 ? "err" : "" },
  ].map((m) =>
    '<div class="metric-box"><span class="metric-k">' + esc(m.k) + '</span><span class="metric-v ' + m.cls + '">' + esc(m.v) + "</span></div>"
  ).join("");
}

function renderOverviewRecent() {
  const box = $("overview-recent-list");
  if (!box) return;
  const recent = state.liveEvents.slice(0, 8);
  const failCount = state.liveEvents.filter((ev) => ev.success === false || ev.level === "error").length;
  $("overview-live-count").textContent = state.liveEvents.length + " 条缓存";
  const errBtn = $("overview-err-jump");
  if (errBtn) {
    errBtn.hidden = failCount === 0;
    errBtn.textContent = failCount + " 失败";
  }
  box.innerHTML = recent.length === 0
    ? '<div class="empty-inline">暂无实时事件，发起 MCP 调用后将在此即时显示</div>'
    : recent.map((ev) => renderEventRow(ev, state.expandedLiveIds, "live")).join("");
}

async function fetchOverview() {
  const res = await fetch("/ui/api/overview", { cache: "no-store" });
  if (!res.ok) throw new Error("Overview HTTP " + res.status);
  const data = await res.json();
  state.overviewData = data;
  state.uptimeBaseSec = data.server.uptimeSeconds;
  state.uptimeSyncedAt = Date.now();
  setConnectionOnline(true);

  $("version-pill").textContent = "v" + data.server.version;
  const profileEl = $("profile-pill");
  if (profileEl) {
    const prof = data.server.toolProfile || "full";
    profileEl.textContent = "profile: " + prof;
    profileEl.className = "pill " + (prof === "compact" ? "pill-accent" : "pill-muted");
  }
  updateUptimePill();

  const runningProcs = data.processSessions.filter((p) => p.running).length;
  const runningAgents = data.agentd.agents.filter((a) => a.status === "running" || a.status === "starting").length;
  const checkoutCount = Math.max(0, data.stats.activeWorkspaces - data.stats.activeWorktrees);

  const adState = data.agentd.daemon.state;
  const adLabel =
    adState === "ready" ? "就绪 (Ready)" :
    adState === "idle" ? "按需待命" :
    adState === "disabled" ? "已禁用" : "不可用";
  const adSub =
    adState === "ready"
      ? "PID " + data.agentd.daemon.pid + " · v" + data.agentd.daemon.protocolVersion
      : data.agentd.providers.filter((p) => p.enabled).length + " 个可用 Provider";

  $("kpi-grid").innerHTML = [
    {
      label: "活跃工作区",
      val: String(data.stats.activeWorkspaces),
      pill: data.stats.activeWorktrees > 0 ? pill(data.stats.activeWorktrees + " worktree", "warn") : pill("checkout", "ok"),
      sub: "checkout: " + checkoutCount + " · worktree: " + data.stats.activeWorktrees,
    },
    {
      label: "运行中任务",
      val: String(runningProcs + runningAgents),
      pill: (runningProcs + runningAgents) > 0 ? pill("执行中", "accent") : pill("空闲", "muted"),
      sub: "Exec 进程: " + runningProcs + " · Subagent: " + runningAgents,
    },
    {
      label: "Agentd 守护进程",
      val: adLabel,
      pill: adState === "ready" ? pill("online", "ok") : pill(adState, "muted"),
      sub: adSub,
    },
    {
      label: "OAuth 凭证与历史",
      val: data.oauth.registered + " 客户端",
      pill: pill("A:" + data.oauth.activeAccessTokens + " / R:" + data.oauth.activeRefreshTokens, "muted"),
      sub: "累计活动审计: " + data.stats.activityEvents + " 条",
    },
  ].map((item) =>
    '<div class="kpi">' +
      '<div class="kpi-top"><span class="kpi-label">' + esc(item.label) + "</span>" + item.pill + "</div>" +
      '<div class="kpi-val">' + esc(item.val) + "</div>" +
      '<div class="kpi-sub">' + esc(item.sub) + "</div>" +
    "</div>"
  ).join("");

  // Active Workspaces
  $("ws-count-label").textContent = data.workspaces.length + " 个";
  $("workspaces-wrap").innerHTML = data.workspaces.length === 0
    ? '<div class="empty-inline">当前无活跃工作区（调用 open_workspace 后在此显示）</div>'
    : '<div class="ws-list">' + data.workspaces.map((w) =>
        '<div class="ws-item">' +
          '<div class="ws-main">' +
            '<div class="ws-title-row">' +
              '<span class="ws-name">' + esc(baseName(w.root)) + "</span>" +
              pill(w.mode, w.mode === "worktree" ? "warn" : "ok") +
              '<span class="mono muted">' + esc(w.id) + "</span>" +
              '<span class="muted">· ' + esc(fmtRelative(w.lastUsedAt)) + "</span>" +
            "</div>" +
            '<div class="ws-path" title="' + esc(w.root) + '">' + esc(w.root) + "</div>" +
          "</div>" +
          '<div class="ws-actions">' +
            '<button class="btn btn-xs" type="button" data-copy-text="' + esc(w.id) + '" data-copy-label="工作区 ID">复制 ID</button>' +
            '<button class="btn btn-xs" type="button" data-filter-ws="' + esc(w.id) + '">审计日志</button>' +
          "</div>" +
        "</div>"
      ).join("") + "</div>";

  // Multi-Agent Runtime
  const ad = data.agentd;
  const stKind = ad.daemon.state === "ready" ? "ok" : ad.daemon.state === "idle" || ad.daemon.state === "disabled" ? "muted" : "warn";
  const stEl = $("agentd-state-pill");
  stEl.textContent = ad.daemon.state;
  stEl.className = "pill pill-" + stKind;

  $("agentd-summary").textContent = ad.daemon.state === "ready"
    ? "守护进程已就绪 · PID " + ad.daemon.pid + " · Protocol v" + ad.daemon.protocolVersion + " · 活跃轮次 " + ad.daemon.activeTurns + " · 运行时 " + ad.daemon.runtimeCount
    : ad.daemon.error || (ad.enabled ? "按需预热模式：当前未常驻运行，发起 subagent_start 时自动拉起。" : "当前配置已禁用 devspace-agentd。");

  const provChips = ad.providers.map((p) =>
    '<span class="tag-chip' + (p.enabled ? " on" : "") + '" title="driver: ' + esc(p.driver) + '">' +
      '<span class="dot"></span>' +
      "<span>" + esc(p.id) + "</span>" +
      '<span class="muted">[' + esc(p.driver) + (p.model ? "/" + esc(p.model) : "") + "]</span>" +
    "</span>"
  ).join("");

  const profChips = ad.profiles.map((p) =>
    '<span class="tag-chip on" title="provider: ' + esc(p.provider) + " (" + esc(p.source) + ')">' +
      "<span>@" + esc(p.name) + "</span>" +
      '<span class="muted">→ ' + esc(p.provider) + "</span>" +
    "</span>"
  ).join("");

  $("agentd-catalog-wrap").innerHTML =
    (ad.providers.length > 0 ? '<div><h3>Providers</h3><div class="tag-row">' + provChips + "</div></div>" : "") +
    (ad.profiles.length > 0 ? '<div><h3>Profiles</h3><div class="tag-row">' + profChips + "</div></div>" : "");

  $("agentd-agents-wrap").innerHTML = ad.agents.length === 0
    ? '<div class="empty-inline">暂无运行中的 Subagent 实例</div>'
    : "<h3>活跃 Subagents</h3><table><thead><tr><th>Agent ID</th><th>状态</th><th>Provider / Profile</th><th>最近更新</th></tr></thead><tbody>" +
      ad.agents.map((a) =>
        "<tr>" +
          '<td class="mono">' + esc(a.agentId) + "</td>" +
          "<td>" + pill(a.status, a.status === "running" ? "ok" : a.status === "error" ? "err" : "muted") + "</td>" +
          '<td class="mono">' + esc(a.provider) + (a.profile ? " / " + esc(a.profile) : "") + "</td>" +
          '<td class="muted">' + esc(fmtRelative(a.updatedAt)) + "</td>" +
        "</tr>"
      ).join("") + "</tbody></table>";

  // Background Exec Processes
  $("proc-count-label").textContent = runningProcs + " 运行中";
  $("processes-wrap").innerHTML = data.processSessions.length === 0
    ? '<div class="empty-inline">暂无后台进程会话</div>'
    : "<table><thead><tr><th>会话</th><th>状态</th><th>命令</th><th>耗时</th></tr></thead><tbody>" +
      data.processSessions.map((p) =>
        "<tr>" +
          '<td class="mono">#' + esc(p.sessionId) + "</td>" +
          "<td>" + (p.running ? pill("running", "ok") : pill("exit " + (p.exitCode ?? p.signal ?? "?"), p.exitCode === 0 ? "muted" : "err")) + "</td>" +
          '<td class="mono cell-truncate" title="' + esc(p.commandPreview) + '">' + esc(p.commandPreview) + "</td>" +
          '<td class="mono muted">' + esc(p.wallTimeMs) + "ms</td>" +
        "</tr>"
      ).join("") + "</tbody></table>";

  // Collapsible Infra & OAuth Drawer
  $("infra-summary-hint").textContent =
    data.server.bind + " · " + (data.server.toolProfile || "full") + " · " + data.oauth.registered + " 客户端";
  $("server-kv").innerHTML = [
    ["监听地址", data.server.bind],
    ["公网入口", data.server.publicBaseUrl || "未配置 (仅本地)"],
    ["工具档位", (data.server.toolProfile || "full") + " · 预算 " + fmtBytes(data.server.outputBudgetBytes)],
    ["允许根目录", data.server.allowedRoots.join(", ")],
    ["状态目录", data.server.stateDir],
  ].map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("");

  const sweep = data.maintenance.lastSweep;
  $("maintenance-box").innerHTML = sweep
    ? '<div class="info-banner mono">' +
        esc(fmtFullTime(sweep.completedAt)) +
        " · 清理令牌 " + esc(sweep.accessTokensRemoved + sweep.refreshTokensRemoved) +
        " · Worktree " + esc(sweep.staleWorktreesClosed + sweep.orphanedWorktreesPruned) +
        " · 历史 " + esc(sweep.activityEventsRemoved) +
        " · 耗时 " + esc(sweep.durationMs) + "ms" +
      "</div>"
    : '<div class="empty-inline">启动后尚未触发后台维护巡检</div>';

  $("oauth-quota-label").textContent = "已注册 " + data.oauth.registered + " / 上限 " + data.oauth.max;
  $("oauth-table-wrap").innerHTML = data.oauth.clients.length === 0
    ? '<div class="empty-inline">暂无已注册 OAuth 客户端</div>'
    : "<table><thead><tr><th>客户端名称</th><th>Access / Refresh</th><th>注册时间</th></tr></thead><tbody>" +
      data.oauth.clients.map((c) =>
        "<tr>" +
          '<td><div>' + esc(c.clientName || "未命名客户端") + '</div><div class="mono muted">' + esc(c.clientId) + "</div></td>" +
          '<td class="mono">' + esc(c.activeAccessTokens) + " / " + esc(c.activeRefreshTokens) + "</td>" +
          '<td class="muted">' + esc(fmtRelative(c.issuedAt ? new Date(c.issuedAt * 1000).toISOString() : "")) + "</td>" +
        "</tr>"
      ).join("") + "</tbody></table>";
}

function renderLive() {
  const cat = state.liveCat;
  const failOnly = state.liveFailOnly;
  const q = state.liveSearch.trim().toLowerCase();

  const filtered = state.liveEvents.filter((ev) => {
    if (cat && ev.category !== cat) return false;
    if (failOnly && !(ev.success === false || ev.level === "error")) return false;
    if (q) {
      const hay = (ev.summary + " " + ev.event + " " + (ev.tool || "") + " " + (ev.workspaceId || "")).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  $("live-badge").textContent = String(state.liveEvents.length);
  $("live-filter-stat").textContent =
    "显示 " + filtered.length + " / " + state.liveEvents.length + " 条实时事件" +
    (state.paused ? "（已暂停滚动，暂存 " + state.pausedBuffer.length + " 条）" : "");

  $("live-list").innerHTML = filtered.length === 0
    ? '<div class="empty-inline">当前筛选条件下暂无匹配的实时事件</div>'
    : filtered.map((ev) => renderEventRow(ev, state.expandedLiveIds, "live")).join("");

  renderLiveMetrics();
  renderOverviewRecent();
}

function pushLiveEvent(ev) {
  if (state.paused) {
    state.pausedBuffer.unshift(ev);
    $("live-pause-btn").textContent = "恢复 (+" + state.pausedBuffer.length + ")";
    $("live-filter-stat").textContent = "已暂停滚动，新到达 " + state.pausedBuffer.length + " 条事件";
    return;
  }
  state.liveEvents.unshift(ev);
  if (state.liveEvents.length > 300) state.liveEvents.length = 300;
  renderLive();
}

function connectSse() {
  const pillEl = $("sse-pill");
  const es = new EventSource("/ui/api/events");
  es.onopen = () => {
    pillEl.textContent = "SSE 实时";
    pillEl.className = "pill pill-ok";
  };
  es.onerror = () => {
    pillEl.textContent = "SSE 重连中…";
    pillEl.className = "pill pill-warn";
  };
  es.addEventListener("snapshot", (e) => {
    const payload = JSON.parse(e.data);
    state.liveEvents = [...(payload.items || [])].reverse();
    renderLive();
  });
  es.addEventListener("activity", (e) => {
    pushLiveEvent(JSON.parse(e.data));
  });
}

async function fetchHistory(append = false) {
  const params = new URLSearchParams();
  const cat = $("hist-cat").value;
  const level = $("hist-level").value;
  const tool = $("hist-tool").value.trim();
  const ws = $("hist-ws").value.trim();
  const search = $("hist-search").value.trim();
  if (cat) params.set("category", cat);
  if (level) params.set("level", level);
  if (tool) params.set("tool", tool);
  if (ws) params.set("workspaceId", ws);
  if (search) params.set("search", search);
  params.set("limit", "40");
  if (!append) {
    params.set("includeWorkspaces", "1");
    state.histItems = [];
    state.histLastId = null;
  } else if (state.histLastId) {
    params.set("beforeId", String(state.histLastId));
  }

  const res = await fetch("/ui/api/history?" + params.toString(), { cache: "no-store" });
  if (!res.ok) throw new Error("History HTTP " + res.status);
  const data = await res.json();

  state.histItems.push(...data.events.items);
  state.histHasMore = data.events.hasMore;
  state.histLastId = state.histItems.length > 0 ? state.histItems[state.histItems.length - 1].id : null;

  $("hist-total-label").textContent = data.events.total + " 条";
  $("hist-list").innerHTML = state.histItems.length === 0
    ? '<div class="empty-inline">未查询到符合条件的历史记录</div>'
    : state.histItems.map((ev) => renderEventRow(ev, state.expandedHistIds, "hist")).join("");
  $("hist-more-btn").hidden = !state.histHasMore;

  if (data.workspaces) {
    $("hist-ws-count").textContent = data.workspaces.length + " 条";
    $("hist-ws-wrap").innerHTML = data.workspaces.length === 0
      ? '<div class="empty-inline">暂无历史工作区记录</div>'
      : '<div class="ws-list">' + data.workspaces.map((w) =>
          '<div class="ws-item">' +
            '<div class="ws-main">' +
              '<div class="ws-title-row">' +
                '<span class="ws-name">' + esc(baseName(w.root)) + "</span>" +
                pill(w.status, w.status === "active" ? "ok" : "muted") +
                pill(w.mode, "muted") +
              "</div>" +
              '<div class="ws-path">' + esc(w.id) + " · " + esc(fmtRelative(w.lastUsedAt)) + "</div>" +
            "</div>" +
            '<button class="btn btn-xs" type="button" data-filter-ws="' + esc(w.id) + '">筛选</button>' +
          "</div>"
        ).join("") + "</div>";
  }
}

async function refreshNow(showFeedback = true) {
  const label = $("refresh-label");
  if (label) label.textContent = "刷新中…";
  try {
    await fetchOverview();
    if (state.activeTab === "history") await fetchHistory(false);
    if (showFeedback) showToast("状态已更新");
  } catch {
    const srvEl = $("srv-pill");
    if (srvEl) {
      srvEl.textContent = "服务连接异常";
      srvEl.className = "pill pill-err";
    }
    setConnectionOnline(false, "无法连接本地 GemSpace 服务，请检查 gemspace.service 状态。");
  } finally {
    if (label) label.textContent = "刷新";
  }
}

// Global event delegation (CSP-safe: zero inline handlers)
document.addEventListener("click", (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;

  const copyJsonBtn = target.closest("[data-copy-json]");
  if (copyJsonBtn) {
    e.stopPropagation();
    copyText(copyJsonBtn.getAttribute("data-copy-json") || "", "已复制事件 JSON");
    return;
  }

  const copyTextBtn = target.closest("[data-copy-text]");
  if (copyTextBtn) {
    e.stopPropagation();
    copyText(
      copyTextBtn.getAttribute("data-copy-text") || "",
      copyTextBtn.getAttribute("data-copy-label") || "已复制",
    );
    return;
  }

  const filterToolBtn = target.closest("[data-filter-tool]");
  if (filterToolBtn) {
    e.stopPropagation();
    const toolName = filterToolBtn.getAttribute("data-filter-tool") || "";
    if (toolName) filterHistoryByTool(toolName);
    return;
  }

  const filterWsBtn = target.closest("[data-filter-ws]");
  if (filterWsBtn) {
    e.stopPropagation();
    const wsId = filterWsBtn.getAttribute("data-filter-ws") || "";
    if (wsId) filterHistoryByWorkspace(wsId);
    return;
  }

  const evLine = target.closest(".ev-line");
  if (evLine) {
    const row = evLine.closest(".ev-row");
    if (!row) return;
    const id = Number(row.getAttribute("data-ev-id"));
    const scope = row.getAttribute("data-ev-scope");
    const set = scope === "hist" ? state.expandedHistIds : state.expandedLiveIds;
    if (set.has(id)) {
      set.delete(id);
      row.classList.remove("expanded");
      const caret = row.querySelector(".ev-caret");
      if (caret) caret.textContent = "▸";
    } else {
      set.add(id);
      row.classList.add("expanded");
      const caret = row.querySelector(".ev-caret");
      if (caret) caret.textContent = "▾";
    }
  }
});

document.querySelectorAll(".tab").forEach((btn) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab));
});

$("goto-live-btn").addEventListener("click", () => switchTab("live"));
$("overview-err-jump").addEventListener("click", () => {
  state.liveFailOnly = true;
  $("live-fail-only").checked = true;
  renderLive();
  switchTab("live");
});

$("theme-btn").addEventListener("click", () => {
  const next = state.theme === "auto" ? "dark" : state.theme === "dark" ? "light" : "auto";
  applyTheme(next);
});

$("refresh-btn").addEventListener("click", () => {
  refreshNow(true);
});

$("conn-retry-btn").addEventListener("click", () => {
  refreshNow(true);
});

$("live-cat-chips").addEventListener("click", (e) => {
  const target = e.target;
  if (!(target instanceof Element)) return;
  const chip = target.closest(".chip");
  if (!chip) return;
  state.liveCat = chip.getAttribute("data-cat") || "";
  $("live-cat-chips").querySelectorAll(".chip").forEach((c) => {
    c.classList.toggle("active", c === chip);
  });
  renderLive();
});

$("live-fail-only").addEventListener("change", (e) => {
  state.liveFailOnly = e.target.checked;
  renderLive();
});

$("live-search").addEventListener("input", (e) => {
  state.liveSearch = e.target.value;
  renderLive();
});

$("live-pause-btn").addEventListener("click", () => {
  state.paused = !state.paused;
  if (!state.paused) {
    if (state.pausedBuffer.length > 0) {
      state.liveEvents = [...state.pausedBuffer, ...state.liveEvents].slice(0, 300);
      state.pausedBuffer = [];
    }
    $("live-pause-btn").textContent = "暂停";
    renderLive();
  } else {
    $("live-pause-btn").textContent = "恢复";
    renderLive();
  }
});

$("live-clear-btn").addEventListener("click", () => {
  state.liveEvents = [];
  state.pausedBuffer = [];
  state.expandedLiveIds.clear();
  renderLive();
});

$("hist-query-btn").addEventListener("click", () => fetchHistory(false).catch(() => {}));
$("hist-reset-btn").addEventListener("click", () => {
  $("hist-cat").value = "";
  $("hist-level").value = "";
  $("hist-tool").value = "";
  $("hist-ws").value = "";
  $("hist-search").value = "";
  fetchHistory(false).catch(() => {});
});
["hist-search", "hist-ws", "hist-tool"].forEach((id) => {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") fetchHistory(false).catch(() => {});
  });
});
$("hist-more-btn").addEventListener("click", () => fetchHistory(true).catch(() => {}));

// Keyboard shortcuts: 1/2/3 tabs, '/' focus search, 'r' refresh, Escape blur
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const active = document.activeElement;
  const inField = active && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.tagName === "SELECT");

  if (e.key === "Escape" && inField) {
    active.blur();
    return;
  }
  if (inField) return;

  if (e.key === "/") {
    if (state.activeTab === "live") {
      e.preventDefault();
      $("live-search").focus();
    } else if (state.activeTab === "history") {
      e.preventDefault();
      $("hist-search").focus();
    }
  } else if (e.key === "1") {
    switchTab("status");
  } else if (e.key === "2") {
    switchTab("live");
  } else if (e.key === "3") {
    switchTab("history");
  } else if (e.key === "r" || e.key === "R") {
    e.preventDefault();
    refreshNow(true);
  }
});

window.addEventListener("hashchange", () => {
  const hashTab = window.location.hash.replace(/^#/, "");
  if (VALID_TABS.has(hashTab) && hashTab !== state.activeTab) {
    switchTab(hashTab, false);
  }
});

initTheme();
const initialHash = window.location.hash.replace(/^#/, "");
if (VALID_TABS.has(initialHash)) {
  switchTab(initialHash, false);
}

refreshNow(false);
connectSse();
setInterval(updateUptimePill, 1_000);
setInterval(() => {
  if (state.activeTab === "status") fetchOverview().catch(() => {});
}, 10_000);
`;
