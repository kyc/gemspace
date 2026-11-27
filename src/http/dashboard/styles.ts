export const DASHBOARD_CSS = `:root {
  color-scheme: dark light;
  --bg: #090c12;
  --panel: #111621;
  --panel-alt: #161d2b;
  --panel-hover: #1d2638;
  --border: #232c3f;
  --border-strong: #32405a;
  --text: #e9eef8;
  --text-secondary: #b7c2d7;
  --muted: #7f8da8;
  --accent: #5b9bff;
  --accent-soft: rgba(91, 155, 255, 0.14);
  --ok: #34d399;
  --ok-soft: rgba(52, 211, 153, 0.14);
  --warn: #f5b93b;
  --warn-soft: rgba(245, 185, 59, 0.14);
  --err: #f87171;
  --err-soft: rgba(248, 113, 113, 0.14);
  --shadow: 0 2px 12px rgba(0, 0, 0, 0.28);
  --radius: 10px;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

@media (prefers-color-scheme: light) {
  :root:not([data-theme="dark"]) {
    --bg: #f4f6fb;
    --panel: #ffffff;
    --panel-alt: #f7f9fd;
    --panel-hover: #edf2fa;
    --border: #dfe5f1;
    --border-strong: #c7d1e4;
    --text: #151c2a;
    --text-secondary: #3b475e;
    --muted: #66748e;
    --accent: #2563eb;
    --accent-soft: rgba(37, 99, 235, 0.1);
    --ok: #15803d;
    --ok-soft: rgba(21, 128, 61, 0.1);
    --warn: #b45309;
    --warn-soft: rgba(180, 83, 9, 0.1);
    --err: #b91c1c;
    --err-soft: rgba(185, 28, 28, 0.1);
    --shadow: 0 1px 4px rgba(15, 23, 42, 0.06);
  }
}

:root[data-theme="light"] {
  color-scheme: light;
  --bg: #f4f6fb;
  --panel: #ffffff;
  --panel-alt: #f7f9fd;
  --panel-hover: #edf2fa;
  --border: #dfe5f1;
  --border-strong: #c7d1e4;
  --text: #151c2a;
  --text-secondary: #3b475e;
  --muted: #66748e;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.1);
  --ok: #15803d;
  --ok-soft: rgba(21, 128, 61, 0.1);
  --warn: #b45309;
  --warn-soft: rgba(180, 83, 9, 0.1);
  --err: #b91c1c;
  --err-soft: rgba(185, 28, 28, 0.1);
  --shadow: 0 1px 4px rgba(15, 23, 42, 0.06);
}

:root[data-theme="dark"] {
  color-scheme: dark;
}

* { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--bg);
  color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  font-size: 13.5px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

/* Topbar & Navigation */
.topbar {
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  z-index: 20;
}
.topbar-inner {
  max-width: 1380px;
  margin: 0 auto;
  padding: 12px 24px 10px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 16px;
  flex-wrap: wrap;
}
.brand { display: flex; align-items: center; gap: 12px; }
.brand-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 3px var(--ok-soft);
  flex-shrink: 0;
  transition: background 0.2s, box-shadow 0.2s;
}
.brand-dot.offline {
  background: var(--err);
  box-shadow: 0 0 0 3px var(--err-soft);
}
.brand-title-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.brand h1 { margin: 0; font-size: 16px; font-weight: 650; letter-spacing: -0.015em; }
.badge-subtle {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 5px;
  background: var(--panel-alt);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}
.subtitle { margin: 2px 0 0; font-size: 12px; color: var(--muted); }
.topbar-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.status-cluster { display: flex; align-items: center; gap: 6px; }

.tabs-bar {
  border-top: 1px solid var(--border);
  background: var(--panel);
}
.tabs-inner {
  max-width: 1380px;
  margin: 0 auto;
  padding: 0 24px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.tabs-left { display: flex; gap: 4px; }
.tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: transparent;
  border: none;
  border-bottom: 2px solid transparent;
  color: var(--muted);
  padding: 9px 14px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 500;
  transition: color 0.15s, border-color 0.15s;
}
.tab:hover { color: var(--text); }
.tab.active {
  color: var(--accent);
  border-bottom-color: var(--accent);
  font-weight: 600;
}
.tab-hint {
  font-size: 11px;
  color: var(--muted);
  font-family: var(--mono);
  opacity: 0.8;
}
.shortcut-hints {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11.5px;
  color: var(--muted);
}
.shortcut-hints kbd {
  display: inline-block;
  padding: 1px 5px;
  margin-right: 2px;
  border-radius: 4px;
  border: 1px solid var(--border-strong);
  background: var(--panel-alt);
  font-family: var(--mono);
  font-size: 10.5px;
  color: var(--text-secondary);
}
@media (max-width: 820px) { .shortcut-hints { display: none; } }

/* Main Layout */
.container {
  max-width: 1380px;
  margin: 0 auto;
  padding: 18px 24px 48px;
}
.panel { display: none; }
.panel.active { display: block; }

/* Offline Banner */
.conn-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  margin-bottom: 16px;
  border-radius: var(--radius);
  background: var(--err-soft);
  border: 1px solid var(--err);
  color: var(--err);
  font-size: 12.5px;
  font-weight: 500;
}
.conn-banner[hidden] { display: none; }

/* KPI Strip */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 16px;
}
@media (max-width: 960px) { .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 520px) { .kpi-grid { grid-template-columns: 1fr; } }

.kpi {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 16px;
  box-shadow: var(--shadow);
  display: flex;
  flex-direction: column;
  gap: 5px;
  transition: border-color 0.15s;
}
.kpi:hover { border-color: var(--border-strong); }
.kpi-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.kpi-label { font-size: 12px; color: var(--muted); font-weight: 500; }
.kpi-val {
  font-size: 22px;
  font-weight: 700;
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  letter-spacing: -0.02em;
  color: var(--text);
}
.kpi-sub {
  font-size: 11.5px;
  color: var(--muted);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
}

/* Overview Two-Column Asymmetric Layout */
.overview-main {
  display: grid;
  grid-template-columns: 1.15fr 1fr;
  gap: 16px;
  align-items: start;
  margin-bottom: 16px;
}
@media (max-width: 1024px) { .overview-main { grid-template-columns: 1fr; } }

.col-stack { display: flex; flex-direction: column; gap: 16px; }

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
  gap: 16px;
}
.grid-history {
  display: grid;
  grid-template-columns: 2.1fr 1fr;
  gap: 16px;
  align-items: start;
}
@media (max-width: 960px) { .grid-history { grid-template-columns: 1fr; } }

/* Cards */
.card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px 18px;
  box-shadow: var(--shadow);
  overflow: hidden;
}
.card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 12px;
  gap: 10px;
  flex-wrap: wrap;
}
.card-title-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.card-head h2 { margin: 0; font-size: 14.5px; font-weight: 600; }
h3 {
  margin: 0 0 8px;
  font-size: 11.5px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--muted);
  font-weight: 600;
}
.subblock { margin-top: 14px; }

.info-banner {
  margin: 0 0 12px;
  padding: 8px 11px;
  border-radius: 7px;
  background: var(--panel-alt);
  border: 1px solid var(--border);
  font-size: 12px;
}

/* Workspace Cards */
.ws-list { display: flex; flex-direction: column; gap: 8px; }
.ws-item {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--panel-alt);
  border: 1px solid var(--border);
  transition: border-color 0.15s, background 0.15s;
}
.ws-item:hover { border-color: var(--border-strong); background: var(--panel-hover); }
.ws-main { min-width: 0; flex: 1; }
.ws-title-row { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.ws-name { font-weight: 600; font-size: 13.5px; color: var(--text); }
.ws-path {
  margin-top: 3px;
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ws-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }

/* Tag & Catalog Chips */
.catalog-section { display: flex; flex-direction: column; gap: 10px; }
.tag-row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.tag-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 9px;
  border-radius: 6px;
  background: var(--panel-alt);
  border: 1px solid var(--border);
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--text-secondary);
}
.tag-chip .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--muted);
}
.tag-chip.on .dot { background: var(--ok); }

/* Key-Value List */
.kv-list {
  display: grid;
  grid-template-columns: 112px 1fr;
  gap: 7px 12px;
  margin: 0 0 16px;
}
.kv-list dt { color: var(--muted); font-size: 12px; }
.kv-list dd { margin: 0; font-family: var(--mono); font-size: 12px; word-break: break-all; color: var(--text-secondary); }

/* Tables */
table { width: 100%; border-collapse: collapse; font-size: 12px; }
th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }
th { color: var(--muted); font-weight: 500; font-size: 11.5px; }
tr:last-child td { border-bottom: none; }
.cell-truncate {
  max-width: 260px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* Pills & Badges */
.mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); font-size: 12px; }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-weight: 500;
  border: 1px solid var(--border);
  background: var(--panel-alt);
  color: var(--text-secondary);
  white-space: nowrap;
}
.pill-ok { color: var(--ok); background: var(--ok-soft); border-color: transparent; }
.pill-warn { color: var(--warn); background: var(--warn-soft); border-color: transparent; }
.pill-err { color: var(--err); background: var(--err-soft); border-color: transparent; }
.pill-accent { color: var(--accent); background: var(--accent-soft); border-color: transparent; }
.pill-muted { color: var(--muted); background: var(--panel-alt); border-color: var(--border); }
.pill-btn { cursor: pointer; transition: filter 0.15s; }
.pill-btn:hover { filter: brightness(1.12); }

.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 18px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--panel-alt);
  border: 1px solid var(--border);
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--text-secondary);
}

/* Buttons */
.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  padding: 6px 12px;
  border-radius: 7px;
  border: 1px solid var(--border-strong);
  background: var(--panel-alt);
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.btn:hover { background: var(--panel-hover); border-color: var(--accent); }
.btn-ghost { background: transparent; border-color: var(--border); color: var(--text-secondary); }
.btn-ghost:hover { background: var(--panel-alt); color: var(--text); border-color: var(--border-strong); }
.btn-primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.btn-primary:hover { filter: brightness(1.08); border-color: var(--accent); }
.btn-sm { padding: 5px 10px; font-size: 12px; }
.btn-xs { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }
.btn-icon { font-size: 13px; line-height: 1; }

.link-btn {
  background: transparent;
  border: none;
  padding: 2px 4px;
  color: var(--accent);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.link-btn:hover { text-decoration: underline; }

/* Live Metrics Strip */
.metrics-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}
@media (max-width: 760px) { .metrics-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
.metric-box {
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--panel-alt);
  border: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 8px;
}
.metric-k { font-size: 11.5px; color: var(--muted); }
.metric-v {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-size: 14px;
  font-weight: 650;
  color: var(--text);
}
.metric-v.ok { color: var(--ok); }
.metric-v.err { color: var(--err); }

/* Stream Header & Filter Controls */
.stream-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.chip-group { display: flex; flex-wrap: wrap; gap: 6px; }
.chip {
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--panel-alt);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.15s;
}
.chip:hover { border-color: var(--border-strong); color: var(--text); }
.chip.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: var(--accent);
  font-weight: 600;
}

.stream-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  flex: 1;
  justify-content: flex-end;
}
.toggle-check {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
  padding: 4px 8px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--panel-alt);
}
.toggle-check input { accent-color: var(--err); margin: 0; }

.stream-meta-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 6px 2px 10px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 10px;
}

.filter-card { margin-bottom: 16px; padding: 12px 16px; }
.toolbar {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
}
.toolbar select, .toolbar input, .search-input {
  background: var(--panel-alt);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 6px 10px;
  font-size: 12.5px;
}
.toolbar select:focus, .toolbar input:focus, .search-input:focus {
  outline: none;
  border-color: var(--accent);
}
.search-input { flex: 1; min-width: 190px; }
.input-tool { width: 155px; font-family: var(--mono); }
.input-ws { width: 160px; font-family: var(--mono); }

/* High-Density Event Stream */
.stream-list { display: flex; flex-direction: column; gap: 4px; }
.ev-row {
  border: 1px solid var(--border);
  border-left: 3px solid var(--border-strong);
  border-radius: 7px;
  background: var(--panel-alt);
  transition: background 0.12s, border-color 0.12s;
}
.ev-row:hover { background: var(--panel-hover); }
.ev-row.is-ok { border-left-color: var(--ok); }
.ev-row.is-fail { border-left-color: var(--err); background: rgba(248, 113, 113, 0.05); }
.ev-row.is-warn { border-left-color: var(--warn); }

.ev-line {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  cursor: pointer;
  min-height: 34px;
}
.ev-time {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  color: var(--muted);
  flex-shrink: 0;
}
.ev-tool {
  font-family: var(--mono);
  font-size: 12px;
  font-weight: 600;
  color: var(--text);
  flex-shrink: 0;
}
.ev-tool.clickable {
  cursor: pointer;
  border-radius: 4px;
  padding: 1px 4px;
  margin: -1px -4px;
}
.ev-tool.clickable:hover {
  background: var(--accent-soft);
  color: var(--accent);
}
.ev-summary {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.stream-list.compact .ev-summary { font-size: 12px; }
.ev-ws-tag {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--muted);
  background: var(--panel);
  border: 1px solid var(--border);
  padding: 1px 6px;
  border-radius: 4px;
  flex-shrink: 0;
  cursor: pointer;
  transition: border-color 0.12s, color 0.12s;
}
.ev-ws-tag:hover { border-color: var(--accent); color: var(--accent); }
.ev-dur {
  font-family: var(--mono);
  font-variant-numeric: tabular-nums;
  font-size: 11px;
  color: var(--muted);
  flex-shrink: 0;
  min-width: 46px;
  text-align: right;
}
.ev-caret {
  font-size: 11px;
  color: var(--muted);
  flex-shrink: 0;
  width: 14px;
  text-align: center;
}

.ev-detail-pane {
  display: none;
  padding: 8px 12px 10px;
  border-top: 1px solid var(--border);
  background: var(--bg);
}
.ev-row.expanded .ev-detail-pane { display: block; }
.ev-row.expanded .ev-summary { white-space: normal; word-break: break-word; }
.ev-detail-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}
.ev-detail-actions { display: flex; align-items: center; gap: 6px; }
.ev-detail-pane pre {
  margin: 0;
  padding: 8px 10px;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 6px;
  overflow-x: auto;
  font-family: var(--mono);
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--text-secondary);
}

/* Collapsible Drawer */
.config-drawer { padding: 0; }
.drawer-summary {
  list-style: none;
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 13px 18px;
  cursor: pointer;
  user-select: none;
  gap: 12px;
}
.drawer-summary::-webkit-details-marker { display: none; }
.drawer-title { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 13.5px; }
.drawer-chevron { display: inline-block; transition: transform 0.15s; color: var(--muted); }
.config-drawer[open] .drawer-chevron { transform: rotate(90deg); }
.drawer-body {
  padding: 4px 18px 18px;
  border-top: 1px solid var(--border);
}
.subpanel-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; }
.subpanel-head h3 { margin: 0; }

/* Empty States & Toast */
.empty-inline {
  padding: 14px;
  border-radius: 8px;
  background: var(--panel-alt);
  border: 1px dashed var(--border);
  color: var(--muted);
  font-size: 12.5px;
  text-align: center;
}
.pager { margin-top: 14px; text-align: center; }

.toast {
  position: fixed;
  bottom: 20px;
  right: 24px;
  background: var(--panel);
  color: var(--text);
  border: 1px solid var(--accent);
  box-shadow: var(--shadow);
  padding: 8px 14px;
  border-radius: 8px;
  font-size: 12.5px;
  z-index: 50;
}
`;
