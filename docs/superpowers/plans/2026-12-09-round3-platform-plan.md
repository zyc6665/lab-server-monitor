# 第 3 轮：多人协作与平台集成 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 在告警闭环之上补齐多人协作（最小 RBAC）、资产/集群只读视图、SFTP、报表订阅与 Prometheus，让 ServerMonitor 可以作为实验室共享平台运行。

**Architecture:** 认证从“单一管理员凭据”扩展为 `web_users` 表 + session `role`，用集中式 `authorize` 中间件按路由组授权，保留原 admin 凭据迁移；资产/Slurm 走现有采集垂直切片（新增 stage/表），SFTP 复用 `ssh2` 与终端门禁，报表订阅复用 `app_settings` + 现有报表任务，`/metrics` 复用读层。

**Tech Stack:** TypeScript 5.9 / Node 22 / Express 5 / better-sqlite3 / ssh2 / Nunjucks / vitest。

**Spec:** `docs/superpowers/plans/2026-12-09-improvement-roadmap.md` 第 3 轮。

## Global Constraints

- RBAC 是安全边界：默认拒绝，未知角色无权；所有写路由必须经过 `authorize` 或显式 `requireRole`。
- 旧管理员密码必须可继续登录（首次启动迁移为 admin 角色），不得强制重置。
- SFTP 默认关闭，仅桌面/loopback；路径必须限制在配置根目录，禁止 `..`、绝对路径逃逸、符号链接逃逸。
- Prometheus `/metrics` 必须 token 保护；无 token 时仅 loopback 可读。
- 新增采集 stage 失败不得影响主机整体采集（沿用现有非致命错误语义）。
- 每个任务先写失败测试；不真连 SSH/SMTP。

---

### Task 1: web_users 表与认证迁移

**Files:** Modify `backend/src/storage/schema.ts`, `backend/src/storage/migrate.ts`, `backend/src/web/session.ts`, `backend/src/web/routes/auth.ts`, `backend/src/config/secrets.ts`; Create `backend/src/auth/users.ts`, `backend/test/auth/users.test.ts`
**Interfaces:**
- 表 `web_users(id INTEGER PK, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, salt TEXT NOT NULL, iterations INTEGER NOT NULL, role TEXT NOT NULL DEFAULT 'viewer', disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`；`SCHEMA_VERSION=3`。
- `SessionData` 增加 `role?: 'admin'|'operator'|'viewer'`、`user_id?: number`。
- `hashPassword(password, salt?, iterations?)` / `verifyPassword(hash, salt, iterations, password)` 复用现有 scrypt 参数（与 `auth.ts:130 verifyAdminCredential` 一致）。
- 启动迁移：若 `web_users` 为空且存在 `SECRET_ADMIN`，插入 `username` 为原管理员、`role='admin'`、同一 hash/salt/iterations；登录优先查 `web_users`，回退旧凭据（兼容期一个版本）。
- `setAdminPassword` 同步更新 `web_users` 的 admin 行。

- [ ] 测试：旧凭据迁移一次；新用户登录；禁用用户拒绝；错误密码拒绝；admin 改密后新旧一致。
- [ ] 实现 → 测试通过 → 提交。

### Task 2: 集中式授权中间件与路由分组

**Files:** Create `backend/src/web/middleware/authorize.ts`, `backend/test/web/authorize.test.ts`; Modify `backend/src/web/app.ts`, `backend/src/web/composition.ts`, 各路由注册（`hosts.ts`/`settings.ts`/`users.ts`/`alerts.ts`/`system.ts`/`ssh-terminal.ts`/`reports.ts`）
**Interfaces:**
- `type Role = 'admin'|'operator'|'viewer'`；`ROLE_RANK = {viewer:1, operator:2, admin:3}`。
- `authorize(minRole: Role): RequestHandler`：未登录 401/302（沿用 auth）；角色不足 API 403 `{error:'forbidden', required: minRole}`，页面 302 `/`。
- 路由组：
  - 读（GET 页面/API）：viewer+
  - 告警确认/静默/认领、主机立即采集、报表手动发送：operator+
  - 设置保存、用户管理、账号写操作、SSH 终端、审计：admin
- `usermode` 保留为“视图模式”，与角色正交；`session.role` 优先。
- 审计 `actorOf` 继续用 username；角色变更写 `recordAudit(action:'user.role')`。

- [ ] 测试：viewer 写 403、operator 可确认不可改设置、admin 全通；未知角色默认拒绝；页面 302。
- [ ] 实现 → 测试通过 → 提交。

### Task 3: 用户管理页面与角色 UI

**Files:** Modify `backend/src/web/routes/users.ts`, `backend/assets/web/templates/settings.html`/`users.html`, `backend/assets/web/static/settings.js`; Create `backend/test/web/users-roles.test.ts`
**Interfaces:**
- `GET /api/users` → `[{id,username,role,disabled,created_at}]`（不返回 hash/salt）。
- `POST /api/users {username,password,role}`（admin）；`PATCH /api/users/:id {role?,disabled?,password?}`；`DELETE /api/users/:id`（禁止删除最后一个 admin）。
- 设置页“用户与权限”tab：表格 + 新建/改角色/禁用/重置密码；角色说明（viewer 只读、operator 可处理告警、admin 全权）。

- [ ] 测试：CRUD、最后一个 admin 保护、密码不外泄、user 模式不可见。
- [ ] 实现 → 测试通过 → 提交。

### Task 4: 资产清单（GPU/驱动）与漂移

**Files:** Modify `backend/src/storage/schema.ts`, `backend/src/storage/migrate.ts`, `backend/src/collect/commands.ts`, `backend/src/collect/parsers.ts`, `backend/src/collect/types.ts`, `backend/src/runtime/wiring.ts`; Create `backend/src/storage/inventory.ts`, `backend/src/inventory/collect.ts`, `backend/src/web/routes/inventory.ts`, `backend/assets/web/templates/inventory.html`, `backend/assets/web/static/pages/inventory.js`, tests.
**Interfaces:**
- 表 `inventory_snapshot(id, host_name, collected_at, kind, name, version, raw_json)`，索引 `(host_name,kind,collected_at)`；`SCHEMA_VERSION=4`。
- 采集 stage `gpu_inventory`：`nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv,noheader`；失败非致命。
- `saveInventory(db, host, rows)`、`getLatestInventory(db, host)`、`diffInventory(prev, next): {added,removed,changed}`。
- `GET /api/inventory`（全部主机最新 + 漂移）、`GET /api/inventory/:host`；页面侧栏“资产”，表格 + 变更时间线 + CSV 导出。

- [ ] 测试：解析多 GPU/无 GPU/命令失败；diff 新增/移除/版本变化；页面渲染。
- [ ] 实现 → 测试通过 → 提交。

### Task 5: Slurm 只读采集与展示

**Files:** Modify `backend/src/collect/commands.ts`, `backend/src/collect/parsers.ts`, `backend/src/collect/types.ts`, `backend/assets/web/templates/host.html`; Create `backend/test/collect/slurm.test.ts`
**Interfaces:**
- STAGES 加 `slurm_queue`：`squeue -h -o '%i\t%P\t%u\t%T\t%N\t%b\t%G'`；解析 `SlurmJobRow {jobId,partition,user,state,nodes,gres}`；`HostMetrics.slurmJobs: SlurmJobRow[]`（默认 `[]`）。
- 主机详情 `tasks` 或新 `slurm` Tab 展示队列表格（作业号/分区/用户/状态/节点/GPU）；无 Slurm 显示“未检测到 Slurm”。
- 只读，不提供提交/取消。

- [ ] 测试：正常/空/命令不存在/格式异常；JSON 快照兼容（旧快照无字段）。
- [ ] 实现 → 测试通过 → 提交。

### Task 6: SFTP 只读浏览与下载

**Files:** Modify `backend/src/collect/ssh-client.ts`, `backend/src/web/routes/ssh-terminal.ts`; Create `backend/src/ssh/sftp.ts`, `backend/test/ssh/sftp.test.ts`, `backend/test/web/sftp-routes.test.ts`; Modify `backend/assets/web/templates/terminal.html`, `backend/assets/web/static/terminal.js`
**Interfaces:**
- `Ssh2ClientLike` 增加 `sftp(cb)`；`SshClient.openSftp()`。
- `SftpService`：`list(host, path)`、`download(host, path): Readable`；根目录来自 `ssh.sftp_root`（默认 `/home`）；`normalizeRemotePath` 拒绝 `..`、非根前缀、控制字符。
- 路由：`GET /api/ssh/sftp/list?host=&path=`、`GET /api/ssh/sftp/download?host=&path=`（流式 attachment）；门禁复用 `isTerminalAllowed`（桌面/loopback）。
- 终端页右侧文件树；点击目录展开、点击文件下载；上传留到后续（非目标）。

- [ ] 测试：路径逃逸拒绝、列表排序、下载头、门禁 403、SSH 失败 502。
- [ ] 实现 → 测试通过 → 提交。

### Task 7: 报表订阅与月报

**Files:** Modify `backend/src/config/schema.ts`, `backend/src/runtime/wiring.ts`, `backend/src/web/routes/reports.ts`, `backend/assets/web/templates/reports.html`/`settings.html`; Create `backend/src/report/monthly.ts`, `backend/test/report/subscriptions.test.ts`
**Interfaces:**
- 设置 `report.subscriptions: Array<{email, variants: string[], cadence:'daily'|'weekly'|'monthly'}>`（存 `app_settings`，校验邮箱与 variant）。
- 日报/周报任务收件人 = 原有 `smtp.to_addrs` ∪ 订阅匹配的 email；月报新任务（每月 1 日）生成 `monthly` 变体，复用 `fetchWeeklyMetrics(start,end)` 与 `renderReport`。
- `POST /api/reports/:id/resend`：按 `report_runs.kind/variant` 重新生成并发送。
- 设置页订阅编辑器；报表页显示订阅状态。

- [ ] 测试：订阅合并去重、cadence 过滤、月报区间、重发成功/失败记录。
- [ ] 实现 → 测试通过 → 提交。

### Task 8: Prometheus exporter

**Files:** Create `backend/src/web/routes/metrics.ts`, `backend/test/web/metrics.test.ts`; Modify `backend/src/web/app.ts`, `backend/src/config/schema.ts`, `backend/assets/web/templates/settings.html`
**Interfaces:**
- `GET /metrics` text/plain；指标：`servermonitor_host_up{host}`、`servermonitor_cpu_percent`、`servermonitor_memory_percent`、`servermonitor_disk_percent`、`servermonitor_alerts_active{severity}`、`servermonitor_collect_seconds`、`servermonitor_build_info{version}`。
- 认证：`monitoring.metrics_token`（secret）；请求头 `Authorization: Bearer <token>` 或 `?token=`；无 token 时仅 loopback。
- 设置页显示/生成 token；不暴露账号、路径、IP。

- [ ] 测试：token 正确/错误/缺失、loopback、指标格式、无数据主机。
- [ ] 实现 → 测试通过 → 提交。

### Task 9: 第 3 轮验收与版本

- [ ] 全量后端/桌面测试通过；typecheck 0。
- [ ] 手动：viewer/operator/admin 三账号走一遍；资产页看到 GPU 驱动；Slurm 主机看到队列；终端 SFTP 下载；`/metrics` 抓取；月报预览。
- [ ] 版本 0.4.0 → 0.5.0；更新 `docs/API.md`/`README` 权限矩阵；提交 `chore(release): 0.5.0`。
