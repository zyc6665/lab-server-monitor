# 第 1 轮：告警最后一公里 + 可信与提速 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 让系统/可用性/离线/陈旧告警真正在采集周期触发，静默与按主机阈值真正生效；同时完成审计中心、概览缓存、gzip/静态缓存、历史按需降采样与设置默认值断言。

**Architecture:** 所有告警评估仍走纯函数 `alerts/rules.ts`，由 `runtime/wiring.ts` 的采集周期统一送入一个共享 `AlertEngine`。性能改动只加“可选参数/缓存层”，不改变无参数时的 API 形状，确保 `test/diff/http/golden/full-read.json` 不破。

**Tech Stack:** TypeScript 5.9 / Node 22 / Express 5 / better-sqlite3 / Nunjucks / vitest / supertest / jsdom。

**Spec:** `docs/superpowers/plans/2026-12-09-improvement-roadmap.md` 第 1 轮。

## Global Constraints

- 不修改 `alerts` 表结构；不新增迁移版本。
- `GET /api/overview`、`/api/overview/history`、`/api/host/:name/history` 在**不传新参数**时返回形状与点数必须与 golden 一致。
- 所有新行为先写失败测试；单测不得真连 SSH/SMTP/Webhook。
- 每个任务独立提交，提交信息用 `feat(round1): ...` / `fix(round1): ...`。
- 全量后端测试基线：2112 passed；不得回退。

---

### Task 1: 陈旧/离线告警纯函数

**Files:** Modify `backend/src/alerts/rules.ts`; Create `backend/test/alerts/rules-stale.test.ts`
**Interfaces:**
- `export function evaluateStaleAlerts(hostName: string, lastSuccessAt: string | null, opts: { now: Date; intervalSeconds: number; multiplier?: number }): AlertEvent[]`
  - `lastSuccessAt` 为 ISO-8601；`null` 返回 `[]`（从未成功过由 offline 负责）。
  - 当 `now - lastSuccessAt > intervalSeconds * (multiplier ?? 2) * 1000` 时返回 1 条：`category:'stale'`、`severity:'warning'`、`title:'数据已陈旧'`、`fingerprint: fingerprintFor('stale', hostName)`、message 含最后成功时间与阈值。
- `export function evaluateOfflineAlerts(hostName: string, failures: number, threshold: number): AlertEvent[]`：`failures >= threshold` 时复用 `offlineAlert(hostName, failures)`，否则 `[]`。
- 导出 `makeEvent`（当前 `rules.ts:208` 私有），供本文件与测试复用；不改变行为。

- [ ] 测试：正好等于阈值不触发、超过 1ms 触发、`null` 不触发、message/fingerprint 精确。
- [ ] 实现 → `pnpm --filter servermonitor-backend test -- test/alerts/rules-stale.test.ts` 通过 → 提交。

### Task 2: 采集周期告警接线 + 静默/阈值/共享 streaks

**Files:** Modify `backend/src/runtime/wiring.ts`, `backend/src/alerts/engine.ts` (仅导出/构造参数如缺), `backend/src/runtime/collection-status.ts`（如采用计数）; Create `backend/test/runtime/collect-alerts.test.ts`
**Interfaces:**
- `SchedulerWiringDeps` 增加 `alertEngine?: AlertEngineLike | null`（复用现有 `DiskPollAlertEngine`，改名或别名 `AlertEngineLike`）。
- `buildDefaultDiskAlertEngine` 改名 `buildDefaultAlertEngine(db, settings, opts?: { notifier?: NotifierProtocol; streaks?: StreakTracker; now?: () => Date })`，构造时注入：
  - `silences: new SilenceRegistry(db)`
  - `hostGroups: Object.fromEntries(config.servers.map(s => [s.name, s.group || '未分组']))`（由调用方传入 config）
  - `perHostRules: Object.fromEntries(config.servers.filter(s=>s.alert_rules).map(...))`
  - `streaks: opts.streaks ?? new StreakTracker()`
- `buildScheduledTasks` 内创建一个共享 `StreakTracker` 与一个 `LazyAlertEngine`（首次调用时 `buildDefaultAlertEngine`，失败返回 `null` 并只记日志），把 `alertEngine` 放进传给 collect/disk/user 任务的 deps。
- `runCollectCycle` 在 `persist(...)` 之后：
  1. 对每个 `report.success`：`evaluateSystemAlerts(name, report.metrics, effectiveThresholds(globalThresholds, host.alert_rules))`；
  2. 对每个 report（成功或失败）的 `report.checks`：`evaluateAvailabilityAlerts(name, report.checks)`（只有 failed/error 会产生事件）；
  3. 连续失败计数（模块级 `WeakMap<db, Map<host, number>>`；`markDone` 清零，失败 +1）；`evaluateOfflineAlerts(name, count, offline_failures)`；
  4. 用持久化后的 `host_latest_snapshot.collected_at` 计算 `evaluateStaleAlerts`；
  5. `await engine.process(events)`；
  6. 成功主机：按 category 调 `engine.resolve_missing(name, fingerprintsForSystem, {category:'system', notify})`，availability 同理；并 `engine.resolve(name, 'offline', {notify})` / `resolve(name,'stale')`。失败主机不 resolve system/availability。
- `settings` 读取：`alerts.thresholds`、`alerts.offline_failures`（默认 2）、`alerts.notify_on_recovery`（默认 true）。

- [ ] 测试（`buildScheduledTasks` + fake `collectAllHosts` + fake `persistReports` + fake `alertEngine`）：
  - 成功报告触发 CPU/磁盘事件，并调用 `resolve_missing`；
  - 失败报告连续 2 轮触发 offline；最后成功时间很旧触发 stale；
  - 静默：用真实 `AlertEngine` + `SilenceRegistry` + fake notifier，插入 host silence 后 `process` 不投递；
  - 按主机阈值覆盖生效（全局 90、host 50）。
- [ ] 实现 → 单测 + `test/alerts/engine.test.ts` + `test/runtime/wiring*.test.ts` 通过 → 提交。

### Task 3: 桌面通知桥（Electron + 前端）

**Files:** Modify `desktop/src/main/main.ts`, `desktop/src/main/preload.ts`, `backend/assets/web/static/app.js`, `backend/src/web/routes/alerts.ts`; Modify/Create `desktop/test-unit/preload-wiring.test.ts`
**Interfaces:**
- main：`ipcMain.handle('notification:show', (_e, payload: {title?: string; body?: string}) => { new Notification({title, body}).show(); return true; })`；用 `Notification.isSupported()` 兜底。
- preload：`desktopBridge.notify(title, message): Promise<boolean>`。
- `GET /api/alerts` 响应增加 `notifications: { desktop: boolean }`（来自 `alerts.desktop_notification`），不改 `alerts/counts`。
- `app.js` 在 `refreshAlerts` 成功后：记录已见 active id；对新增 active 且 `notifications.desktop` 且 `window.desktopBridge?.notify` 的告警调用 `notify(title, message)`；同一 id 只弹一次。

- [ ] 测试：preload 静态断言含 `notify`；alerts 路由返回 `notifications.desktop`；jsdom 用 fake bridge 断言新增告警只弹一次。
- [ ] 实现 → 桌面测试 + 后端 alerts 路由测试通过 → 提交。

### Task 4: 审计 API 分页与时间过滤

**Files:** Modify `backend/src/storage/audit.ts`, `backend/src/web/routes/system.ts`; Create/Modify `backend/test/storage/audit.test.ts`, `backend/test/web/system.test.ts`
**Interfaces:**
- `listAudit(db, options: { actor?; action?; limit?; offset?; since?; until? }): AuditRow[]`（保持默认 limit 100，钳制 1..500；新增 offset ≥0，`at >= since`、`at <= until`）。
- `countAudit(db, options: { actor?; action?; since?; until? }): number`。
- `GET /api/system/audit?actor=&action=&from=&to=&limit=&offset=` 返回 `{entries, total, limit, offset}`；`from`/`to` 原样字符串比较（ISO-8601），非法 limit/offset 回退默认。

- [ ] 测试：10 条记录分页、actor/action 精确过滤、from/to 边界、total 与 entries 一致、旧响应字段兼容。
- [ ] 实现 → `test/storage/audit.test.ts` + `test/web/system.test.ts` 通过 → 提交。

### Task 5: 审计中心页面

**Files:** Modify `backend/src/web/routes/registry.ts`, `backend/src/web/routes/pages.ts`, `backend/assets/web/templates/base.html`; Create `backend/assets/web/templates/audit.html`, `backend/assets/web/static/pages/audit.js`, `backend/test/web/audit-page.test.ts`
**Interfaces:**
- `ENDPOINTS.audit_page = '/audit'`；`GET /audit` 用 `templating.renderPage(res, 'audit.html', { active_page:'audit', ... })`。
- 侧栏 `page_titles` 加 `audit:'审计日志'`；`sidebar-link` 加在“设置”之后；user 模式不加入 `USER_MODE_ALLOWED_PATHS`。
- `audit.js` ES module：读取筛选表单（actor/action/from/to），`fetch('/api/system/audit?...')`，渲染 `data-table` 行；上一页/下一页按 `total/limit/offset` 控制；空态 `.empty`；错误显示 `.empty` 文案。

- [ ] 测试：`GET /audit` 含“审计日志”和 `active_page`；user 模式 302 `/my`；API 返回结构；`static-modules.test.ts` 通过。
- [ ] 实现 → 页面测试 + jsdom（可选）→ 提交。

### Task 6: 修复 hosts 列表 silenced/silenced_until

**Files:** Modify `backend/src/web/routes/hosts.ts`, `backend/src/alerts/silence.ts`; Create/Modify `backend/test/web/hosts.test.ts`
**Interfaces:**
- `SilenceRegistry` 新增 `matchFor(query, now): { silenced: boolean; reason?: string; ends_at?: string }`，复用现有 precedence；`activeFor` 改为调用它。
- `hosts.ts:465`：构建一次 `const silences = new SilenceRegistry(db)`，每台主机 `matchFor({hostName: server.name, group: server.group})`，填 `silenced` 与 `silenced_until`（ISO 本地化或原样）。

- [ ] 测试：活动窗口 → true + 到期时间；过期窗口 → false；group/all 作用域；无窗口 false。
- [ ] 实现 → `test/web/hosts.test.ts` + `test/alerts/silence.test.ts` 通过 → 提交。

### Task 7: 概览缓存 / ETag / 页面跳过 capacity

**Files:** Modify `backend/src/web/routes/overview.ts`, `backend/assets/web/static/app.js`（仅如需条件请求）; Create/Modify `backend/test/web/overview.test.ts`
**Interfaces:**
- `buildOverview(db, config, opts?: { includeCapacity?: boolean })`，默认 `true`；`GET /` 调 `includeCapacity:false`。
- 新增 `getOverviewCached(db, config, opts: { now?: Date; ttlMs?: number; includeCapacity?: boolean }): { data: OverviewData; etag: string; cache: 'HIT'|'MISS' }`，模块级 `WeakMap<db, Map<key, {at, data, etag}>>`；key 含 `includeCapacity`；TTL 默认 10s；`etag = 'W/"' + sha1(JSON.stringify(data)).slice(0,16) + '"'`。
- `GET /api/overview`：设置 `ETag`、`Cache-Control: private, max-age=5`、`X-Cache`；`If-None-Match` 命中返回 304。
- 写操作后不显式失效（TTL ≤10s 可接受），文档注明。

- [ ] 测试：同一 db 两次请求第二次 `X-Cache: HIT`；带 ETag 的第二次 304；TTL 过后 MISS；页面路由不再计算 capacity（注入 spy 或断言 `buildOverview` 调用参数）。
- [ ] 实现 → `test/web/overview.test.ts` + `test/diff/http/full-read-diff.test.ts` 通过 → 提交。

### Task 8: gzip + 静态缓存头

**Files:** Modify `backend/package.json`, `backend/src/web/app.ts`; Create `backend/test/web/compression.test.ts`
**Steps:**
- `pnpm --filter servermonitor-backend add compression`；`pnpm --filter servermonitor-backend add -D @types/compression`。
- `app.ts` 在 body parser 之后、静态/路由之前 `app.use(compression({ threshold: 1024 }))`；测试可用 `options.disableCompression` 关闭。
- `express.static` 改为 `express.static(dir, { fallthrough: true, maxAge: '1y', immutable: true, setHeaders(res, req) { if (!req.query.v) res.setHeader('Cache-Control','no-cache'); } })`；测试 `mountStatic` 指向临时目录。

- [ ] 测试：`Accept-Encoding: gzip` 的 >1KB JSON 有 `content-encoding: gzip`；小响应不压缩；`/static/x.js?v=1.0.0` 含 `immutable`，无 `v` 不含。
- [ ] 实现 → 新测试 + `pages.test.ts` 通过 → 提交。

### Task 9: 历史按需降采样

**Files:** Modify `backend/src/storage/metrics-read.ts`, `backend/src/web/routes/overview.ts`, `backend/src/web/routes/hosts.ts`, `backend/assets/web/static/app.js`; Create/Modify `backend/test/metrics-read.test.ts`, `backend/test/web/overview.test.ts`, `backend/test/web/hosts.test.ts`
**Interfaces:**
- `downsamplePoints<T extends Record<string, unknown>>(points: readonly T[], maxPoints: number, numericKeys: readonly string[]): T[]`（导出）；按索引均分桶，数值取平均（忽略 null/非有限），`t` 取桶内最后一个点。
- `fetchOverviewHistory` / `fetchHostHistory` 的 options 增加 `maxPoints?: number`；仅当 `maxPoints > 0 && points.length > maxPoints` 时降采样。
- 路由解析 `points`：整数 10..2000；非法 400 `{error:'invalid_points'}`；不传保持原行为。
- `app.js` 24h 趋势请求加 `points=240`（其它 range 不加），减少弱网传输。

- [ ] 测试：不传 points 与旧结果 `toEqual`；传 100 时点数 ≤100、首尾时间保留、平均值合理；400 边界。
- [ ] 实现 → `test/metrics-read.test.ts` + diff golden 通过 → 提交。

### Task 10: 设置默认值断言 + 字段提示 + 空态

**Files:** Modify `backend/assets/web/templates/settings.html`, `backend/assets/web/static/style.css`; Create/Modify `backend/test/web/settings-layout.test.ts`, `backend/test/web/static-dom-smoke.test.ts`
**Interfaces:**
- 为 `poll_interval_seconds`、`disk_poll_interval_seconds`、`concurrency`、`retention_days`、`host_metrics_max_points`、`backup_keep`、`stage_retries` 等补 `<span class="field-hint">默认 …</span>`（样式复用 `.muted`/`.field-hint`）。
- 不改 `value=` 绑定（已正确）；测试断言 `value="1"`（stage_retries）、`value="7"`（backup_keep）、`value="600"`（poll）出现在渲染 HTML。
- 概览/审计空态补一句下一步指引；加载态用 `.muted` 文案。

- [ ] 测试：`settings-layout.test.ts` 断言默认值渲染与 hint 文案；`static-dom-smoke` 不回归。
- [ ] 实现 → 相关测试通过 → 提交。

### Task 11: 第 1 轮验收与版本

- [ ] `pnpm --filter servermonitor-backend test` 全绿（≥2112 passed）。
- [ ] `pnpm --filter servermonitor-backend typecheck` exit 0。
- [ ] `pnpm --filter servermonitor-desktop test` 全绿。
- [ ] 手动冒烟：登录 → 概览 → 审计 → 造一条失败采集 → 看到 offline/stale 告警 → 静默后不再通知。
- [ ] 版本号 0.3.13 → 0.3.14（`package.json`/桌面版本文件按仓库现有脚本），提交 `chore(release): 0.3.14`。
