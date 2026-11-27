# GemSpace 架构与安全设计

本文档描述 `gemspace` 的核心模块划分、安全边界、工作区隔离策略以及与 `devspace-agentd` 的跨进程协议契约。

---

## 1. 总体架构：双进程解耦

```text
Gemini Web / Developer Mode
  │  Streamable HTTP (MCP v2) + OAuth 2.1 (DCR + PKCE)
  ▼
Cloudflare Named Tunnel / Reverse Proxy
  │
  ▼
gemspace (127.0.0.1:7677, 独立 SQLite: ~/.local/share/gemspace/state.sqlite)
  ├── HTTP & Security Layer (src/http/app.ts, oauth.ts, mcp.ts, dashboard.ts)
  │     ├── Host 头防 DNS 重绑定（支持 IPv6 [::1]）
  │     ├── 自包含单用户 OAuth 2.1 + RFC 9728 Bearer 中间件
  │     ├── 8 MiB JSON Body + 4 参数 JSON-RPC 2.0 错误兜底
  │     ├── 纯 @modelcontextprotocol/server v2 + Keep-Alive 5min + 分档位 instructions
  │     └── /ui 本机直连只读观测控制台（Status / SSE Live Activity / SQLite History）
  ├── Workspace Layer (src/workspace/roots.ts, registry.ts, git-worktrees.ts, snapshot.ts)
  │     ├── 逐级 realpath + lstat 路径安全边界
  │     ├── 并发去重的 checkout 会话复用 + 受管 Git Worktree（.gemspace-managed 所有权守卫）
  │     └── 根目录与嵌套 AGENTS.md / CLAUDE.md 安全发现（拒符号链接）+ ≤1.5 KB 紧凑快照
  ├── Tools & Runtime (src/tools/*, src/runtime/process-sessions.ts, activity-log.ts, maintenance.ts)
  │     ├── 32 KiB UTF-8 码点安全预算 + 水满分配 (budget.ts) + ANSI/\r 终端清洗
  │     ├── 默认 compact 8 核心批处理工具面（read_files 700 行行边界截断 / outline、batch_search、apply_edits）
  │     ├── 异步进程会话（cmds[] 原始流层分段解析、已退出归档重读 + 全局 LRU 淘汰、POSIX 进程组回收）
  │     └── 后台定时巡检清理（过期 Token / 闲置与孤儿 Worktree / 审计日志裁剪）
  └── Agentd Bridge (可选 / 已暂停开发: src/runtime/agentd-client.ts, src/tools/subagent.ts)
         │  NDJSON over Unix Socket (~/.local/share/devspace/agentd.sock, Protocol v9)
         ▼
devspace-agentd (独立多 Agent 运行时，独占 ~/.local/share/devspace/)
  └── ACP / 本地编码子代理（如 codex / claude / gemini 等）
```

### 状态隔离原则
- `gemspace` 独占 `~/.local/share/gemspace/state.sqlite`（WAL 模式、`foreign_keys = ON`、`0o600` 权限），持久化 OAuth 客户端/令牌、工作区会话与有界审计活动历史（`activity_events`）。
- `devspace-agentd` 独占 `~/.local/share/devspace/`，双方不共享任何 SQLite 文件，彻底消除跨进程锁竞争与上游 Schema 迁移冲突。

---

## 2. HTTP 与 MCP v2 传输层（`src/http/`）

- **纯 v2 协议栈**：直接使用 `@modelcontextprotocol/server` 的 `createMcpHandler`（`legacy: "stateless"` 兼顾 2025/2026 两代协议）与 `@modelcontextprotocol/node` 的 `toNodeHandler`，不引入任何 v1 SDK 桥接或类型擦除层。
- **反代连接稳定性**：
  - `configureHttpServer` 将 `httpServer.keepAliveTimeout` 设为 5 分钟（大于常见反代连接池超时）；
  - `stripHopByHopHeaders` 显式剥离 `connection`、`keep-alive`、`transfer-encoding`，避免 Node HTTP 层与反代产生连接生命周期错判。
- **Host 头防护**：`src/config.ts` 自动将裸 IPv6 地址（如 `::1`）归一化为带方括号格式 `[::1]`，与 `URL.hostname` 及 SDK `validateHostHeader` 完全一致。
- **大体积请求与 JSON-RPC 兜底**：`/mcp` 显式挂载 `express.json({ limit: config.maxBodyBytes })`（默认 8 MiB），并配合 4 参数 Express 错误中间件，确保语法错误（`400 / -32700`）、体积超限（`413 / -32600`）与未捕获异常（`500 / -32603`）均输出合法 JSON-RPC 2.0 响应体，绝不返回 HTML 错误页。

---

## 3. OAuth 2.1 安全基线（`src/http/oauth.ts`、`src/db.ts`）

`gemspace` 自包含实现单用户 OAuth 2.1，不依赖外部身份提供者：

1. **`redirect_uri` 协议与主机校验**：
   - 非 loopback 主机必须使用 `https:` 且位于 `oauth.allowedRedirectHosts` 白名单内；
   - loopback 主机（`localhost`、`127.0.0.1`、`[::1]`）仅允许 `http:` 或 `https:`，遵循 RFC 8252 §7.3 允许端口浮动；
   - 一律拒绝含 `username`、`password` 或 `#fragment` 的 URI。
2. **`/authorize` 防点击劫持与防爆破**：
   - 响应强制附带 `X-Frame-Options: DENY`、`Content-Security-Policy`（含 `default-src 'none'`、`frame-ancestors 'none'`、`base-uri 'none'`，刻意不设 `form-action` 以避免 Chromium 拦截 OAuth 回调链的二次 302 跳转）、`Referrer-Policy: same-origin`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；
   - `POST /authorize` 强制执行 `isSameOriginRequest` 同源校验（当配置为公网 HTTPS 时拒绝明文 `http:` Origin）；
   - 按客户端 IP 启用滑动窗口失败锁定（15 分钟内累计 10 次错误口令返回 `429`）；限流器满键时按最近活跃 LRU 逐出（触碰过的键自动续期到 MRU 端，地址洪泛无法重置他人的锁定计数器）。
3. **客户端认证与密钥存储**：
   - 严格校验注册时声明的 `token_endpoint_auth_method`（`none` / `client_secret_post` / `client_secret_basic`）；
   - 安全解析 HTTP Basic 头（捕获 `decodeURIComponent` 异常并拒绝无 `:` 分隔或非法 Base64，统一返回 `401 invalid_client`）；
   - `client_secret` 仅在 `/register` 响应返回一次性明文，SQLite 中仅持久化 SHA-256 哈希（`client_secret_hash`）。
4. **令牌生命周期与 RFC 9728 发现**：
   - 支持带可选宽限期（`refreshTokenGraceSeconds`）的原子 Refresh Token 轮换；
   - `revokeTokenForClient` 严格按 `client_id` 归属约束删除（RFC 7009 §2.1）；
   - `oauth_clients` 直查 SQLite（吊销即时生效，无陈旧缓存）+ `maxRegisteredClients` 上限（满载时自动淘汰无活跃令牌的空闲客户端）+ 节流清理过期令牌；
   - 所有端点 URL 与 Protected Resource Metadata 均保留 `publicBaseUrl` 子路径前缀；
   - `requireBearerAuth` 统一校验令牌有效性、过期时间（`expiresAt <= now`）、RFC 8707 `resource` 归属与 scope，401/403 响应均携带符合 RFC 9728 的 `WWW-Authenticate` 头。
5. **限流与授权码池反 DoS**：
   - `pendingCodes` 达上限（256）时拒绝新请求（`429`），不逐出他人在途的授权码（防止跨用户 DoS）；
   - `/token` 与 `/revoke` 共享按 IP 的滑动窗口限流（15 分钟 60 次），`/register` 独立限 1 小时 20 次；
   - DCR 与发现端点 CORS 反射请求方 Origin（`Vary: Origin`，永不携带 credentials），非浏览器 MCP 客户端无需 CORS。

---

## 4. 工作区安全与受管 Git Worktree（`src/workspace/`）

- **路径 containment（`roots.ts`）**：
  - 拒绝空字节路径；
  - `canonicalizePath` 从目标路径逐级向上寻找已存在的父目录做 `realpath`，同时用 `lstat` 阻断任意悬空符号链接，防止写入尚未存在的文件时借符号链接逃逸到工作区之外。
- **会话管理与并发去重（`registry.ts`）**：
  - `checkout` 模式按 `canonicalRoot` 幂等复用活跃会话，并通过 `pendingCheckoutOpens` Map 合并并发打开请求，避免重复建库记录；
  - `worktree` 模式每次调用生成独立 `workspace_id` 与隔离目录，双校验 `sourceRoot ∈ allowedRoots` 且 `canonicalRoot ∈ worktreeRoot`。
- **受管 Worktree 生命周期（`git-worktrees.ts`）**：
  - 校验 `base_ref` 与 `branch` 不以 `-` 开头且不含换行/空字节；
  - 支持 detached HEAD 或创建新分支，检测源仓库 `dirtySource` 状态；
  - 提供 `removeManagedWorktree`（仅允许删除严格位于 `worktreeRoot` 内的目录）与 `pruneOrphanedManagedWorktrees`。
- **清理所有权防护**：
  - `worktreeRoot` 首次使用时写入 `.gemspace-managed` 所有权标记；已存在目录仅在内容全部为受管 worktree（`<repo>-ws_<hex>` 命名 + `.git` 指针指向 `worktrees` 元数据目录）时才被收养标记，否则拒绝并报错，避免误配的 `worktreeRoot` 被标记、`chmod` 或清理；
  - 孤儿清理只删除携带受管签名的候选目录，外源目录一律跳过并计入 `skippedForeignWorktrees`；
  - 过期 worktree 强删前运行 `git status --porcelain` 脏检查，未提交改动默认保留（`maintenance.dirtyStalePolicy`），并跳过有活跃进程/子代理的会话；
  - `gemspace cleanup` 检测到同 host:port 的存活服务时拒绝 destructive worktree 清理（`--force` 覆盖）。
- **指令文件防护**：根级 `AGENTS.md`/`CLAUDE.md` 与嵌套指令文件发现一律拒绝符号链接，跳过项在 `open_workspace` 返回中显式上报（`skipped_instruction_files`），防止不可信仓库将本机任意文件注入模型上下文。
- **冷启动紧凑快照（`snapshot.ts`）**：`open_workspace` 以 400ms 超时、fail-open 策略并行采集硬化只读 Git 摘要（分支、暂存/未暂存/未跟踪计数、近 3 条提交）与根目录 manifest/scripts 摘要，总输出严格限制在 `≤1.5 KB`。

---

## 5. 工具层与进程运行时（`src/tools/`、`src/runtime/process-sessions.ts`）

- **工具面裁剪与 Schema 体积门禁（`index.ts`、`mcp.ts`）**：`gemspace init` 默认生成 `toolProfile="compact"` 与 `agentd.enabled=false`，仅注册 8 个高频无重叠批处理工具（`tools/list` 总计 `~23.7 KiB`，单测门禁 `<= 27.5 KiB`）；为兼容 Gemini Function Calling，互斥参数均采用平铺可选字段 + 运行时 `ProtocolError(InvalidParams)` 校验，避免顶层 `oneOf`/`anyOf`。
- **UTF-8 安全输出预算、水满分配与终端清洗（`budget.ts`）**：`sliceUtf8Start` / `sliceUtf8End` 在截断时沿 UTF-8 续字节（`10xxxxxx`）对齐码点边界，同时被工具输出和 `ProcessSessionManager` 环形/快照/重读切片复用，保证多字节字符不产生 `\uFFFD`；`allocateWaterFillingBudgets` 在 `batch_search`、`read_files` 与 `exec_run` 批处理步骤间按实际长度水满分配配额；`normalizeTerminalOutput` 剥离 ANSI CSI/OSC 转义码并折叠 `\r` 进度条覆写帧。
- **批量读取与大文件大纲（`fs.ts`、`outline.ts`）**：`read_files` 默认读取 `700` 行，采用水满预算分配；`mode="lines"` 触发字节预算时按完整行边界前缀截断并精确回填 `end_line` 与 `next_offset`（单超长行安全回退 UTF-8 前缀截断），避免挖空文件中段丢失续读游标；`mode="outline"` 调用零依赖词法/缩进扫描器提取 TS/JS、Go、Python、Rust、Markdown 的符号与 `[start_line, end_line]` 范围。
- **原子文件写入与多文件批量提交（`fs.ts`）**：`write_file`、`edit_file` 与 `apply_edits` 均通过同目录临时文件 + `rename` 完成原子替换并保留原文件 POSIX 权限；`edit_file` 与 `apply_edits` 校验非二进制与 2 MiB 上限、兼容并保留 CRLF/LF、在未命中时返回最接近漂移行片段，并在检测到误粘贴行号前缀且剥离后实测命中源文件时返回明确去前缀提示（不做静默改写）；`apply_edits` 默认先全量内存校验再落盘，支持 `best_effort` 与可选内联 `verify`（失败截断文本头附带 `session_id` 供 `exec_poll` 重读）。
- **双引擎与并发混合搜索（`search.ts`）**：`grep` 优先调用 `rg --json`（支持 `content` / `files_with_matches` / `count`），动态复用 `DEFAULT_IGNORED_DIRS` 与 `glob`/Node 降级引擎保持一致；相邻匹配共享滑动 `before`/`after` 上下文窗口，达 `maxMatches` 后立刻短路停流；`batch_search` 并发执行 1～15 条 `grep`/`glob`/只读 `git` 子查询并共享水满预算，单条查询时自动放宽上限对齐独立 `glob`/`grep`。
- **异步进程会话、同进程批处理与归档重读（`process-sessions.ts`、`exec.ts`）**：
  - 在 POSIX 平台以 `detached: true` 启动子进程形成独立进程组，在子进程 `exit` 时即标记结束，`exec_kill` 和优雅停机时向 `-pid` 发送 `SIGTERM` 并在 1.5s 后升级 `SIGKILL`；单会话未读缓冲上限 512 KiB，并发活跃会话上限 16；
  - `exec_run` 支持 `cmds[]`（最多 20 条，Unix 专属）：以纯 POSIX sh 包装（`exec 2>&1` 保证 stdout/stderr 严格因果序、每步前后换行防 `#` 注释或无尾随换行粘连、退出码取首个非 0 值），并在 `ProcessSessionManager` 原始流层用 `StringDecoder` 增量剥离随机 hex delimiter（避免截断或异步 `exec_poll` 泄漏内部 marker，提前 `exit` 后剩余项标为 `skipped`）；
  - 会话退出后在 `COMPLETED_SESSION_TTL_MS`（5 分钟）内冻结经 `normalizeTerminalOutput` 清洗的 UTF-8 归档（单会话上限 `256 KiB`，全局最多 `32` 个 / `8 MiB` LRU 淘汰，`close_workspace` 时立即清理），供 `exec_poll(offset_bytes | tail_bytes)` 无副作用重读；`exec_run`/`exec_poll` 支持 `compact: true` 折叠退出码 0 输出。

---

## 6. `devspace-agentd` Protocol v9 桥接（`src/runtime/agentd-client.ts`，已暂停开发）

> 该桥接模块已暂停功能扩展，`gemspace init` 与 `config.example.json` 默认设 `agentd.enabled = false`；既有实现与回归测试继续保留以支持显式开启。

- **通信模型**：单请求单连接 NDJSON over Unix Socket（`~/.local/share/devspace/agentd.sock`），单条请求上限 `512 KiB`，客户端单条响应上限 `4 MiB`。
- **鉴权与版本**：每条请求携带 `protocolVersion: 9`、`requestId`（响应强校验匹配）与 64 位十六进制 `authToken`（读取自 `0o600` 权限的 `agentd.secret`）。
- **无感预热**：通过无参 `daemon.status` 探测存活（避免 `hello` 的 `configRevision` 跨仓库漂移导致误杀空闲 daemon）；未运行时以 `detached: true` + `DEVSPACE_AGENTD_IDLE_TIMEOUT_MS=300000` 自动拉起，并发调用自动去重；绑定 `child.once("error")` 确保缺失二进制时快速失败且不崩主进程。
- **超时与取消**：`agent.wait` 的传输层超时自动设为 `timeoutMs + min(requestTimeoutMs, 5_000)ms`，避免异常卡死拖满 30s 余量；透传 MCP `ctx.mcpReq.signal`，请求取消时立即销毁 socket 以触发 daemon 侧 `AbortController` 终止等待。
- **Worktree × Subagent 边界**：禁止在 `mode="worktree"` 工作区上嵌套传 `subagent_start(worktree: true)`；若 `devspace-agentd` 因 `worktreeRoot` 不在自身 `allowedRoots` 内返回 `WORKSPACE_NOT_ALLOWED`，工具会附带明确配置修复指引。

---

## 7. 本地只读观测控制台与活动历史（`src/http/dashboard.ts`、`src/runtime/activity-log.ts`）

- **零构建链单页控制台（`/ui`）**：服务端直接输出静态 HTML、CSS 与 ES Module JS，全路径强制 `GET`/`HEAD` 只读、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store` 与严格 CSP（无 `'unsafe-inline'`）。
- **本机直连守卫**：复用 `isDirectLoopbackRequest` 并校验 `Host` 为 loopback（`127.0.0.1`、`localhost`、`[::1]`），拒绝携带 `x-forwarded-for`、`forwarded`、`cf-connecting-ip`、`cf-ray`、`x-real-ip`、`via` 等代理/隧道头的请求，返回 `403`。
- **活动日志与 SQLite 持久化（`ActivityLog` + `activity_events`）**：通过 `registerLogObserver` 订阅经 `redactValue` 脱敏的日志事件，写入 SQLite `activity_events` 表、维护内存环形缓冲区并通过 `GET /ui/api/events` SSE 广播，同时过滤 `/ui` 与 `/healthz` 自采噪音；由 `MaintenanceScheduler` 在后台巡检中按条数上限（`5000` 条）与天数（`30` 天）自动裁剪。

---

## 8. 威胁模型与边界声明

本节明确"边界防什么、不防什么"，供部署者评估风险与第三方审查者校准预期。

- **对调用方的定位：持有 owner 授权即等同本机全权。** OAuth 2.1 流程（PKCE、DCR、RFC 8707、锁定与限流）解决的是"谁能连上来"，不是"连上来的人能做什么"。任何完成 `/authorize` 的客户端（即知道 owner token 的调用方）通过 `exec_run` 都可以：以服务进程的全部环境变量（含 `GEMSPACE_*` 等前缀的变量、登录 shell 加载的 profile）执行任意命令、直接读取 `auth.json` 与 `state.sqlite`、越出 `allowedRoots` 访问任意本机路径。
- **因此 `allowedRoots`、只读 git 白名单、`write_file`/`edit_file` 的路径校验不是针对调用方的安全边界**：它们防止的是模型误操作（读错/写错目录）与不可信仓库内容的越权注入；对持令牌的调用方不具有约束力（属既定设计边界）。同理，`batch_search` 保留的 `--textconv`（按仓库 `.gitattributes` 配置执行过滤命令）与 agentd `full_access` subagent 属同一威胁层——外防"仓库"，内不防"调用方"。
- **不可信仓库防护**：根级 `AGENTS.md`/`CLAUDE.md` 与嵌套指令文件发现均拒绝符号链接（防内容外泄进模型上下文）；深链文档发现与 grep/glob 均跳过符号链接；stale/orphan worktree 清理只认定 `.gemspace-managed` 标记下带受管签名（`-ws_<hex>` 命名 + gitdir 指针）的目录，含未提交改动的过期 worktree 默认保留（`maintenance.dirtyStalePolicy`）。
- **反代/隧道前提**：`trustProxy != false` 时按 `X-Forwarded-For` 统计 OAuth 锁定与限流键，该头仅应来自可信的反向代理（cloudflared 直连本机回环时成立）；将 origin 暴露到不可信网络并伪造代理头可绕过按 IP 的锁定。OAuth API 与 MCP 端点不使用 cookie/credentials（CORS 仅反射 Origin），不携带浏览器凭据面。
- **已知设计权衡（诚实披露）**：`state.sqlite` 为明文本地库（`0600`）；activity log 对未认证请求全量落库（Host 校验失败也记 warn）；`exec_run` 子进程最长生存期不设硬上限（systemd `KillMode=control-group` 部署下由 cgroup 收敛）。
