# GemSpace 本地端到端自测：OAuth 2.1 → `/mcp`

> 验证方式：本机 `gemspace serve` + 纯 HTTP 脚本（无浏览器、零第三方依赖）完成 OAuth 2.1 全流程，并通过 `/mcp` 调用核心工具（`--core-only`，兼容默认 `compact` 8 工具面与 `agentd.enabled=false`）或可选 `subagent_*` 链路（需显式开启 `agentd.enabled=true`），最后通过 `/revoke` 吊销临时令牌。

---

## 1. 验证链路

```text
脚本 (Node.js)
  └─ http://127.0.0.1:7677            gemspace serve（本机常驻）
       ├─ GET  /.well-known/oauth-protected-resource/mcp   自动发现 RFC 8707 resource
       ├─ POST /register              RFC 7591 DCR，签发 public client
       ├─ POST /authorize             PKCE S256 + owner_token（表单 POST，需同源 Origin 头）
       ├─ POST /token                 authorization_code → access_token + refresh_token
       ├─ POST /mcp (Bearer)          Streamable HTTP，JSON-RPC 2.0
       │    ├─ initialize
       │    ├─ tools/list
       │    ├─ tools/call open_workspace   → ws_xxxxxxxx（checkout 复用/新建）
       │    ├─ tools/call batch_search     → glob 探查
       │    ├─ tools/call read_files       → 批量带行号读取
       │    └─ [可选] subagent_start / subagent_wait（需开启 agentd.enabled=true）
       └─ POST /revoke                RFC 7009 吊销临时令牌
```

## 2. 前置条件

| 项 | 要求 |
|---|---|
| gemspace 服务 | `gemspace serve` 已在 `127.0.0.1:7677` 监听，`/healthz` 返回 `ok` |
| 配置文件 | `~/.config/gemspace/{config.json,auth.json}` 存在（通过 `gemspace init` 初始化） |
| owner token | `auth.json` 中的 `ownerToken`（长度 ≥ 16），脚本自动读取（也可用 `GEMSPACE_OAUTH_OWNER_TOKEN` 覆盖） |
| 目标工作区 | `process.cwd()` 或 `GEMSPACE_WORKSPACE_PATH` 位于 `workspaces.allowedRoots` 白名单内 |

## 3. 关键协议细节（脚本已自动处理）

1. **Resource 自动发现（RFC 8707 + RFC 9728）**：即使直连 `127.0.0.1:7677`，若服务端配置了公网 `publicBaseUrl`，OAuth `resource` 参数仍须与 Protected Resource Metadata 声明一致。脚本自动请求 `GET /.well-known/oauth-protected-resource/mcp` 获取 `resource`（可用 `GEMSPACE_RESOURCE_URL` 覆盖）。
2. **`/authorize` 表单 POST 与同源校验**：`POST /authorize` 使用 `application/x-www-form-urlencoded`，并携带与本地/公网 origin 一致的 `Origin` 头（脚本发送 `Origin: http://127.0.0.1:7677`）。
3. **`redirect_uri` 约束**：仅允许 loopback `http(s)` 或 `oauth.allowedRedirectHosts` 白名单域名。脚本注册 `http://127.0.0.1:7677/oauth/callback` 并通过 `redirect: "manual"` 从 `302 Location` 中直接提取 `code`。
4. **MCP 响应兼容**：`/mcp` 可能返回 `application/json` 或 `text/event-stream`，脚本对两者均做解析。

## 4. 运行方法

```bash
# 快速核心冒烟（推荐，兼容默认 compact 档位与 agentd.enabled=false）：
node docs/e2e-local-mcp.mjs --core-only

# 完整 subagent 链路测试（仅在 config.json 开启 agentd.enabled=true 且配置了对应 provider 时使用）：
GEMSPACE_E2E_TARGET=<your-provider-id> node docs/e2e-local-mcp.mjs

# 可选环境变量覆盖：
#   GEMSPACE_BASE_URL=http://127.0.0.1:7677
#   GEMSPACE_RESOURCE_URL=https://<your-gemspace-domain>/mcp
#   GEMSPACE_WORKSPACE_PATH=/path/to/your-project
#   GEMSPACE_E2E_TARGET=<provider-id>
#   GEMSPACE_E2E_CORE_ONLY=1
```

脚本位置：[`docs/e2e-local-mcp.mjs`](e2e-local-mcp.mjs)（要求 Node.js ≥ 22.19，无第三方依赖）。

## 5. 预期输出示例（`--core-only`）

```text
discovered resource: https://<your-gemspace-domain>/mcp
registered client: gemspace-xxxxxxxx-...
authorize status: 302
got auth code
got access token
initialize: 200 ok
open_workspace: 200
workspace_id: ws_xxxxxxxxxx
tools/list: 200 count=8
batch_search: 200 {"results":[...]}
read_files: 200 ...
subagent_status: skipped (agentd disabled)
revoked ephemeral tokens
```

## 6. 注意事项

- 脚本每次运行会在 `state.sqlite` 中注册一个临时 OAuth 客户端（`client_name=gemspace-local-e2e`），并在 `finally` 中调用 `POST /revoke` 吊销临时令牌；达到 `maxRegisteredClients`（默认 `128`）上限时，服务端会自动淘汰无活跃令牌的最旧客户端。
- `open_workspace` 对同一 canonical root 的 `checkout` 会话幂等复用，重复运行返回 `reused=true` 属预期行为。
- 端口占用排查：若 `gemspace serve` 报 `EADDRINUSE 127.0.0.1:7677`，说明常驻服务已在运行，直接执行测试脚本即可。
