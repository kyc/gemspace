# gemspace

轻量级、面向 Gemini Web / Developer Mode 深度适配的本地编码 MCP 服务器。

`gemspace` 基于 **Node.js 22+（内置 `node:sqlite`）** 与 **纯 MCP v2 SDK** 构建，运行时仅保留 5 个核心依赖（`@modelcontextprotocol/server`、`@modelcontextprotocol/node`、`express`、`zod`、`diff`）。它提供经安全加固的单用户 OAuth 2.1 接入层与面向远程高 RTT 深度优化的批处理编码工具集：`gemspace init` 默认生成精简 8 工具面（`toolProfile="compact"`、`agentd.enabled=false`），同时向后兼容 `full` 档位（13 核心工具）以及可选的 `devspace-agentd` Protocol v9 多 Agent 桥接（6 个 `subagent_*` 工具，当前已暂停开发）。

---

## 为什么做 GemSpace（Why GemSpace）

受限于 Google 的订阅策略、权益分层与产品发布节奏，**Google AI Pro（包括 Jio 与 Student Free 等权益计划）**用户在 Antigravity 等官方专属编码工具中常常面临不平等的准入限制、额度收紧或发布延迟；而这些账号在 Gemini Web 端本身就具备可用的模型与远程 MCP 接入能力。

`gemspace` 希望推动 **LLM 模型与 Token 的使用平权（Model & Token Parity）**：通过标准的 Streamable HTTP MCP v2、自包含 OAuth 2.1 与 Cloudflare Tunnel，将 Gemini Web 直接安全地连接至你本机的代码仓库与终端工具链，配合低 RTT 批处理工具与 [`space-init`](docs/skills/space-init/SKILL.md) 工作流 Skill，让普通订阅用户也能把已有的 Gemini 额度直接投入真实的本地软件工程。

> 完整部署步骤（本地服务 + Cloudflare Tunnel + Gemini Web OAuth 接入 + 配套 Skill 部署）请直接阅读 **[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)**。

---

## 核心特性

- **纯 MCP v2 + 健壮传输层**：基于 `@modelcontextprotocol/server` v2 与 `@modelcontextprotocol/node`，支持 8 MiB 请求体上限、IPv6 `[::1]` Host 校验、5 分钟反代 Keep-Alive 保活以及 `/mcp` 全路径 JSON-RPC 2.0 兜底错误处理。
- **加固的单用户 OAuth 2.1**：完整支持 RFC 8414 / 9728 / 7591 / 7009 / 6749 / 8252；强制远程 `redirect_uri` 使用 `https:`、`/authorize` 配备防点击劫持头 + POST 同源校验 + 15 分钟 10 次失败锁定、`client_secret` 仅以 SHA-256 哈希落库、401/403 统一附带 `WWW-Authenticate` 与 `resource_metadata`。
- **低 RTT 精简工具面（默认 `compact` 8 个核心批处理工具，可选 `full` 13 工具与 6 个 `subagent_*`）**：
  - 并发混合探查 `batch_search` 单次执行 1～15 条 `grep` / `glob` / 只读 `git` 查询（水满预算分配，单查询自动放宽至独立上限），`full` 档位另提供单次 `glob` / `grep` / `git_status`；
  - `read_files` 单次并发批量读取最多 16 个文件（默认 700 行/次），支持 `lines` 带行号读取（水满预算分配 + 行边界前缀截断精确回填 `next_offset`）与零依赖多语言 `outline` 符号大纲模式，共享 32 KiB UTF-8 码点安全输出预算；
  - `apply_edits`（及 `full` 档位的 `write_file`/`edit_file`）支持单/多文件原子替换、漂移行自愈上下文、行号前缀误粘贴高置信度提示、CRLF 保留与可选 `verify` 单轮校验（截断失败头附带 `session_id` 可重读）；
  - `exec_run` / `exec_poll` / `exec_kill` 短窗异步执行、同进程顺序批处理 `cmds[]`、ANSI/`\r` 终端清洗、`compact` 退出码 0 折叠、已退出会话只读重读（`offset_bytes`/`tail_bytes`）与 POSIX 进程组回收，规避隧道超时与僵尸进程；
  - 受管 Git Worktree 隔离（`open_workspace(mode="worktree")`）与 `≤1.5 KB` 冷启动项目/Git 快照；
  - 可选多 Agent 协同（`subagent_*`，已暂停开发，默认关闭，可用 `--enable-agentd` 开启）直连 `devspace-agentd` Protocol v9；
  - 本地只读观测控制台（`/ui`）：零新增依赖、仅限本机直连访问（拒绝代理/隧道转发头与非本地 `Host`），提供**状态（Status）**、**动态（Live Activity，SSE 实时流）**与**历史（History，SQLite 有界审计表）**三视图及敏感字段脱敏。

---

## 环境要求

- **Node.js**：`>=22.19 <27`（使用内置 `node:sqlite`）
- **包管理器**：`pnpm`（推荐 `pnpm@11.25.0`）
- **可选外部工具**：
  - `git`：用于 `git_status` 与 `mode="worktree"` 隔离；
  - `rg`（ripgrep）：`grep` 优先调用 `rg --json`，缺失时自动降级为 Node 扫描；
  - `devspace-agentd`：仅在使用 `subagent_*` 工具时需要，未安装可设 `agentd.enabled = false`。

---

## 快速开始

### 1. 安装与构建

```bash
pnpm install
pnpm build
```

### 2. 初始化配置与 Owner 密码

```bash
./bin/gemspace.js init --allowed-root ~/Work
```

该命令会在 `~/.config/gemspace/` 下创建（权限 `0600`）：
- `config.json`：服务监听（默认 `127.0.0.1:7677`）、`toolProfile: "compact"`、`agentd.enabled: false`、`allowedRoots` 与 OAuth 配置（传入非 loopback HTTPS `--public-url` 时自动启用 `trustProxy: "loopback"`）；
- `auth.json`：自动生成的随机 `ownerToken`（用于在 `/authorize` 授权页面验证机主身份）。

> 再次运行 `init`（不带 `--force`）会幂等保留已有配置与密码，不会意外轮换 `ownerToken`。在 Gemini Web 接入后，建议配合导入轻量工作流 Skill [`docs/skills/space-init/SKILL.md`](docs/skills/space-init/SKILL.md) 以统一目录映射与低 RTT 批处理习惯。

### 3. 环境自检

```bash
./bin/gemspace.js doctor
```

检查项涵盖 Node 版本、`config.json` Schema、`auth.json`、`allowedRoots`、`trustProxy`、SQLite 状态库、`git`、`rg`、`devspace-agentd`（`daemon.status` 状态探测）以及 `worktreeRoot` 与 `allowedRoots` 兼容性。

### 4. 启动服务

```bash
./bin/gemspace.js serve
# 或开发模式：
pnpm dev
```

启动后验证健康检查：

```bash
./bin/gemspace.js doctor --check-live
```

---

## CLI 命令参考

| 命令 | 说明 | 常用选项 |
|---|---|---|
| `gemspace init` | 初始化 `config.json` 与 `auth.json`（默认 `toolProfile="compact"` 且 `agentd.enabled=false`） | `--config-dir`、`--state-dir`、`--host`、`--port`、`--public-url`、`--tool-profile <compact\|full>`、`--enable-agentd`、`--allowed-root`（可重复）、`--redirect-host`（可重复）、`--force`、`--json` |
| `gemspace serve` | 启动 Streamable HTTP MCP + OAuth 2.1 服务 | `--config-dir`、`--state-dir`、`--host`、`--port`、`--public-url` |
| `gemspace doctor` | 检查本地运行环境与服务健康度 | `--config-dir`、`--state-dir`、`--check-live`、`--json` |
| `gemspace status` | 查看活跃工作区、已注册 OAuth 客户端与实时诊断，或按 `client_id` 吊销客户端（别名 `sessions`） | `--config-dir`、`--state-dir`、`--revoke-client <id>`、`--json` |
| `gemspace cleanup` | 手动清理过期 OAuth Token、闲置及孤儿 Git Worktree（别名 `prune`） | `--config-dir`、`--state-dir`、`--tokens-only`、`--worktrees-only`、`--stale-hours`、`--dry-run`、`--force`、`--force-dirty`、`--json` |

> 若 `config.json` 中已显式配置公网 `server.publicBaseUrl`，在 `serve` 时单独传入 `--port` 或 `--host` 不会覆盖公网 `publicBaseUrl`，避免破坏反代/隧道的 OAuth Resource 校验。

---

## MCP 工具一览（默认 `compact` 8 个 / 全量 19 个）

> `gemspace init` 与 `config.example.json` 默认写入 `server.toolProfile="compact"` 与 `agentd.enabled=false`，仅暴露标记为 **compact** 的 8 个高频无重叠核心批处理工具（`tools/list` 总计 `~23.7 KiB`）；如需单次工具可设为 `server.toolProfile="full"`（或环境变量 `GEMSPACE_TOOL_PROFILE=full`），如需已暂停维护的 `subagent_*` 工具可传 `--enable-agentd`。

| 分组 | 工具名 | 档位 | `readOnlyHint` | 核心用途 |
|---|---|---|---:|---|
| **工作区** | `open_workspace` | `compact` | `false` | 打开项目目录（同路径 `checkout` 幂等复用）或创建受管 Git Worktree，自动加载 `AGENTS.md` / `CLAUDE.md` 与 `≤1.5 KB` 项目/Git 快照 |
| **工作区** | `close_workspace` | `compact` | `false` | 关闭活跃工作区、清理已退出进程归档并可选移除受管 Git Worktree；含运行中进程或活跃子代理时默认拒绝（`force=true` 先终止） |
| **只读探查** | `batch_search` | `compact` | `true` | 单次并发执行 1～15 条混合 `grep` / `glob` / 只读 `git` 查询，单条错误隔离、水满预算分配，单查询放宽至独立上限 |
| **只读探查** | `read_files` | `compact` | `true` | 单次并发读取 1～16 个文件（默认 700 行/次），水满预算 + 行边界截断保留 `next_offset`，支持 `lines` 与多语言 `outline` 模式 |
| **代码写入** | `apply_edits` | `compact` | `false` | 单次批量原子编辑或创建 1～50 个文件（支持 `best_effort`、`dry_run`、行号前缀提示与落盘后可选 `verify` 校验命令） |
| **命令执行** | `exec_run` | `compact` | `false` | 带 `yield_ms`（默认 40s，上限 55s）的异步命令执行，支持 `cmds[]` 同进程顺序批处理、ANSI/`\r` 清洗与 `compact` 退出码 0 折叠 |
| **命令执行** | `exec_poll` | `compact` | `false` | 拉取后台会话增量输出（支持 `compact`）、写入 `stdin`（`\u0003` 发送 `SIGINT`），或通过 `offset_bytes`/`tail_bytes` 无副作用重读已退出会话归档 |
| **命令执行** | `exec_kill` | `compact` | `false` | 向整个 POSIX 进程组发送 `SIGTERM`（超时升级 `SIGKILL`），彻底回收子进程 |
| **只读探查** | `glob` | `full` | `true` | 按 glob 模式查找文件（支持 `sort_by="path"\|"mtime"` 与 `a\|b` 容错），自动忽略 `.git` / `node_modules` / `dist` 等构建目录 |
| **只读探查** | `grep` | `full` | `true` | 正则/字面量搜索（`rg --json` 优先，自动降级 Node 扫描），支持 `output_mode`（`content` / `files_with_matches` / `count`）、`glob` 与上下文行 |
| **只读探查** | `git_status` | `full` | `true` | 纯只读查看分支、暂存/未暂存/未跟踪状态（硬化只读参数、支持中文路径、重命名与无 `HEAD` 仓库）及有界 diff |
| **代码写入** | `write_file` | `full` | `false` | 原子创建或覆写 UTF-8 文件（保留原文件权限），自动建父目录并二次校验路径安全 |
| **代码写入** | `edit_file` | `full` | `false` | 原子应用多块精确替换（支持 `start_line`/`end_line` 范围消歧、`replace_all`、CRLF 保留、漂移行与行号前缀误粘贴提示），支持 `dry_run` 与 unified diff 预览 |
| **多 Agent** | `subagent_start` | `agentd`（暂停） | `false` | 经 `agentd.sock` 启动新子代理（`worktree`/`worktree_branch` 隔离）；自动预热 `devspace-agentd` |
| **多 Agent** | `subagent_continue` | `agentd`（暂停） | `false` | 向已有子代理发送后续 prompt（`agent.continue`） |
| **多 Agent** | `subagent_wait` | `agentd`（暂停） | `true` | 并行等待 1～16 个子代理（上限 20s），透传 MCP `AbortSignal` 取消，超时的 `running` 项附带最新事件 `seq` |
| **多 Agent** | `subagent_status` | `agentd`（暂停） | `true` | 只读探测 daemon 存活状态、可用 provider/profile（不触发自动拉起），或按 `agent_id` 查看单个代理 |
| **多 Agent** | `subagent_events` | `agentd`（暂停） | `true` | 读取子代理 turn 事件流（`after_seq` 增量游标） |
| **多 Agent** | `subagent_stop` | `agentd`（暂停） | `false` | 终止指定子代理 |

完整参数与返回结构见 [`docs/TOOLS-AND-CONFIG.md`](docs/TOOLS-AND-CONFIG.md)。

---

## 完整部署总览（本地 + Cloudflare Tunnel + Gemini Web + Skill）

`gemspace` 默认仅监听回环地址 `127.0.0.1:7677`、独占 `~/.local/share/gemspace/` 状态目录，通过 Cloudflare Named Tunnel 对外提供 HTTPS 访问。端到端图文配置与排查请见 **[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)**，核心步骤如下：

1. **初始化公网配置**（传入非 loopback HTTPS `--public-url` 时自动启用 `trustProxy: "loopback"`）：
   ```bash
   ./bin/gemspace.js init \
     --allowed-root ~/Work \
     --public-url "https://<your-gemspace-domain>"
   ```
2. **配置 Cloudflare Tunnel**：将 `https://<your-gemspace-domain>` 转发至 `http://127.0.0.1:7677`（若存在透明代理/FakeIP 或 UDP 7844 限速，按 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md#3-低延迟优化强烈推荐) 配置 `argotunnel.com` / `cftunnel.com` 直连与 `--protocol http2`）。
3. **启动本机常驻服务**：使用 `systemd --user`（或前台 `./bin/gemspace.js serve`）运行，并通过 `./bin/gemspace.js doctor --check-live` 与 `node docs/e2e-local-mcp.mjs --core-only` 验收。
4. **接入 Gemini Web 与导入 Skill**：在 Gemini Web 中添加 `https://<your-gemspace-domain>/mcp` 并使用 `~/.config/gemspace/auth.json` 中的 `ownerToken` 完成 OAuth 2.1 授权，随后导入 [`docs/skills/space-init/SKILL.md`](docs/skills/space-init/SKILL.md) 统一目录映射与批处理习惯。

---

## 开发与测试

```bash
pnpm typecheck   # TypeScript 严格类型检查
pnpm build       # 清理并编译输出到 dist/
pnpm test        # 运行全部单元与端到端回归测试
```

### 本地只读控制台（`/ui`）

启动服务后（默认 `http://127.0.0.1:7677/ui`），可在浏览器中查看：
- **状态（Status）**：服务绑定与 `allowedRoots`、最近一次后台维护巡检、活跃工作区、后台 `exec` 进程会话、`devspace-agentd` 只读探测状态（不触发冷启动）与 OAuth 客户端/Token 配额。
- **动态（Live Activity）**：基于 SSE（`GET /ui/api/events`）实时推送活动事件，支持按类别与状态筛选、关键词过滤、暂停/恢复滚动与清空。
- **历史（History）**：查询 `state.sqlite` 中经 `redactValue` 脱敏并受维护巡检自动裁剪的 `activity_events` 历史记录与工作区会话历史，支持多条件筛选与游标分页。

---

## 文档索引

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)：本地服务 + Cloudflare Tunnel + Gemini Web OAuth + `space-init` Skill 端到端部署指南
- [`docs/PUBLISHING.md`](docs/PUBLISHING.md)：GitHub 发布流程、分支/作者身份隔离与持续脱敏检查规范
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：系统架构、安全防线、Worktree 生命周期与进程运行时设计
- [`docs/TOOLS-AND-CONFIG.md`](docs/TOOLS-AND-CONFIG.md)：MCP 工具详细契约、`config.json` 配置参考、环境变量与故障排查
- [`docs/skills/space-init/SKILL.md`](docs/skills/space-init/SKILL.md)：面向 Gemini Web 的轻量工作流 Skill 模板（`space-init`）
- [`docs/E2E-LOCAL-TEST.md`](docs/E2E-LOCAL-TEST.md)：本地 OAuth 2.1 → `/mcp` 端到端自测说明与脚本（[`docs/e2e-local-mcp.mjs`](docs/e2e-local-mcp.mjs)）
- [`CHANGELOG.md`](CHANGELOG.md)：版本变更记录
- [`config.example.json`](config.example.json)：标准配置文件模板
- [`AGENTS.md`](AGENTS.md)：项目结构、核心工程约束与跨 Harness 开发协作规范

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
