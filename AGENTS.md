# gemspace

轻量级、面向 Gemini 深度适配的本地编码 MCP 服务器（Node.js `>=22.19 <27` / TypeScript / 纯 MCP v2 SDK / 内置 `node:sqlite` / Express 5）。

## 架构与目录地图

- `bin/gemspace.js` / `src/cli.ts`：CLI 入口（`init`、`serve`、`doctor`、`status`/`sessions`、`cleanup`/`prune`）。`init` 默认生成 `toolProfile: "compact"`、`agentd.enabled: false`（仅暴露 8 个核心批处理工具），支持 `--tool-profile` 与 `--enable-agentd`。
- `src/config.ts` / `config.example.json`：Zod 配置 Schema、默认值（端口 `7677`、配置目录 `~/.config/gemspace`、状态目录 `~/.local/share/gemspace`、输出预算 `32 KiB`）与 IPv6 `[::1]` 归一化。Schema 默认保留向后兼容（`toolProfile: "full"`、`agentd.enabled: true`），新部署由 `init` 模板收敛。
- `src/db.ts` / `src/logger.ts`：基于 `node:sqlite` 的本地持久化（OAuth 客户端/SHA-256 哈希密钥/令牌、工作区会话、`activity_events` 审计表）及结构化日志与敏感字段脱敏。
- `src/http/`：
  - `app.ts`：Express 5 路由装配、Host 白名单校验、JSON-RPC 2.0 兜底错误处理与 `/healthz`（`?details=1` 仅本机直连可见）。
  - `oauth.ts`：自包含单用户 OAuth 2.1（DCR + PKCE + RFC 8707/9728 + 防点击劫持 + 同源 POST + 失败锁定 + Refresh 宽限期）。
  - `mcp.ts`：无状态纯 v2 MCP 处理器、反代 Keep-Alive 配置与分档位 `buildGemspaceInstructions`。
  - `dashboard.ts` / `dashboard/`：零依赖本机直连只读控制台（`/ui`，提供状态、SSE 实时动态与 SQLite 历史三视图）。
- `src/workspace/`：`roots.ts`（路径规范化与防符号链接逃逸）、`git-worktrees.ts`（受管 Worktree 隔离、`.gemspace-managed` 所有权校验与孤儿清理）、`snapshot.ts`（硬化只读 Git 与 `≤1.5 KB` 冷启动快照）、`registry.ts`（并发去重工作区注册与根目录 `AGENTS.md`/`CLAUDE.md` 安全加载）。
- `src/tools/`：
  - `budget.ts` / `outline.ts`：UTF-8 码点安全截断、水满预算分配（`allocateWaterFillingBudgets`）、ANSI/`\r` 终端清洗，以及零依赖多语言符号大纲提取（TS/JS、Go、Python、Rust、Markdown）。
  - 核心 8 个批处理工具（`compact` 档位）：`open_workspace` / `close_workspace`（`index.ts`）、`read_files`（`fs.ts`，默认 700 行、水满分配、行边界前缀截断保留 `next_offset`、`lines`/`outline` 模式）、`apply_edits`（`fs.ts`，两阶段校验、`best_effort`、内联 `verify` 截断头附 `session_id`）、`batch_search`（`search.ts`，并发 `grep`/`glob`/只读 `git`，单查询放宽上限）、`exec_run`（`exec.ts`，支持 `cmds[]` 同进程顺序批处理与 `compact` 折叠）、`exec_poll`（`exec.ts`，支持已退出会话 `offset_bytes`/`tail_bytes` 只读重读）、`exec_kill`（`exec.ts`）。
  - `full` 档位额外暴露 5 个单次工具：`glob`、`grep`（`search.ts`）、`git_status`（`git.ts`）、`write_file`、`edit_file`（`fs.ts`，与 `apply_edits` 共享行号前缀误粘贴高置信度提示）。
  - `subagent.ts`（6 个 `subagent_*` 工具）：**已暂停开发**；默认在 `init` 中关闭，非明确需求不扩展其接口，仅保持既有桥接回归通过。
- `src/runtime/`：`process-sessions.ts`（异步进程会话、`cmds[]` 原始流层 hex delimiter 解析、已退出会话清洗归档与全局 LRU 淘汰、POSIX 进程组回收）、`activity-log.ts`、`maintenance.ts`（后台定时巡检与过期回收）、`agentd-client.ts` / `agentd-discovery.ts`（Protocol v9 桥接，已暂停开发）。
- `docs/`：`DEPLOYMENT.md`、`PUBLISHING.md`、`ARCHITECTURE.md`、`TOOLS-AND-CONFIG.md`、`skills/space-init/SKILL.md`、`E2E-LOCAL-TEST.md` / `e2e-local-mcp.mjs`。
- `test/`：覆盖 OAuth 安全、MCP 传输层、工具契约与 `tools/list` 分项字节预算、Worktree 生命周期、维护巡检、控制台安全、CLI 与 `agentd` 桥接。

## 常用命令

- 安装依赖：`pnpm install`
- 类型检查：`pnpm typecheck`（`tsc -p tsconfig.json --noEmit`）
- 构建：`pnpm build`（清理 `dist/` 并执行 `tsc -p tsconfig.build.json`）
- 全量测试：`pnpm test`（`tsx --test --test-concurrency=1 "test/**/*.test.ts"`，串行执行避免端口/SQLite 竞争）
- 开发启动：`pnpm dev`
- 若当前 Shell 的 `PATH` 未暴露 `pnpm`，可直接调用 `./node_modules/.bin/tsc` 与 `./node_modules/.bin/tsx`。

## 核心工程约束与安全边界

1. **路径与 Worktree 安全**：所有文件读写与搜索必须经 `roots.ts` 规范化校验，严禁绕过边界；`open_workspace` 必须跳过符号链接指令文件；`worktreeRoot` 接管与清理必须校验 `.gemspace-managed` 所有权；所有只读 Git 调用必须注入 `HARDENED_GIT_BASE_ARGS`。
2. **传输与鉴权安全**：OAuth `redirect_uri` 仅允许远程 `https:` 与 loopback `http:`/`https:`；反代部署 `trustProxy` 严禁设为宽松 `true`；`/ui` 与 `/healthz?details=1` 仅允许本机直连（拒绝含代理转发头请求）；`/mcp` 所有异常必须返回合法 JSON-RPC 2.0 响应体。
3. **工具 Schema 与体积门禁**：为兼容 Gemini Function Calling，互斥参数采用平铺可选字段 + 运行时 `ProtocolError(InvalidParams)` 校验，避免顶层 `oneOf`/`anyOf`。新增或改动工具字段后必须通过 `test/tools-fs-search.test.ts` 中的 `tools/list` 分项字节预算断言（`compact` 核心 8 工具总计 `<= 27.5 KiB`）。
4. **文档与配置同步**：修改工具入参/出参、默认值或 CLI 选项时，同步更新 `docs/TOOLS-AND-CONFIG.md`、`README.md` 与 `config.example.json`。
5. **公开仓库发布与脱敏门禁**：后续提交与推送至公开 GitHub 仓库必须遵循 `docs/PUBLISHING.md`——使用 GitHub noreply 邮箱提交、禁止将旧私有历史分支直接 `merge`/`push` 至远端 `main`、禁止入库本机绝对路径/个人邮箱/真实域名/内部过程文档或凭据，推送前须核对 `git log origin/main..HEAD` 作者元数据并完成敏感词扫描。

## 通用开发与修改规范

1. **原生文件修改**：所有源码新增与改动均通过当前环境的原生文件读写/编辑能力直接落盘，严禁使用终端内联脚本（如 `node -e`、`python -c`、`sed -i` 或重定向）直接篡改源码，也严禁越界修改当前工作区之外的外部仓库文件。
2. **改动后验收**：涉及源码修改时，交付前须完成类型检查、构建与测试验证。
3. **精简回复**：源码落盘后仅输出简短变更摘要、关键接口说明与验证结果，不在回复中整段刷屏打印长源码。
4. **多任务协作**：强耦合单文件改动按流水线顺序接力，低耦合独立模块先锁定契约再并发推进。
