export const DASHBOARD_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect width="32" height="32" rx="8" fill="#0d1117"/>
  <polygon points="16,5 26,12 22,26 10,26 6,12" fill="none" stroke="#34d399" stroke-width="2.2" stroke-linejoin="round"/>
  <circle cx="16" cy="16" r="3.5" fill="#34d399"/>
</svg>`;

export const DASHBOARD_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>GemSpace Local Console</title>
  <link rel="icon" type="image/svg+xml" href="/ui/favicon.svg" />
  <link rel="stylesheet" href="/ui/app.css" />
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div class="brand">
        <span id="brand-dot" class="brand-dot" aria-hidden="true"></span>
        <div class="brand-text">
          <div class="brand-title-row">
            <h1>GemSpace</h1>
            <span class="badge-subtle">Local Console</span>
            <span id="version-pill" class="pill pill-muted">v—</span>
            <span id="profile-pill" class="pill pill-muted" title="MCP 工具暴露档位">profile: —</span>
          </div>
          <p class="subtitle">只读本地观测台 · 实时状态、工作负载与 SQLite 审计追踪</p>
        </div>
      </div>

      <div class="topbar-actions">
        <div class="status-cluster" aria-label="连接与服务状态">
          <span id="srv-pill" class="pill pill-muted">服务检测中…</span>
          <span id="sse-pill" class="pill pill-muted">SSE 连接中…</span>
        </div>
        <button id="theme-btn" class="btn btn-ghost btn-sm" type="button" title="切换外观主题（跟随系统 / 深色 / 浅色）">
          <span id="theme-label">主题: 自动</span>
        </button>
        <button id="refresh-btn" class="btn btn-ghost btn-sm" type="button" title="立即刷新数据 (快捷键 R)">
          <span class="btn-icon" aria-hidden="true">↻</span>
          <span id="refresh-label">刷新</span>
        </button>
      </div>
    </div>

    <nav class="tabs-bar" role="tablist" aria-label="控制台视图切换">
      <div class="tabs-inner">
        <div class="tabs-left">
          <button class="tab active" data-tab="status" type="button" role="tab" aria-selected="true">
            <span>总览</span>
            <span class="tab-hint">Overview</span>
          </button>
          <button class="tab" data-tab="live" type="button" role="tab" aria-selected="false">
            <span>实时事件流</span>
            <span id="live-badge" class="badge">0</span>
          </button>
          <button class="tab" data-tab="history" type="button" role="tab" aria-selected="false">
            <span>历史与审计</span>
            <span class="tab-hint">SQLite</span>
          </button>
        </div>
        <div class="shortcut-hints" aria-hidden="true">
          <span><kbd>1</kbd><kbd>2</kbd><kbd>3</kbd> 切换</span>
          <span><kbd>/</kbd> 搜索</span>
          <span><kbd>R</kbd> 刷新</span>
        </div>
      </div>
    </nav>
  </header>

  <main class="container">
    <div id="conn-banner" class="conn-banner" role="alert" hidden>
      <span class="conn-banner-text" id="conn-banner-text">无法连接本地 GemSpace 服务，正在等待恢复…</span>
      <button id="conn-retry-btn" class="btn btn-xs" type="button">立即重试</button>
    </div>

    <!-- ==================== TAB 1: OVERVIEW ==================== -->
    <section id="panel-status" class="panel active" role="tabpanel">
      <div class="kpi-grid" id="kpi-grid"></div>

      <div class="overview-main">
        <!-- Left column: Active Workloads -->
        <div class="col-stack">
          <article class="card">
            <div class="card-head">
              <div class="card-title-group">
                <h2>活跃工作区</h2>
                <span id="ws-count-label" class="pill pill-muted">0</span>
              </div>
              <span class="muted">点击工作区可跳转历史审计</span>
            </div>
            <div id="workspaces-wrap"></div>
          </article>

          <article class="card">
            <div class="card-head">
              <div class="card-title-group">
                <h2>多 Agent 运行态</h2>
                <span id="agentd-state-pill" class="pill pill-muted">—</span>
              </div>
              <span id="agentd-meta" class="muted mono">devspace-agentd</span>
            </div>
            <p id="agentd-summary" class="info-banner muted"></p>
            <div id="agentd-catalog-wrap" class="catalog-section"></div>
            <div id="agentd-agents-wrap" class="subblock"></div>
          </article>

          <article class="card">
            <div class="card-head">
              <div class="card-title-group">
                <h2>后台 Exec 进程</h2>
                <span id="proc-count-label" class="pill pill-muted">0</span>
              </div>
              <span class="muted">异步命令会话</span>
            </div>
            <div id="processes-wrap"></div>
          </article>
        </div>

        <!-- Right column: Live Feed Preview -->
        <div class="col-stack">
          <article class="card card-feed">
            <div class="card-head">
              <div class="card-title-group">
                <h2>最近动态</h2>
                <span id="overview-live-count" class="pill pill-muted">实时</span>
                <button id="overview-err-jump" class="pill pill-err pill-btn" type="button" hidden>0 失败</button>
              </div>
              <button id="goto-live-btn" class="link-btn" type="button">查看完整事件流 →</button>
            </div>
            <div id="overview-recent-list" class="stream-list compact"></div>
          </article>
        </div>
      </div>

      <!-- Collapsible low-frequency config & OAuth section -->
      <details class="card config-drawer" id="infra-drawer">
        <summary class="drawer-summary">
          <div class="drawer-title">
            <span class="drawer-chevron" aria-hidden="true">▸</span>
            <span>服务配置、维护巡检与 OAuth 客户端详情</span>
          </div>
          <span id="infra-summary-hint" class="muted mono">点击展开</span>
        </summary>
        <div class="drawer-body">
          <div class="grid-2">
            <div class="subpanel">
              <h3>运行时与路径边界</h3>
              <dl class="kv-list" id="server-kv"></dl>
              <h3>最近一次后台维护巡检</h3>
              <div id="maintenance-box" class="muted">暂无记录</div>
            </div>
            <div class="subpanel">
              <div class="subpanel-head">
                <h3>已注册 OAuth 客户端</h3>
                <span id="oauth-quota-label" class="muted mono"></span>
              </div>
              <div id="oauth-table-wrap"></div>
            </div>
          </div>
        </div>
      </details>
    </section>

    <!-- ==================== TAB 2: LIVE STREAM ==================== -->
    <section id="panel-live" class="panel" role="tabpanel">
      <div class="card">
        <div id="live-metrics" class="metrics-strip"></div>

        <div class="stream-header">
          <div class="chip-group" id="live-cat-chips" role="group" aria-label="事件类别筛选">
            <button class="chip active" data-cat="" type="button">全部</button>
            <button class="chip" data-cat="tool" type="button">工具调用</button>
            <button class="chip" data-cat="auth" type="button">OAuth 鉴权</button>
            <button class="chip" data-cat="http" type="button">HTTP 传输</button>
            <button class="chip" data-cat="maintenance" type="button">后台维护</button>
            <button class="chip" data-cat="system" type="button">系统</button>
          </div>

          <div class="stream-controls">
            <label class="toggle-check">
              <input id="live-fail-only" type="checkbox" />
              <span>仅看失败</span>
            </label>
            <input id="live-search" class="search-input" type="search" placeholder="搜索工具名 / 工作区 / 摘要… (按 / 聚焦)" />
            <button id="live-pause-btn" class="btn btn-sm" type="button">暂停</button>
            <button id="live-clear-btn" class="btn btn-ghost btn-sm" type="button">清空</button>
          </div>
        </div>

        <div class="stream-meta-bar">
          <span id="live-filter-stat" class="muted">显示全部实时事件</span>
          <span class="muted">点击事件行展开 JSON · 点击工具名或工作区标签可按项审计</span>
        </div>

        <div id="live-list" class="stream-list"></div>
      </div>
    </section>

    <!-- ==================== TAB 3: HISTORY & AUDIT ==================== -->
    <section id="panel-history" class="panel" role="tabpanel">
      <div class="card filter-card">
        <div class="toolbar">
          <select id="hist-cat" aria-label="类别">
            <option value="">全部类别</option>
            <option value="tool">tool (工具)</option>
            <option value="auth">auth (鉴权)</option>
            <option value="maintenance">maintenance (维护)</option>
            <option value="http">http (传输)</option>
            <option value="system">system (系统)</option>
          </select>
          <select id="hist-level" aria-label="日志级别">
            <option value="">全部级别</option>
            <option value="info">info</option>
            <option value="warn">warn</option>
            <option value="error">error</option>
            <option value="debug">debug</option>
          </select>
          <input id="hist-tool" class="input-tool" type="search" placeholder="工具名 (如 read_files)" />
          <input id="hist-ws" class="input-ws" type="search" placeholder="workspaceId (如 ws_...)" />
          <input id="hist-search" class="search-input" type="search" placeholder="搜索事件名或摘要关键字…" />
          <button id="hist-query-btn" class="btn btn-primary btn-sm" type="button">查询</button>
          <button id="hist-reset-btn" class="btn btn-ghost btn-sm" type="button">重置</button>
        </div>
      </div>

      <div class="grid-history">
        <article class="card">
          <div class="card-head">
            <div class="card-title-group">
              <h2>持久化活动历史</h2>
              <span id="hist-total-label" class="pill pill-muted">0 条</span>
            </div>
            <span class="muted">SQLite 有界审计表</span>
          </div>
          <div id="hist-list" class="stream-list"></div>
          <div class="pager">
            <button id="hist-more-btn" class="btn btn-sm" type="button" hidden>加载更早记录</button>
          </div>
        </article>

        <article class="card">
          <div class="card-head">
            <div class="card-title-group">
              <h2>工作区会话记录</h2>
              <span id="hist-ws-count" class="pill pill-muted">0</span>
            </div>
            <span class="muted">点击筛选</span>
          </div>
          <div id="hist-ws-wrap"></div>
        </article>
      </div>
    </section>
  </main>

  <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>

  <script type="module" src="/ui/app.js"></script>
</body>
</html>
`;
