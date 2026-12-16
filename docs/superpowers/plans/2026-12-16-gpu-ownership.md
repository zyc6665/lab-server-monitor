# GPU 进程、Docker 认领与成员归属 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox syntax.

**目标**　从大屏任一张 GPU 找到占用进程、容器和可联系的成员，确认归属后同步个人作业与预约统计。

**架构**　复用现有 SSH 常驻探针、GPU UUID、实时窗口、SSE 和服务器账号关联。探针只提供事实，中心服务按绑定有效期解析归属。作业历史按观测时的归属分段。

**技术栈**　TypeScript、Python 只读探针、SQLite、Express、React、Electron、Vitest。

**设计依据**　[实验室平台设计及示例](../specs/2026-12-16-lab-operations.md)。路径以仓库根目录为基准。

## 全局约束

- GPU 指标保持原有 1 秒或降级 5 秒采样，作业约 10 秒一次，超过 30 秒标过期。每主机共用一次采集。容器识别仅查询活跃 GPU PID。使用现有权限，避免每秒遍历全机进程或逐 PID 启动 Docker 命令。
- 进程键为主机实例、启动会话、宿主 PID、进程启动时钟刻度。进程与卡的关联再加 GPU UUID。Docker 绑定键为主机实例和完整 64 位容器 ID。名称、短 ID、卡序号仅用于显示或搜索。主机重装、替换或删除再添加时，旧绑定需重新验证。
- 采集事实保留原始 user。只取短进程名、运行时长、显存等必要字段，排除完整命令行、环境变量、挂载路径和容器配置。中心按角色裁剪首屏、流和历史。客户端全屏默认匿名。
- 只有独占容器的有效绑定和明确的宿主账号关联可以归到个人。共享、未认领、冲突、无法读取、过期分别展示。绑定仅用于平台归属，不授予登录、终端、容器控制或主机可见权限。

## 重点回归

1. PID 重用、主机重启、同一进程跨两张卡时峰值不会串用。
2. Docker 不可读、进程采样中途退出、重名重建时仍能正确显示占用或未知。
3. 两名成员同时认领、成员离组、账号过期、容器改名时绑定生命周期准确。
4. 全屏、悬浮提示、切换登录人、断线重连以及解绑后的个人流都符合可见范围。
5. 共享容器、未知作业、同卡多进程和审批跨采样间隔时不会错算预约使用。

---

### B1　获取进程与容器事实

**文件**　修改 `apps/server/src/runtime/live-probe.ts`、`apps/server/src/runtime/live-collector.ts`、`apps/server/src/runtime/telemetry.ts`，对照 `apps/server/src/collect/commands.ts`、`apps/server/src/collect/parsers-text.ts` 的 Docker 名称与 cgroup 解析。新增 `apps/server/src/runtime/container-catalog.ts`。

**接口**　扩展 LiveJob 可选字段 `process_key, process_name, container_id, container_name, container_state`。状态为 host、docker、unresolved、unsupported。完整 ID 和进程键仅在服务内部使用。容器目录提供 `listContainers(host: string): ContainerSnapshot`，含采样时间、质量和已观察到的容器。

- [ ] 在 `apps/server/test/runtime/live-collector.test.ts` 和 `apps/server/test/runtime/telemetry.test.ts` 写固定样本。涵盖 cgroup v1、v2、systemd scope、PID 重用、权限不足、多 GPU、退出竞态、旧探针缺字段。断言同一进程跨卡保留两项，新进程峰值清零。
- [ ] 运行 `pnpm --dir apps/server exec vitest run test/runtime/live-collector.test.ts test/runtime/telemetry.test.ts` 观察新断言失败。
- [ ] 在 active_jobs 已读取启动时间的位置，仅对 GPU PID 读取 cgroup 和短名称。核对启动时间避免进程更替。按进程键缓存 30 秒，退出或探针换代即清除。用脱敏 Linux 样本实测嵌入的 Python 逻辑。
- [ ] 在独立低频路径最多每主机每 60 秒读取一次运行中 Docker 的 ID、名称、状态。失败保留最后成功时间并标过期。无 Docker 访问权时可继续显示 GPU 事实和已解析的短 ID，未验证完整 ID 禁止新绑定。非 Docker 运行时先标「暂不支持」。
- [ ] 逐项容错。作业查询不完整时不能据此声称空闲。已确定的 PID 即使用户名查询失败也保留显存与占用。与既有帧尺寸上限、1024 条作业上限一起测试。
- [ ] 重跑上述命令，核对快速采样没有等待 Docker，提交 `feat(telemetry): identify GPU processes and Docker instances`。

### B2　大屏进程视图与权限

**文件**　修改 `apps/server/src/web/routes/events.ts`、`apps/server/src/runtime/telemetry.ts`、`apps/desktop/src/renderer/telemetry.ts`。在 `apps/desktop/src/renderer/views/` 新增 `GpuProcessPanel.tsx`，修改 `wall-data.ts`、`GpuMatrix.tsx`、`MonitorWall.tsx`、`LiveGpuPanel.tsx`、`gpu-matrix.css`。

**接口**　统一 `visibleSample` 的授权投影。管理员收到短 ID、容器名、服务端生成的容器引用和进程详情，普通观察者默认只见数量及资源汇总。成员只收本人已授权主机上的本人作业。用 `jobs_total` 表达全卡进程数，过滤后的个人列表长度不参与空闲判定。

- [ ] 在 `apps/desktop/test-unit/wall-data.test.ts`、`apps/desktop/test-unit/live-gpu.test.ts`、新增 `apps/server/test/web/job-visibility.test.ts` 覆盖切卡、匿名、过期、部分进程不可见、全屏 tooltip 和断线重连。
- [ ] 运行 `pnpm --dir apps/desktop exec vitest run test-unit/wall-data.test.ts test-unit/live-gpu.test.ts` 与 `pnpm --dir apps/server exec vitest run test/web/job-visibility.test.ts`，确认新增断言先失败。
- [ ] 矩阵卡片只增加一行摘要，如「李同学 等 2 人 · 3 进程」。点卡在原底部面板切换趋势和进程，主机聚焦模式复用进程组件。以 host + UUID 定位，支持键盘切换。多进程显示各自显存、观测峰值、时长和采样年龄。卡级利用率仅在卡级呈现。
- [ ] 作业信息过期或不可用时显示原因及时间。未上线绑定功能时只展示已有账号和容器事实。全屏隐藏姓名、账号、容器、PID、短进程名以及关联的 title 和无障碍文本。退出账号、权限变化后清空缓存。
- [ ] 重跑上述测试，用 8 卡矩阵及 900×640 窗口检查面板，提交 `feat(wall): inspect GPU processes with privacy controls`。

### B3　容器绑定与申请审批

**文件**　修改 `apps/server/src/storage/schema.ts`、`apps/server/src/storage/migrate.ts`、`apps/server/src/web/composition.ts`、`apps/server/src/web/routes/registry.ts`、`apps/server/src/web/middleware/usermode.ts`。新增 `apps/server/src/storage/container-bindings.ts` 和 `apps/server/src/web/routes/containers.ts`。复用 `storage/members.ts` 与 `storage/account-link-requests.ts` 的成员校验和审批模式。

**数据**　从当前 v19 迁到下一个可用 schema 版本。主机实例使用持久标识，主机名只作显示；旧主机首次登记后保持稳定，目标替换需重新确认。新增 container_bindings、container_claims 和 job_owner_segments 三张表。申请类型为 claim 或 release。分段记录使用 live_job_history 原主键、进程键、有效起止时间、成员 ID、绑定 ID 和归属依据，支持 B5 按历史时点查询。绑定记录实例、完整容器 ID、类型、账号关联 ID、成员 ID、起止时间、操作者和原因。共享记录仅存联系人。部分唯一索引约束每个容器只有一条有效绑定，每人每容器只有一条待审申请。

**接口**　管理员使用 `GET /api/containers?host=…`、`POST /api/containers/bindings`、`POST /api/containers/bindings/:id/revoke`、`GET /api/containers/claims`、`POST /api/containers/claims/:id/approve` 或 `reject`。成员使用 `GET /api/my/containers`、`POST /api/my/container-claims` 和 `POST /api/my/container-claims/:id/withdraw`。所有写入使用已有会话、角色授权和 CSRF 校验。

- [ ] 新增 `apps/server/test/storage/container-bindings.test.ts`、`apps/server/test/web/containers.test.ts`。覆盖 v19 升级、重复迁移、同名跨机、改名、重建、争抢、重复审批、失效账号和越权。
- [ ] 运行 `pnpm --dir apps/server exec vitest run test/storage/container-bindings.test.ts test/web/containers.test.ts` 确认初始失败。
- [ ] 成员只在自身有效账号所在主机按精确名称或 ID 提交。服务端从会话取 member_id，解析到已验证的实例，限制请求频率，避免提供全机容器清单。待审申请不产生作业访问权。管理员可直接选定成员和账号，或标记共享。
- [ ] 审核时重新核对成员状态、关联有效期、主机和容器实例。事务内完成审批、唯一性检查、竞争申请失效与审计。重复相同请求幂等，已被他人绑定返回 409。转移先结束旧记录，再建立新记录。
- [ ] 同 ID 重启或改名保留绑定；停止仅标记离线，列表缺失或采集失败不推断删除。同名新 ID 提示重新认领。禁用、到期、离组或账号转移即时停止个人归属与访问。对已存在的关联同时核对成员和账号，避免关联 ID 被复用。
- [ ] 重跑上述测试，用副本核对升级前后的账号与预约行数。提交 `feat(containers): add audited binding and claim approval`。

### B4　管理员与成员操作入口

**文件**　在 `apps/desktop/src/renderer/views/` 新增 `ContainerBindings.tsx`，修改 `UsersView.tsx`、`ProfileView.tsx`、`AccessView.tsx`、`GpuProcessPanel.tsx`，修改 `apps/desktop/src/renderer/App.tsx`、`apps/desktop/src/renderer/api-types.ts`。

- [ ] 在 `apps/desktop/test-unit/users-view.test.ts` 增加主机切换、申请重复提交、待审不可见作业、无有效账号和并发审批冲突用例。运行 `pnpm --dir apps/desktop exec vitest run test-unit/users-view.test.ts` 确认失败。
- [ ] 「服务器用户」保留现有主机标签与分页，增加「账号 / 容器 / 待审核」。账号行显示容器数，点开抽屉查看绑定。容器页按主机筛选运行中、占用 GPU、未绑定、共享、离线。管理员可绑定、纠错、解绑并填写原因。大屏跳转携带主机实例和容器引用，返回时恢复所选显卡。
- [ ] 个人范围当前无法进入全局服务器用户页。在「我的资料」的账号关联旁增加「我的容器」，支持申请、撤回、查看审批结果及申请解绑。解绑申请由管理员确认并记录，复用 claims 的 kind=release。管理端审批队列与「用户与权限」共用数据源。
- [ ] 重跑上述用例，使用两位成员与管理员走通完整申请流程。提交 `feat(desktop): manage container ownership from accounts and GPU detail`。

### B5　统一身份、历史与预约统计

**文件**　新增 `apps/server/src/runtime/job-owner.ts`，修改 `apps/server/src/runtime/live-collector.ts`、`apps/server/src/runtime/telemetry.ts`、`apps/server/src/runtime/live-stats.ts`、`apps/server/src/storage/gpu-reservations.ts`、`apps/server/src/storage/reservation-usage.ts`、`apps/server/src/web/routes/events.ts`、`apps/server/src/web/routes/pages.ts`、`apps/server/src/web/routes/users.ts`、`apps/server/src/web/host-scope.ts`、`apps/desktop/src/renderer/views/MemberHome.tsx`、`apps/desktop/src/renderer/views/resource-watch.ts`、`docs/API.md` 和 `docs/architecture/realtime-monitoring.md`。

**接口**　`resolveJobOwner(job: LiveJob, context: HostOwnership): JobOwner`。按主机、观测时间批量加载绑定，返回 source、member_id、link_id、binding_id 和展示名。source 为 container、account、shared、unclaimed、conflict 或 unknown。使用 B3 的 job_owner_segments，保留期沿用 30 天。

- [ ] 在 `apps/server/test/runtime/live-stats.test.ts`、`apps/server/test/storage/gpu-reservations.test.ts`、`apps/server/test/web/job-visibility.test.ts` 验证两个 root 容器分属两人、宿主 root、共享与未绑定、跨卡、转移时点、撤权和补写历史。
- [ ] 运行 `pnpm --dir apps/server exec vitest run test/runtime/live-stats.test.ts test/storage/gpu-reservations.test.ts test/web/job-visibility.test.ts` 确认新用例失败。
- [ ] 容器进程只按有效的完整 ID 绑定归属。确定是原生进程时，按该主机唯一有效的非 root 账号关联匹配。来源矛盾进入待核对。不得按容器名前缀、预约人、镜像名或 root 猜测。共享容器只提供联系线索。
- [ ] 在作业进入流与统计前附加归属。已批准的变更从下一次新观测生效。个人读取再核当前授权，撤销即断开受影响订阅并清理旧快照。个人历史按观测时的成员与当前授权过滤，旧 root 历史保留未知。服务器用户页标注实时与慢速快照时间，避免双算。
- [ ] 预约按同卡、同成员连续两次可靠观测计时，延续 30 秒上限和时段裁剪。多进程去重，跨卡分别计算。绑定变更时切段，保留原始账号。明确他人占用才触发实名冲突；共享或未知显示「有人占用，归属待确认」，计入忙卡，归属不明区间不判为爽约。
- [ ] 重跑测试并执行设计文档的试点验收。核对过期与未知占比、个人用量和采集开销，提交 `feat(usage): use verified GPU job ownership across views and reservations`。
