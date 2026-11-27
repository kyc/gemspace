# GitHub 发布流程与持续脱敏规范

本文档规范 `gemspace` 公开仓库的分支发布流程、作者身份隔离、日常提交脱敏检查以及意外泄露后的应急处置，确保后续迭代与发版不会重新引入个人隐私、本机环境信息或内部开发过程产物。

---

## 1. 分支隔离与日常同步策略

公开仓库使用干净的独立提交历史（单一起始提交推送至远端 `origin/main`），与早期本地私有开发历史严格隔离。

### 推荐方式 A：在公开分支直接迭代（优先）

完成首次公开后，建议直接在追踪 `origin/main` 的干净分支上开展后续开发，并设置仓库级匿名邮箱，不再向远端合并旧的私有分支：

```bash
# 为当前仓库设置局部 Git 身份（仅作用于本仓库，避免暴露个人邮箱）
git config user.name "<github-username>"
git config user.email "<github-id>+<github-username>@users.noreply.github.com"

# 核对当前仓库生效的身份与追踪分支
git config --list --local | grep -E 'user\.|branch\.|remote\.'
```

日常变更通过常规功能分支 / PR 或直接提交至追踪 `origin/main` 的分支即可。

### 方式 B：本地保留私有分支时按需同步

如果本地仍保留早期私有开发分支，同步改动到公开分支时必须隔离历史：

- **禁止**对私有分支执行普通 `git merge` 或直接 `git push origin <private-branch>:main`（会将旧提交 diff 与个人邮箱一并推上 GitHub）。
- **允许**通过 `git merge --squash <private-branch>` 或 `git checkout <private-branch> -- <explicit-paths>` 将改动扁平化带入公开分支，审查 `git diff --cached` 确认无敏感内容后再提交。

---

## 2. GitHub 账号与本地凭证防线

1. **开启服务端邮箱保护**：在 GitHub 账号设置（Settings → Emails）中同时勾选：
   - *Keep my email addresses private*；
   - *Block command line pushes that expose my email*（在服务端直接拦截包含真实邮箱的误推）。
2. **保持 `gh` 凭证助手同步**：若升级过 `gh` CLI（例如经由 `mise` / `asdf` / `brew` 切换版本）导致 `git push` 找不到旧路径，执行一次：
   ```bash
   gh auth setup-git
   ```
3. **验证身份后再推送**：每次推送前核对即将推出的提交作者信息：
   ```bash
   git log origin/main..HEAD --format="%h %an <%ae> | %s"
   ```

---

## 3. 持续脱敏检查清单（每次提交 / 发版前必检）

在提交代码、更新文档或新增测试前，对照以下六类高风险项逐一排查：

| 类别 | 严禁入库的内容 | 正确替代方式 |
|---|---|---|
| **凭据与运行态状态** | `config.json`、`auth.json`、`ownerToken`、`state.sqlite*`、OAuth token/client secret、Cloudflare Tunnel `*.json` 凭据 | 仅保留无密钥模板 [`config.example.json`](../config.example.json)；敏感文件一律保存在 `~/.config/gemspace/` 与 `~/.local/share/gemspace/` |
| **个人与本机标识** | 真实邮箱、系统用户名与绝对路径（`/home/<user>`、`/Users/<user>`）、内网 IP、个人公网域名、Tunnel ID | 使用 `<your-gemspace-domain>`、`~/`、`/path/to/...`、RFC 2606 保留域名（`.invalid` / `.example` / `example.com`） |
| **非公开上游与环境** | 内部网关域名、非公开上游服务名、个人账号/profile 名称、灰度/迁移内部代号 | 使用通用占位符或公开组件名（如 `codex`、`claude`、`gemini`） |
| **开发过程产物** | AI 审查对话原文、内部排期/临时方案文档、本地 Harness 私有配置（`CLAUDE.md`、`.claude/` 等） | 保持在 `.gitignore` 中忽略或移出仓库；仅保留面向使用者的正式文档与 `CHANGELOG.md` |
| **依赖锁文件与构建产物** | 含私有 npm registry 地址或认证 token 的 `pnpm-lock.yaml`、编译目录 `dist/`、运行日志 `*.log` | 确保 `pnpm-lock.yaml` 仅引用公共源；`dist/` 与 `*.log` 始终保持忽略 |
| **测试夹具与日志样本** | 直接粘贴生产日志、真实仓库路径、真实会话 ID 或真实邮箱 | 使用临时目录 `mkdtemp(tmpdir())`、合成占位值与 `*.invalid` 邮箱 |

### 发布前一键自检命令

在推送至公开仓库前，执行以下全量校验（类型检查、干净构建、全量测试、敏感信息扫描与提交元数据核对）：

```bash
# 1. 类型检查、构建与测试
pnpm typecheck && pnpm build && pnpm test

# 2. 扫描工作区是否存在本机路径、私密域名、个人邮箱或私钥片段
rg -n -i "(BEGIN [A-Z ]*PRIVATE KEY|gho_|ghp_|ownerToken[\"']?\s*[:=]\s*[\"'][^<]|/home/|/Users/|@gmail\.com|@outlook\.com|@qq\.com)" \
  --glob '!node_modules/**' --glob '!dist/**' --glob '!.git/**' --glob '!pnpm-lock.yaml' .

# 3. 检查 pnpm-lock.yaml 是否混入非公共源或认证字段
rg -n -i "(http://|https://|registry|token|auth)" pnpm-lock.yaml

# 4. 确认暂存/未跟踪文件列表与待推送提交的作者邮箱
git status --short
git log origin/main..HEAD --format="%h %an <%ae> | %s"
```

---

## 4. 版本发布（Release）标准流程

当准备发布新的正式版本（例如 `v0.3.0`）时，按以下顺序执行：

1. **同步版本与变更记录**：
   - 更新 [`package.json`](../package.json) 的 `version` 字段；
   - 在 [`CHANGELOG.md`](../CHANGELOG.md) 中将 `[Unreleased]` 整理为 `[x.y.z] - YYYY-MM-DD`，确认条目不含内部审查编号或私有环境信息；
   - 若本次变更涉及工具参数、配置项或 CLI 选项，确认 [`README.md`](../README.md)、[`docs/DEPLOYMENT.md`](DEPLOYMENT.md)、[`docs/TOOLS-AND-CONFIG.md`](TOOLS-AND-CONFIG.md) 与 [`config.example.json`](../config.example.json) 已同步更新。
2. **执行发布前一键自检**：确保 `pnpm typecheck`、`pnpm build`、`pnpm test` 全绿且敏感词扫描 `0` 命中。
3. **提交并推送到 `origin/main`**：等待 GitHub Actions CI（[`.github/workflows/ci.yml`](../.github/workflows/ci.yml)，Node 22 / 24 矩阵）全部通过：
   ```bash
   git push origin HEAD:main
   gh run list --limit 3
   ```
4. **打标签并创建 GitHub Release**：
   ```bash
   git tag -a v0.3.0 -m "Release v0.3.0"
   git push origin v0.3.0
   gh release create v0.3.0 --title "v0.3.0" --generate-notes
   ```

---

## 5. 意外泄露后的应急处置

公开仓库的每次推送都应假定在数秒内已被外部爬虫抓取，因此处置优先级始终是 **先止损（轮换凭据），再清历史**：

1. **若泄露了真实凭据（`ownerToken`、OAuth 令牌、Cloudflare 隧道凭据、API Key）**：
   - 立即更新 `~/.config/gemspace/auth.json` 中的 `ownerToken`（或以 `gemspace init --force` 重建）并重启 `gemspace` 服务；
   - 使用 `./bin/gemspace.js status --revoke-client <client_id>` 吊销全部既有 OAuth 客户端及令牌；
   - 若涉及 Cloudflare Tunnel 凭据，立即在 Cloudflare Zero Trust 控制台吊销并重建隧道。
2. **清理公开历史中的敏感记录**：
   - 若仅刚推送了最新一次提交且尚无外部协作依赖，可在本地修正并移除敏感内容后执行 `git commit --amend` 或新建 `--orphan` 提交覆盖推送；
   - 若敏感内容跨越多个历史提交，使用 `git filter-repo` 彻底重写受影响路径/字符串，然后强制推送 `main` 与相关 tag；
   - 如涉及严重密钥泄露，重写历史后联系 GitHub Support 清理服务端缓存的 commit/PR 快照。
