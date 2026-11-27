# GemSpace 完整部署指南（本地服务 + Cloudflare Tunnel + Gemini Web + Skill）

本指南覆盖 `gemspace` 的端到端上线流程，包含四部分：

1. **本地部署**：安装构建 `gemspace`、初始化配置与机主口令、配置常驻服务。
2. **Cloudflare Tunnel 穿透**：将本机 `127.0.0.1:7677` 安全映射至公网 HTTPS 域名，并规避透明代理导致的高延迟。
3. **Gemini Web 接入**：在 Gemini Web 中添加远程 MCP 服务器并完成 OAuth 2.1 授权。
4. **配套 Skill 部署**：导入 [`docs/skills/space-init/SKILL.md`](skills/space-init/SKILL.md)，规范目录映射与低 RTT 批处理工作流。

---

## 整体链路拓扑

```text
Gemini Web（含 space-init Skill）
  │  HTTPS (MCP v2 Streamable HTTP + OAuth 2.1 DCR/PKCE)
  ▼
Cloudflare Edge（https://<your-gemspace-domain>）
  │  Cloudflare Named Tunnel（本机出站连接，无需公网 IP 或开入站端口）
  ▼
cloudflared（本机常驻）
  │  http://127.0.0.1:7677
  ▼
gemspace serve（仅监听回环地址 127.0.0.1:7677）
  ├── /mcp         → 供 Gemini Web 调用的受保护 MCP 端点
  ├── /authorize   → 单用户 OAuth 2.1 授权页（验证 ownerToken）
  └── /ui          → 仅限本机直连的只读控制台（拒绝代理转发头）
```

---

## 第一部分：本地服务部署

### 1. 前置环境

- **Node.js**：`>=22.19 <27`（使用内置 `node:sqlite`，无需额外原生编译）
- **pnpm**：推荐 `pnpm@11.x`（或通过 `corepack enable` 启用）
- **Git**：用于仓库快照与可选 `mode="worktree"` 隔离
- **ripgrep (`rg`)**：强烈建议安装，供 `batch_search` / `grep` 高速检索（缺失时自动降级为 Node 扫描）
- **Cloudflare 账号 + 已托管域名 + `cloudflared` 客户端**

### 2. 克隆、安装与构建

```bash
git clone https://github.com/kyc/gemspace.git
cd gemspace
pnpm install
pnpm build
```

如需在任意目录直接执行 `gemspace` 命令，可创建软链至 PATH 目录（可选）：

```bash
mkdir -p ~/.local/bin
ln -sf "$(pwd)/bin/gemspace.js" ~/.local/bin/gemspace
```

### 3. 初始化配置与机主口令

将 `<your-gemspace-domain>` 替换为你准备绑定到 Cloudflare Tunnel 的子域名（例如 `mcp.example.com`），将 `~/Work` 替换为你的本地代码根目录（`--allowed-root` 可重复传入多个目录）：

```bash
./bin/gemspace.js init \
  --allowed-root ~/Work \
  --public-url "https://<your-gemspace-domain>"
```

执行后会在 `~/.config/gemspace/` 下生成两个 `0600` 权限文件：
- `config.json`：默认监听 `127.0.0.1:7677`、启用 `toolProfile: "compact"`（暴露 8 个核心批处理工具）、关闭 `agentd.enabled`；传入非 loopback 的 HTTPS `--public-url` 时，会自动写入 `"trustProxy": "loopback"`，确保反向代理场景下按真实源 IP 限流与防爆破。
- `auth.json`：包含随机生成的 `ownerToken`（长度 ≥ 16），稍后在 Gemini Web OAuth 授权页中使用。

查看生成的机主口令（妥善保管，切勿提交到仓库或公开分享）：

```bash
cat ~/.config/gemspace/auth.json
```

> 再次执行 `gemspace init`（不带 `--force`）会幂等保留已有 `config.json` 与 `auth.json`，不会轮换 `ownerToken`。

### 4. 启动前自检

```bash
./bin/gemspace.js doctor
```

确认 Node 版本、`config.json`、`auth.json`、`allowedRoots`、`trust_proxy`、`git`、`rg` 均为正常状态。

### 5. 配置常驻运行

#### Linux（`systemd --user` 推荐）

创建 `~/.config/systemd/user/gemspace.service`（若使用 `mise` / `nvm` / `fnm` 管理 Node，请将 `ExecStart` 中的 Node 路径替换为 `which node` 查出的绝对路径，避免 systemd 精简 `PATH` 找不到 Node）：

```ini
[Unit]
Description=GemSpace MCP Server
After=network-online.target

[Service]
Type=simple
WorkingDirectory=%h/Work/gemspace
ExecStart=/path/to/node %h/Work/gemspace/bin/gemspace.js serve
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

启用并验证服务：

```bash
systemctl --user daemon-reload
systemctl --user enable --now gemspace.service
systemctl --user status gemspace.service
./bin/gemspace.js doctor --check-live
```

> 若希望机器未登录桌面会话时也保持运行，可执行 `loginctl enable-linger "$USER"`。

#### macOS / 其他环境（前台运行或自行托管）

```bash
./bin/gemspace.js serve
```

服务启动后，可在本机浏览器直接访问 `http://127.0.0.1:7677/ui` 查看只读状态、SSE 实时活动流与历史审计记录。

---

## 第二部分：Cloudflare Tunnel 配置

### 1. 创建命名隧道并绑定 DNS

假设已安装 `cloudflared` 并完成 `cloudflared tunnel login`：

```bash
# 创建命名隧道（名称可自定义）
cloudflared tunnel create gemspace

# 为隧道绑定公网子域名 CNAME 记录
cloudflared tunnel route dns gemspace <your-gemspace-domain>
```

### 2. 配置 `cloudflared` 路由规则

在 `~/.cloudflared/config.yml`（或系统级 `/etc/cloudflared/config.yml`）中添加 `ingress` 规则（也可在 Cloudflare Zero Trust Dashboard 的 Tunnels → Public Hostname 界面直接可视化配置）：

```yaml
tunnel: <your-tunnel-id>
credentials-file: /path/to/<your-tunnel-id>.json

ingress:
  - hostname: <your-gemspace-domain>
    service: http://127.0.0.1:7677
  - service: http_status:404
```

启动或重启 `cloudflared` 后，验证公网连通性与受保护资源发现端点：

```bash
curl -sS "https://<your-gemspace-domain>/healthz"
curl -sS "https://<your-gemspace-domain>/.well-known/oauth-protected-resource/mcp"
```

预期返回：
- `/healthz` 返回 `{"status":"ok",...}`；
- `/.well-known/oauth-protected-resource/mcp` 返回包含 `"resource": "https://<your-gemspace-domain>/mcp"` 的 JSON。

> 注意：`/ui` 与 `/healthz?details=1` 在经过 Cloudflare Tunnel 时会自动返回 `403`（仅本机直连可见），属于预期安全隔离行为。

### 3. 低延迟优化（强烈推荐）

远程编码中每次 MCP 工具调用都是一次 HTTPS 往返，隧道质量直接决定体感速度：

- **绕过透明代理 / FakeIP**：若本机或旁路由运行了开启 FakeIP（`198.18.0.0/15`）的透明代理，请将 `argotunnel.com`、`cftunnel.com` 的 DNS 解析与 `7844` 端口流量置顶分流至 `DIRECT`，避免 `cloudflared` 绕行代理节点产生 1s+ RTT。可用 `getent hosts region1.v2.argotunnel.com` 与 `ss -tnup | grep cloudflared` 验证连接目标是否为 Cloudflare 真实边缘 IP（如 `198.41.192.x` / `198.41.200.x`）。
- **运营商 UDP QoS 应对**：若直连后 UDP `7844`（QUIC）不稳定或丢包，可为 `cloudflared` 启动命令追加 `--protocol http2` 强制走 TCP。
- 完整的分流配置与排查步骤见 [`docs/TOOLS-AND-CONFIG.md`](TOOLS-AND-CONFIG.md#4-常见故障排查)。

---

## 第三部分：在 Gemini Web 中接入远程 MCP

1. 打开 Gemini Web，进入 **设置 / MCP 连接器（或 Developer Mode / Connected Apps → Add MCP Server）**。
2. 填写远程 MCP 服务地址：
   ```text
   https://<your-gemspace-domain>/mcp
   ```
3. 认证方式选择 **OAuth**（`gemspace` 支持 RFC 7591 动态客户端注册 DCR 与 PKCE S256，无需手动预填 `client_id` / `client_secret`）。
4. 保存并触发授权后，浏览器会跳转至 `https://<your-gemspace-domain>/authorize` 授权确认页面：
   - 核对显示的 `redirect_uri` 与 `scope`；
   - 输入本机 `~/.config/gemspace/auth.json` 中的 `ownerToken` 并提交授权。
5. 回调完成后回到 Gemini Web，确认已发现 `gemspace` 的 8 个默认 `compact` 工具：
   `open_workspace`、`close_workspace`、`batch_search`、`read_files`、`apply_edits`、`exec_run`、`exec_poll`、`exec_kill`。

> 若 Gemini Web 未来新增了新的 OAuth 回调域名导致注册被拒，可将该域名通过 `gemspace init --redirect-host <host>` 或直接编辑 `~/.config/gemspace/config.json` 的 `oauth.allowedRedirectHosts` 加入白名单后重启服务。

---

## 第四部分：在 Gemini Web 中部署配套 Skill（`space-init`）

`gemspace` 的 `tools/list` 仅声明工具契约，不包含你的个人目录约定与会话编排习惯。配合 [`docs/skills/space-init/SKILL.md`](skills/space-init/SKILL.md) 可显著降低远程往返次数，避免重复调用 `open_workspace`、串行读文件或忘跑验证。

### 1. 导入 Skill

将 [`docs/skills/space-init/SKILL.md`](skills/space-init/SKILL.md) 的内容复制到 Gemini Web 的 Skills / Gems / 自定义指令配置中（名称建议保持 `space-init`）。

### 2. 按个人环境调整默认根目录

检查 `SKILL.md` 第 12 行：

```markdown
- If the user gives a short repository name instead of a full path, default to `~/Work/<repo>` (adjust if the user specifies another root).
```

如果你的本地项目不在 `~/Work`（例如在 `~/projects` 或 `~/code`），请将其修改为与 `config.json` 中 `workspaces.allowedRoots` 一致的根目录路径。

### 3. 端到端验收

先在本机跑一次无浏览器核心冒烟，确认 OAuth + `/mcp` 链路健康：

```bash
node docs/e2e-local-mcp.mjs --core-only
```

随后在 Gemini Web 开启新会话，输入类似指令验证全链路闭环：

> 使用 gemspace 打开 `<your-repo-name>`，概述项目目录结构并运行一次类型检查或测试，不要修改任何文件。

预期行为：
1. 模型仅调用 1 次 `open_workspace` 获取 `workspace_id`、目录与 Git 快照；
2. 必要时用单次 `batch_search` / `read_files` 批量读取；
3. 用单次 `exec_run` 完成校验，本机 `http://127.0.0.1:7677/ui` 的 **Live Activity** 实时显示每次工具调用记录与耗时。

---

## 第五部分：日常运维与安全检查清单

### 常用运维命令

```bash
./bin/gemspace.js doctor --check-live        # 检查配置与在线服务健康度
./bin/gemspace.js status                     # 查看活跃工作区与已注册 OAuth 客户端
./bin/gemspace.js status --revoke-client <id> # 吊销指定 OAuth 客户端及其所有令牌
./bin/gemspace.js cleanup --dry-run          # 预览可清理的过期令牌与闲置/孤儿 Worktree
```

### 上线安全检查清单

- [ ] `~/.config/gemspace/{config.json,auth.json}` 与 `~/.local/share/gemspace/state.sqlite` 权限为 `0600`；
- [ ] `server.host` 保持 `127.0.0.1`（不直接监听 `0.0.0.0`），公网流量只经 Cloudflare Tunnel 进入；
- [ ] `server.trustProxy` 设为 `"loopback"`（切勿设为宽松 `true`），防止单点错误口令触发全局 15 分钟锁定；
- [ ] `workspaces.allowedRoots` 仅放行实际开发目录，不放行整个 `$HOME` 或系统根目录；
- [ ] 了解威胁模型：通过 OAuth 授权的调用方拥有执行 `exec_run` 的本机命令权限，切勿泄露 `ownerToken`，也不建议将服务共享给不受信任的第三方客户端（详见 [`docs/ARCHITECTURE.md`](ARCHITECTURE.md#8-威胁模型与边界声明)）。

### 常见故障速查

| 现象 | 常见原因 | 处理方式 |
|---|---|---|
| `401 Unauthorized` | 更换公网域名后 `publicBaseUrl` 未同步，或令牌过期/被吊销 | 更新 `config.json` 的 `server.publicBaseUrl`，重启服务并在 Gemini Web 重新授权 |
| `403 Invalid Host` | 访问域名不在 `allowedHosts` / `publicBaseUrl` 推导白名单中 | 检查 `server.publicBaseUrl` 与 `server.allowedHosts` |
| `429 Too Many Requests` | 15 分钟内错误输入 `ownerToken` 达 10 次，或未设 `trustProxy: "loopback"` | 核对 `auth.json` 口令并确保 `trustProxy` 为 `"loopback"`，等待窗口恢复 |
| 单次工具调用 RTT > 1s | `cloudflared` 被透明代理/FakeIP 劫持或 UDP QUIC 被限速 | 按上文「低延迟优化」配置 `DIRECT` 分流并测试 `--protocol http2` |
| `open_workspace` 拒绝路径 | 目标目录不在 `workspaces.allowedRoots` 白名单内 | 将目录加入 `allowedRoots` 并重启服务 |
