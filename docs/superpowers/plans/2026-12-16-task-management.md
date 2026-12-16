# 定时任务管理 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox syntax.

**目标**　让管理员在任务页管理全部内置任务，清楚知道改了什么、何时生效、下次何时运行。

**架构**　现有 Scheduler 继续持有运行锁和历史。新增任务目录描述配置与依赖，服务端生成可编辑字段和执行时间预览。现有设置字段沿用原存储，新参数进入 SQLite 的 app_settings。

**技术栈**　TypeScript、Express、better-sqlite3、React、Electron、Vitest。

**设计依据**　[实验室平台设计](../specs/2026-12-16-lab-operations.md)。下文路径以仓库根目录为基准。

## 全局约束

- 截图中有 12 项。另有按配置注册的 monthly-report 和 backup。保留任务英文 ID、现有运行记录、手动运行接口和旧客户端字段。首次升级继承当前有效计划。未启用项在新管理界面仍可找到。
- 管理员可修改，按现有权限查看运行记录。每项提供启停、调度、专属参数、未来三次执行时间、恢复默认和变更记录。界面按任务能力展示字段，发送、清理、账号到期等有副作用的操作需要明确的运行确认。预览只计算时间。
- 所有时间在界面标注实验室时区。周一为 0、周日为 6，客户端展示中文星期。月报日期沿用 1–28 日。运行中修改只影响后续执行。常规 collect 与大屏实时采样独立，编辑时注明两者的更新频率。暂停保留当前轮次，阻止自动触发。暂停账号到期处理、备份或清理时提示具体影响。手动运行仍检查权限和依赖。

## 任务目录

| 分组及任务 | 当前节奏或来源 | 抽屉中的专属参数 |
|---|---|---|
| 常规巡检 collect | 采集间隔，截图为 10 分钟 | 并发数、阶段重试 0–3 次、主机范围 |
| 磁盘巡检 disk-poll | 磁盘采集间隔，截图为 24 小时 | 主机、sudo 开关、健康规则 |
| 账号扫描 user-scan | 账号扫描间隔，截图为 1 小时 | 主机、占用统计周期、占用超时、命令超时，展示扫描进度 |
| 资产盘点 inventory | 每 6 小时 | 主机范围、单机超时 |
| 账号生命周期 account-lifecycle | 每小时 | 到期通知提前天数、到期处理说明。账号有效期仅影响新建策略 |
| 通知重试 alert-delivery-retry | 每分钟 | 每批 1–500 条，默认 50，展示待重试数 |
| 告警升级 alert-escalate | 每分钟 | 警告和严重等级等待时间、接收人 |
| 容量预测 capacity-alert | 每 6 小时 | 提前预警天数、主机范围 |
| 日报 daily-report | 每日，截图为 09:00 | 主题、管理层摘要、收件人及订阅来源 |
| 周报 weekly-report | 每周，截图为周五 16:00 | 星期、时间、繁忙和空闲阈值、主题及订阅 |
| 月报 monthly-report | 目前每小时检查发送窗口 | 改为每月指定日和时间，主题及订阅 |
| 数据清理 prune | 每小时 | 各类保留期限、每主机点数、日志保留小时，展示预计影响 |
| 存储采样 storage-sample | 每 24 小时 | 每日采样时间、趋势保留天数，当前 180 天，每日一条 |
| 数据库备份 backup | 关闭、每日或每周 | 执行时间、星期、保留 1–60 份、最近成功时间 |

## 重点回归

1. 未启用或缺少 SMTP、主机等依赖时，能找到任务并看到原因。
2. 两个管理员同时编辑，旧版本提交应返回冲突。
3. 长扫描跨周期或修改参数时，同名任务最多一个执行实例。
4. 实验室时区与容器时区不同时，周五、月初、重启补跑时间一致。
5. 旧设置页保存其他字段，已定制的任务参数依然生效。

---

### A1　任务目录与兼容读取

**文件**　新增 `apps/server/src/runtime/task-catalog.ts`，修改 `apps/server/src/runtime/wiring.ts`、`apps/server/src/web/routes/tasks.ts`、`apps/server/src/web/routes/registry.ts`。

**接口**　`GET /api/system/tasks/config` 返回 `{revision, timezone, items}`。每项含 `name, label, group, enabled, availability, reason, schedule, parameters, fields, defaults`。availability 取 ready、paused、blocked。fields 给出单位、枚举、范围和当前值来源，只暴露允许编辑的参数。

- [ ] 在 `apps/server/test/web/tasks.test.ts` 添加 `lists all built-ins with dependency reasons`，断言关闭月报、备份仍返回 14 项，缺 SMTP 显示原因，普通成员无管理接口权限。
- [ ] 运行 `pnpm --dir apps/server exec vitest run test/web/tasks.test.ts`，确认新接口用例失败。
- [ ] 建立唯一目录，分别计算启用意愿与依赖。运行时注册项从目录生成，沿用现有任务列表响应。区分调度器未启动、缺少扫描目标与管理员暂停。
- [ ] 重跑上述用例并核对目录与 `buildScheduledTasks` 全部名称，提交 `feat(tasks): expose configurable task catalog`。

### A2　保存、预览与配置兼容

**文件**　新增 `apps/server/src/config/task-settings.ts`，修改 `apps/server/src/config/service.ts`、`apps/server/src/config/schema.ts`、`apps/server/src/runtime/schedule-time.ts`、`apps/server/src/web/routes/tasks.ts`，复用 `apps/server/src/storage/settings.ts`。

**接口**　`POST /api/system/tasks/:name/preview` 和 `PUT /api/system/tasks/:name/config` 接受 `{revision, enabled, schedule, parameters}`。schedule 为 interval + seconds，或 daily/weekly/monthly + hhmm 及相应 weekday/day_of_month。返回标准化配置、下三次 UTC 时间、依赖和生效范围。

- [ ] 新增 `apps/server/test/config/task-settings.test.ts`，覆盖 stale revision → 409、非法参数 → 400、预览零写入、保留未提交字段、旧客户端写入后版本失效和配置原子回滚。
- [ ] 运行 `pnpm --dir apps/server exec vitest run test/config/task-settings.test.ts`，先观察失败。
- [ ] 让已有 monitoring、report、alerts、user_monitoring、disk_health 参数继续使用各自的权威字段。仅新参数保存在 task_schedules 分区。对已存字段做递归合并和白名单校验，兼容原分区写入接口。版本取有效调度配置摘要，事务内核对。审计记录操作者、时间和变更字段，排除密钥。
- [ ] 共用下一次触发计算。月报改用实验室时区月历触发，去掉每小时检查十分钟窗口的限制。已有备份和存储采样保留旧间隔，用户选择固定时间后才转为日历调度。
- [ ] 重跑配置测试和 `pnpm --dir apps/server exec vitest run test/diff/http/write-flow-diff.test.ts`，通过后提交 `feat(tasks): validate and preview versioned schedules`。

### A3　运行时应用与同名互斥

**文件**　修改 `apps/server/src/runtime/scheduler.ts`、`apps/server/src/runtime/wiring.ts`、`apps/server/src/alerts/delivery-retry.ts`、`apps/server/src/storage/storage-samples.ts`、`apps/server/src/web/routes/settings.ts`、`apps/server/src/web/composition.ts`。

**接口**　`Scheduler.replaceTasks(tasks: ScheduledTask[], tz: string): void` 替换后续调度表。保存前编译完整候选任务集，事务成功后替换，重新计算唤醒时间。两种保存入口都走同一路径。

- [ ] 在 `apps/server/test/runtime/scheduler.test.ts`、`apps/server/test/runtime/wiring.test.ts` 加假时钟用例。检查扫描中暂停再恢复、同一轮配置切换、重启后已发送不再发、周五 16:00 和月初 09:05 的预览与实际触发一致。
- [ ] 运行 `pnpm --dir apps/server exec vitest run test/runtime/scheduler.test.ts test/runtime/wiring.test.ts` 复现旧调度器的缺口。
- [ ] 保留运行锁、在途 Promise、历史和后台扫描。触发前重新核对当前任务版本，跳过旧队列。重算共享告警引擎时保留冷却与连续超限状态。针对目录每一行验证修改值实际传入任务，包括主机过滤、超时、重试批量和保留期限。
- [ ] 保存和恢复默认本身不触发执行。周期任务过期最多补一次，报表核对周期内成功记录。历史中区分失败、重启中断、跳过和执行成功。
- [ ] 重跑 `pnpm --dir apps/server exec vitest run test/runtime test/web/tasks.test.ts`，通过后提交 `feat(tasks): apply schedules without duplicating active runs`。

### A4　桌面端与验收

**文件**　修改 `apps/desktop/src/renderer/views/TasksView.tsx`、`apps/desktop/src/renderer/views/SettingsView2.tsx`、`apps/desktop/src/renderer/api-types.ts`、`apps/desktop/src/renderer/ui-kit.css`，新增 `apps/desktop/src/renderer/views/TaskSettingsDrawer.tsx`，更新 `docs/API.md`。

- [ ] 新建 `apps/desktop/test-unit/task-settings.test.ts`，断言星期 4 显示周五、0 显示周一，暂停、依赖不足、运行中有不同提示，冲突时保留草稿，旧服务端仍可查看任务。
- [ ] 运行 `pnpm --dir apps/desktop exec vitest run test-unit/task-settings.test.ts`，确认失败。
- [ ] 列表按巡检、账号、告警、报表、维护筛选，默认显示中文名，英文 ID 可搜索。每行提供「设置」「立即运行」「记录」。右侧抽屉依次呈现计划与启停、专属参数、下三次运行、变更摘要。保存后刷新该行。长扫描显示本轮进度、起始时间与上次中断原因。
- [ ] 原设置中的调度字段改为同一编辑器入口，邮件凭据、Webhook 和全局连接设置留在系统设置。旧服务端返回 404 时保留原编辑方式。
- [ ] 重跑桌面测试，用截图中的 12 项及 2 项未启用任务验收。完成设计文档列出的全量验证后提交 `feat(desktop): manage task parameters and schedules`。
