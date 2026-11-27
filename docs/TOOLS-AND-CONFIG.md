# GemSpace 工具契约与配置参考

---

## 1. MCP 工具详细规范（核心 8 / 13 个 + 可选 6 个 Subagent）

所有工具在返回文本 `content` 的同时均提供结构化 `structuredContent`，并受 `server.outputBudgetBytes`（默认 `32768` 字节）保护。`gemspace init` 与 `config.example.json` 默认写入 `server.toolProfile = "compact"` 且 `agentd.enabled = false`，仅暴露 8 个核心批处理工具（`open_workspace`、`close_workspace`、`batch_search`、`read_files`、`apply_edits`、`exec_run`、`exec_poll`、`exec_kill`），省略 `glob`、`grep`、`git_status`、`write_file`、`edit_file`（`full` 档位全量暴露 13 个核心工具；开启 `agentd.enabled = true` 时额外叠加 6 个 `subagent_*`）。

### 1.1 工作区管理

#### `open_workspace`
- **副作用注解**：`readOnlyHint: false`, `idempotentHint: true`
- **入参**：
  - `path`（string，必填）：位于 `allowedRoots` 内的绝对路径或 `~/` 开头路径。
  - `mode`（`"checkout" | "worktree"`，可选，默认 `"checkout"`）：`checkout` 同路径幂等复用；`worktree` 创建全新受管隔离 Git Worktree。
  - `base_ref`（string，可选，默认 `"HEAD"`）：仅 `worktree` 模式有效，指定基准提交/标签/分支。
  - `branch`（string，可选）：仅 `worktree` 模式有效，创建新分支名；省略则以 detached HEAD 检出。
- **返回**：`workspace_id`、`root`、`mode`、`reused`、`source_root?`、`worktree?`、`top_level_entries[]`、`agents_files[]`（根目录 `AGENTS.md`/`CLAUDE.md` 全文）、`skipped_instruction_files?`（因安全策略跳过的符号链接指令文件名）、`available_agents_files[]`（嵌套目录指令文件路径列表）、`snapshot?`（`≤1.5 KB` 紧凑项目/Git 快照，含分支、脏文件数、近 3 条提交与 manifest/scripts 摘要）。
- **说明**：根目录 `AGENTS.md`/`CLAUDE.md` 若为符号链接则拒绝加载并计入 `skipped_instruction_files`（嵌套发现同样跳过），防止不可信仓库将本机任意文件（如凭据）注入模型上下文；grounded on `.git` 指针目录同样不跟随符号链接。

#### `close_workspace`
- **副作用注解**：`readOnlyHint: false`, `destructiveHint: true`
- **入参**：
  - `workspace_id`（string，必填）：活跃工作区 ID。
  - `remove_worktree`（boolean，可选，默认 `true`）：关闭 `mode="worktree"` 工作区时是否同步移除受管 Git Worktree 目录。
  - `force`（boolean，可选，默认 `false`）：当工作区存在运行中的后台 `exec` 进程或活跃 subagent 时，默认拒绝关闭并列出活跃 ID；传 `force: true` 时先向关联进程组/子代理发送终止信号，并强制清理脏 Worktree。
- **返回**：`workspace_id`、`root`、`mode`、`worktree_removed`、`terminated_sessions[]`、`stopped_subagents?`。

---

### 1.2 只读探查（`readOnlyHint: true`）

#### `glob`
- **入参**：`workspace_id`、`pattern`（如 `**/*.ts`，容错自动兼容 `a|b` 管道写法）、`dir?`、`sort_by?`（`"path" | "mtime"`，默认 `"path"`）、`max_results?`（默认 `200`，上限 `1000`）。
- **返回**：`matches[]`（工作区相对 POSIX 路径）、`total`、`truncated`。
- **说明**：自动跳过符号链接与 `.git`、`node_modules`、`dist`、`build`、`.next`、`.turbo`、`.cache`、`coverage`、`__pycache__`、`.venv`、`venv`、`target`。

#### `grep`
- **入参**：`workspace_id`、`pattern`、`path?`、`glob?`、`literal?`（默认 `false`）、`output_mode?`（`"content" | "files_with_matches" | "count"`，默认 `"content"`）、`context_lines?`（`0..5`，仅 `content` 模式）、`max_matches?`（默认 `80`，上限 `500`）。
- **返回**：`output_mode`、`matches: [{ path, line, text, before?, after? }]`、`files?`、`counts?: [{ path, count }]`、`truncated`、`engine`（`"rg" | "node"`）。
- **说明**：优先调用 `rg`（15s 超时），无 `rg` 时无缝降级 Node 扫描，两引擎忽略目录与上下文行语义一致。

#### `batch_search`
- **入参**：`workspace_id`、`queries[]`（1～15 条混合只读查询，每条 `type: "grep" | "glob" | "git"` 及对应参数；多条查询单子项 `max_results` 上限 `200`，仅传 1 条查询时自动放宽至独立 `glob`（`1000`，默认 `200`）/ `grep`（`500`，默认 `80`）上限）、`max_output_bytes?`（`1024..65536`）。
- **返回**：`total_queries`、`succeeded`、`failed`、`budget_truncated`、`results: [{ index, type, pattern, ok, summary, truncated, error? }]`。
- **说明**：并发执行多条 `grep`/`glob`/只读 `git` 子查询，单条失败隔离不影响其余结果，共享水满输出预算；`git` 子查询严格校验只读子命令与安全参数。

#### `read_files`
- **入参**：`workspace_id`、`files: [{ path, mode?, offset?, limit? }]`（1～16 项）：
  - `mode`（`"lines" | "outline"`，可选，默认 `"lines"`）：`lines` 返回带行号源码；`outline` 使用零依赖多语言大纲提取器（`src/tools/outline.ts`，支持 TS/JS、Go、Python、Rust、Markdown）返回紧凑符号与 `[start_line, end_line]` 范围。
  - `offset`（可选，1-indexed）：`lines` 模式下为起始行号，`outline` 模式下为起始符号序号。
  - `limit`（可选，默认 `700`，上限 `2000`）：`lines` 模式下为最大行数，`outline` 模式下为最大符号数。
- **返回**：`files: [{ path, mode?, language?, symbols?, total_symbols?, content?, start_line?, end_line?, total_lines?, truncated, next_offset?, error? }]`、`budget_truncated`。
- **说明**：采用水满预算分配（短文件不挤占大文件配额）；`lines` 模式触发字节预算时按完整行边界前缀截断，精确回填 `end_line` 与 `next_offset`（不再挖空文件中段）；单文件错误局部隔离不影响同批其余文件；`offset` 越界返回空结果且 `truncated: false`；尾随单个换行不虚增 `total_lines`。

#### `git_status`
- **入参**：`workspace_id`、`path?`、`stat_only?`、`include_diff?`（默认 `true`）、`max_diff_bytes?`（默认 `16384`，范围 `1024..65536`）。
- **返回**：`is_git_repo`、`branch?`、`ahead?`、`behind?`、`staged[]`、`unstaged[]`、`untracked[]`、`diff_stat`、`diff?`、`diff_truncated`。
- **说明**：统一注入硬化只读参数（`--no-optional-locks -c core.fsmonitor=false -c gpg.program=false -c gpg.openpgp.program=false -c gpg.ssh.program=false -c gpg.x509.program=false --no-pager -c core.quotePath=false`），防锁冲突与慢钩子干扰，正确输出中文与空格路径；无 `HEAD` 的新建仓库合并 `--cached` 与工作区 diff。

---

### 1.3 代码写入与编辑（`readOnlyHint: false`, `destructiveHint: true`）

#### `write_file`
- **入参**：`workspace_id`、`path`、`content`（UTF-8 全文）。
- **返回**：`path`、`bytes_written`、`created`。
- **说明**：自动创建缺失父目录，建目录后二次校验 canonical 路径安全，采用同目录临时文件 + `rename` 原子落盘并保留原文件权限。

#### `edit_file`
- **入参**：`workspace_id`、`path`、`edits: [{ old_text, new_text, start_line?, end_line?, replace_all? }]`（至少 1 项；`start_line`/`end_line` 为可选 1-indexed 闭区间行号范围；`replace_all` 可替换范围内全部命中）、`dry_run?`。
- **返回**：`path`、`applied`、`additions`、`removals`、`diff_preview`（上限 12 KiB）。
- **说明**：自动兼容并保留原文件 CRLF/LF 换行符；`old_text` 未命中时返回最接近漂移行片段辅助单轮自愈（若检测到误粘贴 `read_files` 行号前缀且剥离后实测命中源文件，给出明确去前缀提示而不做静默改写），多处命中（未开启 `replace_all`）时列出全部命中行号；校验通过后原子替换落盘，拒绝目录、二进制文件与超过 2 MiB 的文件。

#### `apply_edits`
- **入参**：`workspace_id`、`files: [{ path, edits? | create?, overwrite? }]`（1～50 个文件）、`best_effort?`（默认 `false`，全量原子校验）、`dry_run?`、`verify?`（落盘后可选执行的单次校验命令）、`verify_cwd?`、`verify_yield_ms?`（默认 `30000`，上限 `55000`）。
- **返回**：`dry_run`、`best_effort`、`applied_count`、`failed_count`、`total_additions`、`total_removals`、`files[]`、`verify?`（含 `session_id` 与 `abnormal_exit?`；失败且输出截断时文本头同步附带 `session_id`，可通过 `exec_poll(offset_bytes/tail_bytes)` 无副作用重读完整报错）、`verify_error?`（`verify` 启动失败时保留已落盘文件结果并回报启动错误）。
- **说明**：默认两阶段执行——先全量内存校验所有文件（任意校验失败则 0 文件落盘），再逐文件通过临时文件 + `rename` 原子替换；开启 `best_effort: true` 时跳过校验失败项、提交通过项，并为失败文件返回漂移行上下文。

---

### 1.4 异步命令执行

#### `exec_run`
- **入参**：`workspace_id`、`command?`（单条命令）或 `cmds?`（1～20 条同进程顺序命令，与 `command` 二选一互斥，保留 `cd`/环境变量且单条非 0 不短路，仅限 Unix shell）、`cwd?`、`yield_ms?`（默认 `40000`，上限 `55000`）、`max_output_bytes?`（默认 `24576`，上限 `262144`）、`compact?`（boolean，可选，默认 `false`）。
- **返回**：`session_id`、`running`、`exit_code?`、`signal?`、`abnormal_exit?`、`output`、`output_truncated`、`wall_time_ms`、`collapsed?`、`original_output_lines?`、`original_output_bytes?`、`total_output_bytes?`、`dropped_prefix_bytes?`、`steps?`（`cmds` 模式下每步独立 `index`/`command`/`status`/`exit_code?`/`output?`/`output_truncated?`）。
- **说明**：子进程注入 `GEMSPACE_WORKSPACE_ID` 与 `GEMSPACE_WORKSPACE_ROOT`，输出自动清洗 ANSI 转义码与 `\r` 覆写进度条；`cmds` 模式的内部 delimiter 在 `ProcessSessionManager` 原始流层解析剥离（总退出码取首个非 0 值，提前 `exit` 后未执行项标记为 `skipped`）。超出 `yield_ms` 仍在运行时返回 `running: true` 与 `session_id`。开启 `compact: true` 且全部以退出码 `0` 正常结束时，文本响应折叠为单行 `PASS` 摘要并置空 `output`；运行中或非 `0` 退出时不折叠，`cmds` 模式下保留失败步完整有界输出、通过步仅保留状态行。进程退出后在 TTL 内保留清洗后的有界归档供 `exec_poll` 无副作用重读。
- **日志**：`logging.toolCalls` 开启时记录 `tool_call` 事件（自动关联同请求 `requestId`），字段含 `workspaceId`、`sessionId`、`running`、`batchCmdCount?`、`compact?`、`collapsed?`、`outputTruncated`、`responseBytes`、`exitCode?`、`signal?`、`abnormalExit?`、`success`、`durationMs`。`success` 仅在进程仍在运行或以退出码 `0` 结束时为 `true`，非 `0` 退出或被信号终止（此时只有 `signal`、没有 `exitCode`）时为 `false`；spawn/kill 异常时以 `warn` 级别记录并附带 `abnormalExit` 与脱敏 `commandPreview`；工具调用本身出错时记录 `warn` 级别、`success: false` 与 `error`，`exec_run` 的出错日志不含 `sessionId`。`logging.shellCommands` 开启时，成功与失败日志都附带脱敏后的 `commandPreview`。

#### `exec_poll`
- **入参**：`workspace_id`、`session_id`、`stdin?`（传 `\u0003` 发送 `SIGINT`，与重读参数互斥）、`yield_ms?`（默认 `40000`，带 `stdin` 时默认 `500`，上限 `55000`）、`max_output_bytes?`、`offset_bytes?`（已退出会话只读重读起始字节偏移，与 `tail_bytes`/`stdin` 互斥）、`tail_bytes?`（已退出会话只读重读末尾 N 字节，与 `offset_bytes`/`stdin` 互斥）、`compact?`（boolean，可选，默认 `false`；重读模式下不折叠）。
- **返回**：增量输出或已退出会话只读重读快照（重读时附带 `replayed: true`、`total_output_bytes`、`output_offset_bytes`、`output_end_bytes`、`dropped_prefix_bytes?`）。
- **日志**：字段与 `success` 判定规则同 `exec_run`（含 `replayed?` 与 spawn/kill 异常的 `warn` 级别记录），但不记录 `commandPreview`。

#### `exec_kill`
- **入参**：`workspace_id`、`session_id`、`signal?`（`"SIGTERM" | "SIGINT" | "SIGKILL"`，默认 `"SIGTERM"`）。
- **返回**：`session_id`、`terminated`、`already_exited`、`unconfirmed_descendants`。

---

### 1.5 多 Agent 协同（`devspace-agentd` Protocol v9，已暂停开发）

仅在 `agentd.enabled === true`（`gemspace init` 与 `config.example.json` 默认关闭，Schema 默认 `true` 保持存量兼容）时注册以下 6 个工具：

#### `subagent_start`
- **入参**：
  - `workspace_id`（必填）、`target`（必填，如 `codex`、`claude`、`gemini` 或 profile 名）、`prompt`（必填）；
  - `worktree`（`boolean`，仅在 `checkout` 工作区有效；已是 worktree 工作区时传 `true`/`worktree_branch` 会返回 `-32602`）；
  - `worktree_branch?`（`worktree=true` 时可选的新分支名，省略则为 detached HEAD；`worktree=false` 时不得提供）；
  - `write_mode`（`"read_only" | "allowed" | "full_access"`，可选，默认遵循 `agentd.defaultWriteMode`，默认为 `"full_access"` 以兼容 ACP provider）；
  - `model?`、`effort?`。
- **返回**：`action`（`"started"`）、`agent_id`、`status`、`provider`、`profile`、`driver`、`write_mode`、`workspace_root`、`worktree_path?`、`branch?`、`model?`、`effort?`、`latest_turn_id?`。

#### `subagent_continue`
- **入参**：`workspace_id`、`agent_id`（必填，已有子代理 ID）、`prompt`（必填）、`write_mode?`、`model?`、`effort?`。
- **返回**：`action`（`"continued"`）及与 `subagent_start` 相同的代理摘要字段（走 `agent.continue`）。

#### `subagent_wait`
- **入参**：`workspace_id`、`agent_ids[]`（1～16 项）、`timeout_ms?`（默认 `15000`，上限 `20000`）、`include_progress_seq?`（默认 `true`）。
- **返回**：`results: [{ agent_id, status, wait?, response?, error?, turn_id?, worktree?, branch?, latest_seq? }]`、`all_settled`。

#### `subagent_status`
- **入参**：`workspace_id`、`agent_id?`（提供时返回单个代理详情 `agent`；省略时返回 `daemon`、`subagents_enabled?`、`providers[]`、`profiles[]`、`agents[]`）、`limit?`（默认 `50`，上限 `200`）。
- **返回**：省略 `agent_id` 时为 `{ daemon, subagents_enabled?, providers, profiles, agents }`——只读探测 daemon 存活状态且不触发自动拉起，并从 DevSpace 配置与工作区 `.devspace/agents/` 发现可用 provider 与 profile，不泄露 `env` 等敏感字段；提供 `agent_id` 时为 `{ agent }`。

#### `subagent_events`
- **入参**：`workspace_id`、`agent_id`（必填）、`turn_id?`（默认最新 turn）、`after_seq?`（增量游标，返回 `seq > after_seq` 的事件）、`limit?`（默认 `50`，上限 `200`）。
- **返回**：`{ agent_id, turn_id, status, events[], last_seq, truncated }`。

#### `subagent_stop`
- **入参**：`workspace_id`、`agent_id`（必填）。
- **返回**：被停止代理的 `agentSummary`（`agent_id`、`status` 等）。

---

## 2. `config.json` 配置参考

配置文件默认路径为 `~/.config/gemspace/config.json`，鉴权密钥位于 `~/.config/gemspace/auth.json`（格式 `{ "ownerToken": "<>=16 chars>" }`）。

| 配置路径 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `configVersion` | `1` | `1` | Schema 版本号 |
| `server.host` | string | `"127.0.0.1"` | 监听地址 |
| `server.port` | int | `7677` | 监听端口 |
| `server.publicBaseUrl` | string \| null | `null` | 对外公网 HTTPS 基地址（支持子路径）；为 `null` 时按本地 `host:port` 推导 |
| `server.allowedHosts` | string[] | `[]` | 额外允许的 `Host` 头主机名（默认已自动包含 `localhost`、`127.0.0.1`、`[::1]`、`host` 及 `publicBaseUrl` 主机名） |
| `server.trustProxy` | `false \| "loopback" \| 1..10` | `false` | 反向代理信任策略（禁止宽松 `true`）；隧道部署（如 cloudflared）不设为 `"loopback"` 时，所有公网客户端共享同一个源 IP 作为 /authorize 失败锁定与 token/注册限流的计数键，任何人错 10 次密码即可锁死 owner 15 分钟。绑回 127.0.0.1 时该头仅来自代理，可安全信任 |
| `server.maxBodyBytes` | int | `8388608` (8 MiB) | `/mcp` JSON 请求体上限（`64 KiB .. 32 MiB`） |
| `server.outputBudgetBytes` | int | `32768` (32 KiB) | 单次工具文本输出截断预算（`4 KiB .. 256 KiB`） |
| `server.toolProfile` | `"full" \| "compact"` | Schema `"full"`（`gemspace init` 与示例配置默认 `"compact"`） | 工具暴露档位：`compact` 仅暴露 8 个核心批处理工具（推荐）；`full` 注册全部 13 个核心工具 |
| `workspaces.allowedRoots` | string[] | `[]`（空时回落 `cwd`） | 允许打开的工作区根目录白名单 |
| `workspaces.worktreeRoot` | string | `"~/.local/share/gemspace/worktrees"` | 受管 Git Worktree 存放目录；首次使用时写入所有权标记 `.gemspace-managed`，仅当目录不存在或其中只含 gemspace 命名的受管 worktree 时才会被接管，否则拒绝并报错 |
| `storage.stateDir` | string | `"~/.local/share/gemspace"` | SQLite 状态库目录 |
| `logging.level` | enum | `"info"` | `silent \| error \| warn \| info \| debug` |
| `logging.format` | enum | `"json"` | `json \| pretty` |
| `logging.requests` | boolean | `true` | 是否记录 HTTP 访问日志 |
| `logging.toolCalls` | boolean | `true` | 是否记录 MCP 工具调用日志 |
| `logging.shellCommands` | boolean | `false` | 是否在日志中包含脱敏后的 `commandPreview` |
| `oauth.accessTokenTtlSeconds` | int | `3600` | Access Token 有效期（秒） |
| `oauth.refreshTokenTtlSeconds` | int | `2592000` (30天) | Refresh Token 有效期（秒） |
| `oauth.refreshTokenGraceSeconds` | int (`0..600`) | `30` | Refresh 轮换重试宽限期（秒）；`0` 表示消费即失效 |
| `oauth.scopes` | string[] | `["gemspace"]` | 支持的 OAuth scope 列表 |
| `oauth.allowedResourceUrls` | string[] | `[]` | 额外允许的精确 RFC 8707 Resource URL（须为 HTTPS 或 loopback HTTP） |
| `oauth.allowedRedirectHosts` | string[] | `["oauth-redirect.googleusercontent.com", "oauth-redirect-sandbox.googleusercontent.com", "oauth-redirect-test.googleusercontent.com", "gemini.google.com", "localhost", "127.0.0.1", "[::1]"]` | 允许动态注册的 OAuth 回调域名白名单 |
| `oauth.maxRegisteredClients` | int (`1..2048`) | `128` | 动态客户端表上限，满载时淘汰无活跃令牌的空闲客户端 |
| `agentd.enabled` | boolean | Schema `true`（`gemspace init` 与示例配置默认 `false`） | 是否启用 `subagent_*` 工具与 `agentd` 桥接（subagent 部分已暂停开发，新初始化默认关闭，可用 `gemspace init --enable-agentd` 开启） |
| `agentd.stateDir` | string | `"~/.local/share/devspace"` | `devspace-agentd` 状态目录（含 `agentd.sock` 与 `agentd.secret`） |
| `agentd.configDir` | string \| null | `null` | 拉起 `devspace-agentd` 时传入的 `DEVSPACE_CONFIG_DIR` |
| `agentd.command` | string \| null | `null` | 显式指定 `devspace-agentd` 可执行路径（留空时自动搜索 `~/.local/bin/devspace-agentd` 与 `PATH`） |
| `agentd.defaultWriteMode` | enum | `"full_access"` | `subagent_start` 省略 `write_mode` 时的默认写入权限（`read_only \| allowed \| full_access`） |
| `agentd.idleTimeoutMs` | int | `300000` (5分钟) | 自动拉起 `devspace-agentd` 时设置的空闲驻留时间 |
| `agentd.startupTimeoutMs` | int | `15000` | 等待 `devspace-agentd` 就绪的超时时间 |
| `agentd.requestTimeoutMs` | int | `30000` | 单次 `agentd` RPC 请求超时时间 |
| `maintenance.enabled` | boolean | `true` | 是否开启后台定时清理调度器 |
| `maintenance.cleanupIntervalSeconds` | int (`30..86400`) | `900` (15分钟) | 后台定时巡检清理间隔（秒）；孤儿清理只删除名字匹配 `<repo>-ws_<hex>` 且 `.git` 指向某个 `worktrees` 元数据目录的受管 worktree，其余子目录一律跳过 |
| `maintenance.staleWorktreeTtlHours` | int (`0..8760`) | `24` | 受管 Worktree 闲置自动关闭回收阈值（小时，`0` 表示关闭）；未提交改动受 `dirtyStalePolicy` 保护不会随时间流失 |
| `maintenance.dirtyStalePolicy` | `"skip" \| "force"` | `"skip"` | 过期 worktree 含未提交改动时的处置：`skip`（默认）保留并计入 `skippedDirtyWorktrees`，`force` 才会强删；CLI 可用 `--force-dirty` 覆盖 |
| `maintenance.pruneOnStartup` | boolean | `true` | 服务启动后是否延迟 2s 自动执行一次清理巡检 |

---

## 3. 环境变量

| 环境变量 | 作用 |
|---|---|
| `GEMSPACE_CONFIG_DIR` | 覆盖配置目录（高于 `XDG_CONFIG_HOME/gemspace` 与 `~/.config/gemspace`） |
| `GEMSPACE_STATE_DIR` | 覆盖状态目录（高于 `config.json` 的 `storage.stateDir` 与 `XDG_DATA_HOME/gemspace`） |
| `GEMSPACE_OAUTH_OWNER_TOKEN` | 覆盖 `auth.json` 中的 `ownerToken`（长度须 `>= 16`） |
| `GEMSPACE_TOOL_PROFILE` | 覆盖 `server.toolProfile`（`full` 或 `compact`） |
| `DEVSPACE_STATE_DIR` | 覆盖 `agentd.stateDir` |
| `DEVSPACE_CONFIG_DIR` | 覆盖 `agentd.configDir` |

---

## 4. 常见故障排查

- **`401 Unauthorized` 且更换域名后无法访问**：确认 `server.publicBaseUrl` 已更新为新隧道域名（或将旧/别名地址加入 `oauth.allowedResourceUrls`），重启服务后在 MCP 宿主端重新触发 OAuth 授权。
- **`403 Invalid Host`**：将实际访问的 `Host` 域名加入 `server.allowedHosts`；若使用 IPv6 loopback，配置 `::1` 或 `[::1]` 均可（启动时会自动归一化为 `[::1]`）。
- **`[WORKSPACE_NOT_ALLOWED]`（在 Worktree 工作区调用 `subagent_start`）**：`gemspace` 默认的 `workspaces.worktreeRoot` 在 `~/.local/share/gemspace/worktrees`，可能不在 `devspace-agentd` 的 `allowedRoots` 中。解决方法：将 `workspaces.worktreeRoot` 改配到 `allowedRoots` 内部（例如 `~/Work/.gemspace-worktrees`），或在 `devspace` 配置中放行该目录，或直接在 `checkout` 工作区中调用 `subagent_start(worktree: true)`。
- **`[DAEMON_STARTUP_FAILURE]`**：运行 `gemspace doctor` 检查 `devspace_agentd` 项；如 `devspace-agentd` 不在默认路径，可在 `config.json` 中显式配置 `agentd.command`。
- **`[DAEMON_PROTOCOL_MISMATCH]`**：当前 `gemspace` 对接 `devspace-agentd` Protocol v9；若升级了上游 `devspace` 导致协议号变化，需同步更新 `src/runtime/agentd-client.ts`。
- **远程 MCP 工具调用单次往返延迟偏高（~1s 以上，但本地执行仅数十毫秒）**：
  - **排查方式**：在本机执行 `getent hosts region1.v2.argotunnel.com` 与 `ss -tnup | grep cloudflared`。若解析结果为 FakeIP 网段（`198.18.0.0/15`）或 `:7844` 远端连接指向 `198.18.x.x`，说明 `cloudflared` 隧道流量被本机或旁路由/网关（如 `sing-box`）的透明代理劫持绕行。
  - **解决步骤（以 `sing-box` FakeIP 环境为例）**：
    1. **DNS 规则置顶直连**：在 `dns.rules` 中将 `argotunnel.com`、`cftunnel.com` 置于 `fakeip` 规则之前，指向直连 DNS（如 `223.5.5.5`；`sing-box` ≤ 1.11 需同时为该 DNS 服务器配置 `"detour": "direct"`），确保解析出 Cloudflare 真实边缘 IP（如 `198.41.192.0/24`、`198.41.200.0/24`）。
    2. **路由规则置顶直连**：在 `route.rules` 最顶部增加 `domain_suffix: ["argotunnel.com", "cftunnel.com"]` + `port: [7844]` → `"outbound": "direct"`（若 `sing-box` 运行在本机，也可直接匹配 `process_name: ["cloudflared"]`；若运行在网关/旁路由，需确保入站开启 `sniff` 嗅探）。
    3. **刷新缓存并重连隧道**：重载 `sing-box` 后执行 `sudo resolvectl flush-caches && pkill -HUP cloudflared`，确认 `ss -tnup | grep cloudflared` 已直连至 `198.41.192.x:7844` / `198.41.200.x:7844`。若直连时运营商对 UDP `7844`（QUIC）存在 QoS 限速，可在 `cloudflared` 启动命令中追加 `--protocol http2` 强制走 TCP。

---

## 5. 本地只读观测控制台接口（`/ui`）

- **访问限制**：仅允许本机直连（`127.0.0.1` / `::1`）且不带反代/隧道请求头、仅允许 `GET` / `HEAD`；非本机或代理头返回 `403`，非读方法返回 `405`。
- **页面与只读接口**：
  - `GET /ui`、`/ui/app.css`、`/ui/app.js`：状态（Status）、动态（Live Activity）与历史（History）三视图单页界面。
  - `GET /ui/api/overview`：返回服务配置摘要、统计计数、最近维护巡检、活跃工作区、后台进程会话、OAuth 客户端/Token 摘要与 `devspace-agentd` 只读探测状态（不触发冷启动）。
  - `GET /ui/api/history`：支持按 `category`、`level`、`workspaceId`、`tool`、`search`、`beforeId`、`limit` 分页查询 `activity_events`，可选返回 `workspaces`（`includeWorkspaces=1`、`workspaceStatus`）。
  - `GET /ui/api/events`：SSE 实时流，连接时推送 `snapshot`，随后实时推送 `activity` 事件与保活心跳。
