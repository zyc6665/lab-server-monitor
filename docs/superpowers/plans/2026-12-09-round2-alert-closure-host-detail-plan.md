# 第 2 轮：告警闭环与主机洞察 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 把告警从“一条记录”升级为有责任人、有升级路径、有维护窗口、有上下文的事件；把主机详情改成可排障的 Tab 工作台；补上容量前置预警与用户账号告警。

**Architecture:** 在第 1 轮已接通的 `AlertEngine` 之上扩展：`alerts` 表只加可空列（v2 迁移），存储层新增认领/指派/解决/详情函数，路由加 `/api/alerts/:id/*`；维护窗口复用 `alert_silences`，新增“窗口内记录为 suppressed 但不通知”的引擎开关；升级由独立调度任务扫描未确认告警。前端用原生 `<dialog>` 抽屉与 hash Tab，不引入新框架。

**Tech Stack:** TypeScript 5.9 / Node 22 / Express 5 / better-sqlite3 / Nunjucks / vitest / jsdom。

**Spec:** `docs/superpowers/plans/2026-12-09-improvement-roadmap.md` 第 2 轮；第 1 轮已交付的告警接线。

## Global Constraints

- 数据库只加可空列/索引；`migrateLegacy` 必须幂等，旧库升级后 `PRAGMA user_version=2`。
- 现有 `/api/alerts` 响应字段不得删除；新增字段只做加法。
- 时间一律 ISO-8601 UTC；前端展示走现有 `localizeAlerts`。
- 每个任务先写失败测试；不真连 SMTP/Webhook/SSH。
- 第 1 轮全量测试基线保持通过。

---

### Task 1: alerts v2 schema 与幂等迁移

**Files:** Modify `backend/src/storage/schema.ts`, `backend/src/storage/migrate.ts`, `backend/src/storage/alerts.ts`; Create `backend/test/migrate-alerts-v2.test.ts`
**Interfaces:**
- `SCHEMA_VERSION = 2`；`alerts` 新增列（全部可空）：`assignee TEXT`、`acknowledged_by TEXT`、`resolved_at TEXT`、`suppressed INTEGER DEFAULT 0`、`suppressed_reason TEXT`、`escalated_at TEXT`、`sla_due_at TEXT`、`note TEXT`。
- 索引：`idx_alerts_assignee_status(assignee,status)`、`idx_alerts_sla(status,sla_due_at)`。
- `migrateLegacy` 用现有 `PRAGMA table_info` 模式逐列 `ALTER TABLE ADD COLUMN`；重复执行不报错；`initSchema` 的 `CREATE TABLE IF NOT EXISTS` 同步新列（新库直接有）。
- `AlertRow` 接口加上述字段（`suppressed: number`、其余 `string|null`）。

- [ ] 测试：旧库（v1 表 + 数据）升级后数据保留、列存在、`user_version=2`；重复迁移幂等；新库直接 v2。
- [ ] 实现 → `test/migrate-alerts-v2.test.ts` + `test/migrate.test.ts` 通过 → 提交。

### Task 2: 告警认领/指派/解决/详情存储与 API

**Files:** Modify `backend/src/storage/alerts.ts`, `backend/src/web/routes/alerts.ts`, `backend/src/web/routes/registry.ts`; Create `backend/test/storage/alerts-workflow.test.ts`, `backend/test/web/alerts-workflow.test.ts`
**Interfaces:**
- 存储：
  - `assignAlert(db, id, assignee: string|null, opts?: {by?: string; now?: Date}): void`
  - `acknowledgeAlert(db, id, opts: {by: string; assignee?: string|null; note?: string|null; now?: Date}): void`（status→acknowledged，写 ack_at/acknowledged_by）
  - `resolveAlert(db, id, opts: {by?: string; note?: string|null; now?: Date}): void`（status→resolved，写 resolved_at）
  - `getAlert(db, id): AlertRow|null`
  - `listAlertTimeline(db, id): Array<{at,kind,actor,detail}>`：由 alert 行 + `ssh_audit`/`user_operations` 不混用，先只返回创建/确认/指派/升级/解决五类（从列推导）。
- API（全部登录可用，user 模式 403）：
  - `GET /api/alerts/:id` → `{alert, timeline}`
  - `POST /api/alerts/:id/assign {assignee}` → `{ok:true}`
  - `POST /api/alerts/:id/ack {assignee?,note?}` → `{ok:true}`（缺 id 也保持现有 200 语义）
  - `POST /api/alerts/:id/resolve {note?}` → `{ok:true}`
  - `POST /api/alerts/:id/note {note}` → `{ok:true}`
- `GET /api/alerts` 增加 query：`assignee`、`category`、`from`、`to`；返回额外 `assignees: string[]`（去重）。

- [ ] 测试：四类操作的状态/列变化；404；user 模式 403；列表过滤。
- [ ] 实现 → 存储 + 路由测试通过 → 提交。

### Task 3: 维护窗口（复用 silence，不自动解决）

**Files:** Modify `backend/src/config/silences.ts`, `backend/src/alerts/engine.ts`, `backend/src/web/routes/alerts.ts`, `backend/assets/web/templates/settings.html`/`alerts.html`; Create `backend/test/web/maintenance-windows.test.ts`
**Interfaces:**
- `addSilence(..., opts?: { resolveOpen?: boolean })`：默认 `true` 保持旧行为；维护窗口 UI/API 传 `false`。
- `AlertEngineOptions` 增加 `recordSilenced?: boolean`（默认 false）；为 true 时，被静默的事件不投递但 `insertAlert({... status:'suppressed', suppressed:1, suppressed_reason: reason})`，并跳过 streak/cooldown。
- `POST /api/alerts/maintenance`：`{scope_type:'host'|'group'|'all', scope?, reason, starts_at, ends_at}`，最长 30 天；`DELETE /api/alerts/maintenance/:id`。
- 前端：告警页顶部“维护窗口”按钮 + 列出活动窗口与到期时间；设置页静默区加“创建维护窗口”。

- [ ] 测试：窗口内事件落 `suppressed` 行且 notifier 未调用；窗口结束恢复投递；旧 `addSilence` 仍自动 resolve；30 天边界。
- [ ] 实现 → 测试通过 → 提交。

### Task 4: 升级（SLA）调度任务与设置

**Files:** Modify `backend/src/config/schema.ts`, `backend/src/runtime/wiring.ts`, `backend/src/alerts/engine.ts`; Create `backend/test/runtime/alert-escalation.test.ts`
**Interfaces:**
- `alerts` 设置新增：`escalation_enabled`(bool, true)、`escalation_critical_minutes`(15,1..1440)、`escalation_warning_minutes`(60,1..10080)、`escalation_assignee`(string,'')。
- 新任务 `alert-escalate`，每 60s：`listAlerts(status:'active', olderThan...)`；未 ack 且 `now >= sla_due_at` 且 `escalated_at is null` → `escalated_at=now`、`assignee=escalation_assignee || assignee`，用 notifier 发一条 `severity:'critical'` 升级消息（category `escalation`，fingerprint `escalation:<id>`）。
- `insertAlert` 时若 `sla_due_at` 为空，按 severity 写入。

- [ ] 测试：注入时钟；critical 15min/warning 60min 到点升级一次；已 ack 不升级；重复扫描不重复。
- [ ] 实现 → 测试通过 → 提交。

### Task 5: 告警详情抽屉 + 时刻上下文

**Files:** Modify `backend/src/storage/metrics-read.ts`, `backend/src/web/routes/alerts.ts`, `backend/assets/web/templates/alerts.html`, `backend/assets/web/static/app.js`, `backend/assets/web/static/style.css`; Create `backend/test/web/alert-context.test.ts`
**Interfaces:**
- `fetchAlertContext(db, alertId, opts?: {windowMinutes?: number; tz?: string}): {alert: AlertRow; point: HostHistoryPoint|null; series: HostHistoryPoint[]}`
  - `point` = `created_at` 之前最近一条 `host_metrics_history`；`series` = `created_at ± windowMinutes`（默认 30）的逐样本点。
- `GET /api/alerts/:id/context` 返回上述结构（无数据返回空数组/null，不 404）。
- 前端 `alerts.html` 加 `<dialog id="alert-detail">`；点击行打开，渲染 message、时间线、指标快照、30 分钟曲线（复用 `trend-chart.js` 或轻量 SVG）、认领/解决/备注按钮；Esc 关闭；成功后刷新列表。

- [ ] 测试：有/无历史点；时间窗边界；404 不存在 id；jsdom 打开/关闭。
- [ ] 实现 → 测试通过 → 提交。

### Task 6: 主机详情 Tab

**Files:** Modify `backend/assets/web/templates/host.html`, `backend/assets/web/static/app.js`, `backend/assets/web/static/style.css`; Create `backend/test/web/host-tabs.test.ts`
**Interfaces:**
- 5 个 Tab：`overview`（默认，现有内容）、`metrics`（趋势图）、`disk`（磁盘健康）、`alerts`（该主机告警列表）、`tasks`（采集阶段耗时）。
- URL hash `#overview|#metrics|#disk|#alerts|#tasks`，刷新保持；点击切换只显示对应 pane，不重新请求整页。
- 首屏只渲染 overview；其它 Tab 首次点击时按需 fetch（`/api/host/:name/history`、`/api/alerts?host=`、`/api/host/:name` 已有 stage timings）。

- [ ] 测试：模板含 5 个 tab 与 pane；hash 切换；移动端不溢出。
- [ ] 实现 → jsdom + 页面测试通过 → 提交。

### Task 7: 容量前置预警 + 统一预测实现

**Files:** Modify `backend/src/web/routes/overview.ts`, `backend/src/collect/capacity.ts`, `backend/src/alerts/rules.ts`, `backend/src/runtime/wiring.ts`, `backend/src/config/schema.ts`; Create `backend/test/alerts/capacity-rules.test.ts`, `backend/test/runtime/capacity-task.test.ts`
**Interfaces:**
- `evaluateCapacityAlerts(hostName: string, forecasts: Array<{key,label,current,days_to_threshold,status,threshold}>): AlertEvent[]`
  - `status==='critical'` 或 `days_to_threshold <= capacity_alert_days`（默认 7）→ `category:'capacity'`、`severity:'warning'`、fingerprint `capacity:<host>:<key>`。
- 设置 `alerts.capacity_alert_days`(7,1..90)、`alerts.capacity_alert_enabled`(true)。
- 新任务 `capacity-alert` 每 6 小时：`buildCapacityForecasts(db, config.servers, {tz, now, days:30})` → 规则 → `engine.process`；恢复时 `resolve_missing(category:'capacity')`。
- 把 `overview.ts:726` 私有 `forecastSeries` / `:812` `buildCapacityForecasts` 改为 import `collect/capacity.ts`；用现有 overview golden 验证输出不变。

- [ ] 测试：7 天内触发、稳定不触发、多指标多事件、恢复 resolve、golden 不变。
- [ ] 实现 → 测试通过 → 提交。

### Task 8: 用户账号告警接线

**Files:** Modify `backend/src/runtime/wiring.ts`, `backend/src/users/collection.ts`, `backend/src/alerts/rules.ts`; Create `backend/test/runtime/user-alerts.test.ts`
**Interfaces:**
- 在 `buildUserScanTask` 的 `runUserScan` 成功后，读取 `host_user_snapshot` 与基线（现有 `user_baseline`/账号表），对每个账号调用 `evaluateUserAlerts(account,{inBaseline,missing})`；只对 `user-added` 之外的持续条件做 `resolve_missing(category:'user')`。
- 注入 `alertEngine`（第 1 轮共享引擎），失败只记日志不阻断扫描。

- [ ] 测试：新增账号触发 user-added；目录/组异常触发对应 warning；恢复 resolve；无 baseline 不误报。
- [ ] 实现 → 测试通过 → 提交。

### Task 9: 通知合并开关与投递验证

**Files:** Modify `backend/assets/web/templates/settings.html`, `backend/src/config/schema.ts`（如需注释）, `backend/src/alerts/engine.ts`; Create `backend/test/alerts/aggregation-ui.test.ts`
**Interfaces:**
- 复用现有 `alerts.aggregate_by_host` 与 `Notifier.dispatchBatch`；设置页加“同主机告警合并（10 分钟）”开关与说明；`AlertEngine._process_aggregated` 已有，补一条集成测试确认 3 条事件只调用一次 `dispatchBatch`。

- [ ] 测试：3 条同主机事件 → 1 次批量投递；关闭 → 3 次。
- [ ] 实现 → 测试通过 → 提交。

### Task 10: 第 2 轮验收与版本

- [ ] 全量后端/桌面测试通过；typecheck 0。
- [ ] 手动：认领 → 指派 → 超时升级 → 维护窗口内 suppressed → 告警详情曲线 → 主机 Tab。
- [ ] 版本 0.3.14 → 0.4.0；更新 `docs/API.md`；提交 `chore(release): 0.4.0`。
