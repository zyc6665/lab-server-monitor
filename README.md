# ServerMonitor 实验室服务器监控平台

ServerMonitor 是面向实验室服务器集群的监控与巡检工具：通过 SSH 采集 Linux 主机的 CPU、内存、磁盘、GPU、用户、Slurm 队列等状态，提供告警、容量预测、审计、报表和桌面客户端。

当前版本 **0.11.0**。桌面客户端已改为**纯远程客户端**：它不启动本地后端、不创建本地业务数据库，只连接实验室中心服务端。生产服务端默认启用 **纯 API 模式**（`SERVERMONITOR_API_ONLY=1`），不再提供浏览器页面，只保留 `/api/*`、`/healthz`、`/readyz` 和 `/metrics`。

## 目标架构

```text
                    ┌──────────────────────────────┐
                    │        中心服务端            │
                    │  - 唯一采集调度器 / SSH 连接  │
                    │  - SQLite 历史、告警、审计    │
                    │  - REST API + SSE 实时推送    │
                    │  - 多用户 RBAC / 会话         │
                    └──────────────┬───────────────┘
                                   │ HTTP/HTTPS（内网可 HTTP）
                    ┌──────────────┴───────────────┐
                    │      Electron 桌面客户端       │
                    │  - 只读展示 / 操作入口         │
                    │  - 托盘、桌面通知、自动更新     │
                    │  - 不直接轮询被监控服务器       │
                    └──────────────────────────────┘
```

核心原则：

1. **轮询只发生一次**：中心服务端是唯一调度器，客户端不直接连接被监控服务器，避免重复 SSH 采集。
2. **服务端无界面运行**：中心服务端作为 Linux Docker / systemd 服务运行，不依赖 Windows 登录用户或 DPAPI。
3. **客户端优先**：最终用户使用 Electron 客户端；服务端只提供 API，不把浏览器页面作为主要产品入口。
4. **共享机队 + 成员身份 + 角色权限**：管理员创建平台账号并关联实验室成员；普通成员默认只能看到自己关联的服务器账号，`admin` / `operator` 可查看共享机队。
5. **数据只存一份**：历史、告警、审计和配置都保存在中心服务端，客户端不保存业务数据。

> `0.5.2` 起服务端可在 Linux 无界面运行（`--serve`）；`0.5.3` 起 Electron 可通过 `--server-url` 连接中心服务端；`0.5.4`–`0.5.5` 补齐密钥校验、远程 setup、终端/SFTP 授权、同源隔离与自启动；`0.6.0` 起桌面端只保留远程模式，安装包不再携带后端、SQLite 或本地数据目录；`0.6.1` 优化用户扫描调度与用户历史查询；`0.6.2` 修复超大用户目录导致的 `du` 扫描饥饿，并补齐 schema v5 迁移；`0.6.3` 让后台 `du` 不再超时终止，超大目录会完整读完；`0.6.4` 优化 SQLite 缓存、用户历史覆盖索引与批量写入，并把 schema 升到 v6，确保升级前先备份；`0.6.5` 在界面明确区分文件系统 `df` 与账号目录 `du`；`0.6.6` 批量写入扫描结果并缓存全机队用户增量；`0.7.0` 引入实验室成员、平台账号与服务器账号自动匹配；`0.7.1` 把 `scope=self` 扩展到本人的主机详情与告警，并把主机详情中的用户表收敛到本人账号；`0.7.2` 补齐账号生命周期执行器的停用/恢复、账号策略和操作审计；`0.7.3` 增加 Docker Compose、systemd、在线备份/恢复和 `/readyz` 就绪检查；`0.7.4` 增加全局 SSE 事件流、任务运行统计/历史、采集耗时与慢查询指标；`0.7.5` 收紧普通用户 API 白名单并修复用户操作历史、扫描状态与告警投递台账的越权读取；`0.7.6` 完成全量接口权限审计，敏感只读接口按 admin/operator 分级，普通用户不能再访问服务器账号接口；`0.8.0` 增加成员课题组/年级/身份分类、服务器账号批量生命周期与平台账号批量创建；`0.8.1` 增加管理员操作中心，聚合待处理告警、异常任务、账号匹配与磁盘风险；`0.8.2` 增加全局 sudo 密码（主机未单独配置时生效），并限制普通成员只能使用 `scope=self`；`0.8.3` 增加账号生命周期到期、长期未登录/休眠/孤立账号检测、停用原因与管理员处理视图；`0.8.4` 让停用、改密、角色/范围/成员变更立即撤销旧登录会话；`0.8.5` 让停用成员同时禁用平台账号、撤销会话并隐藏其服务器账号；`0.8.6` 增加按报表类型配置额外收件人的订阅接口；`0.8.7` 增加通知通道自动重试队列，失败通道按指数退避重试并保留 dead 记录；`0.8.8` 把 21 个采集阶段合并为一次 SSH 执行，并按主机缓存 Docker/NVIDIA 能力，缺失工具的服务器不再每轮执行失败命令；`0.8.9` 在主机详情和主机列表可视化采集总耗时、最慢阶段与失败阶段；`0.9.0` 复用跨采集周期的 SSH 连接、让首页与 API 共享概览缓存，并把每轮快照写入合并为单事务；`0.9.1` 增加只读 API 令牌，供看板/脚本在不共享管理员密码/cookie 的情况下读取监控数据；`0.9.2` 完善普通用户自助能力：可修改本人密码、联系邮箱/学号、导出本人服务器 CSV，并确认/备注本人告警。

## 当前已具备的能力

- SSH 多主机采集：CPU、内存、磁盘、负载、网络、GPU、在线用户、进程
- 单次 SSH 批量采集：21 个阶段合并执行，Docker/NVIDIA 能力按主机缓存，缺失工具时跳过相关阶段
- SSH 连接跨采集周期复用：主机凭据/端口变化时自动换新连接，断链后重建；每轮快照写入合并为一个 SQLite 事务
- 只读 API 令牌：管理员可创建仅 GET/HEAD 的访问令牌，明文只显示一次、库中只存哈希，可限定角色/范围/成员/到期
- 普通成员自助：修改本人密码、邮箱/学号、导出本人服务器 CSV，确认/备注本人告警
- 主机可用性、数据陈旧、离线、容量预测告警
- 告警认领 / 指派 / 解决 / 备注、维护窗口、SLA 升级
- 邮件日报 / 周报 / 月报、Webhook、桌面通知
- 磁盘健康趋势、90 天历史曲线、降采样
- 审计日志中心、主机账号监控、资产清单与漂移
- Slurm 队列查看、终端 SSH、SFTP（默认关闭）
- 实验室成员 / 平台账号 / 服务器账号自动匹配，成员可按课题组、年级、身份分类，普通成员 `scope=self` 数据隔离
- 管理员可按主机组/标签和成员分类批量创建、重置、停用、恢复服务器账号，并批量开通平台账号
- 管理员可设置一个加密的全局 sudo 密码，供未单独配置 sudo 的主机轮询使用；单主机 sudo 密码优先
- 平台账号和服务器账号支持到期日；每小时自动停用到期账号，并保留可审计的停用原因
- 停用、改密、角色/范围/成员变更会立即撤销该账号已签发的登录会话
- 停用实验室成员会联动禁用平台账号、撤销会话并忽略其服务器账号；重新启用成员不会自动恢复访问
- 管理员可在“用户与权限 → 生命周期”查看长期未登录、休眠、孤立和已停用账号
- 普通成员固定 `scope=self`，只能看到与自己服务器账号关联的主机；管理员负责服务器清单和账号匹配
- 管理员操作中心：聚合待处理告警、异常任务、账号匹配、磁盘风险和最近活动
- 多账号 RBAC、Prometheus `/metrics`（默认关闭）
- Windows Electron 客户端：托盘驻留、自动更新、NSIS 安装包

## 快速开始（开发环境）

要求：Node.js 22、pnpm 12、Windows（桌面端）或 Linux（中心服务端）。

```powershell
corepack enable
pnpm install

# 后端：类型检查 + 测试 + 构建
pnpm --filter servermonitor-backend typecheck
pnpm --filter servermonitor-backend test
pnpm --filter servermonitor-backend build

# 桌面端
pnpm --dir apps/desktop install --frozen-lockfile --config.strictDepBuilds=false
pnpm --dir apps/desktop test
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop build:main
```

启动开发客户端：

```powershell
pnpm --dir apps/desktop start
```

首次启动会弹出“连接中心服务器”窗口，填写服务端地址（如 `http://192.168.1.10:8080`）。服务端需先通过 `POST /api/setup` 完成管理员初始化（或由已有管理员创建账号），随后在「设置 → 主机与 SSH」添加服务器。

### 无界面服务端

```bash
cd apps/server
pnpm build
SERVERMONITOR_DATA_DIR=/var/lib/servermonitor \
SERVERMONITOR_HOST=0.0.0.0 \
SERVERMONITOR_PORT=8080 \
node dist/main.cjs --serve
```

也可以使用 CLI：`node dist/main.cjs --serve --data-dir /var/lib/servermonitor --host 0.0.0.0 --port 8080`。
`--serve` 默认使用持久化的「设置 → 系统」监听地址（默认 `0.0.0.0`）。服务端与桌面客户端是两个独立程序，客户端不再启动任何本地服务。

首次初始化管理员时，`POST /api/setup` 默认只允许本机访问。若要在另一台机器上完成首次设置，先设置一次性令牌：

```bash
SERVERMONITOR_SETUP_TOKEN=<随机长字符串> node dist/main.cjs --serve ...
curl -k -X POST https://<服务端>:18443/api/setup \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<至少8位密码>","confirm":"<至少8位密码>","setup_token":"<随机长字符串>"}'
```

设置令牌后，本机与远程的首次设置请求都必须携带该令牌。设置 `SERVERMONITOR_TRUST_PROXY=loopback`（或 `1`/`true`）后，Express 才会信任反向代理传来的 `X-Forwarded-For`；默认不信任。由 HTTPS 反向代理提供服务时可再设置 `SERVERMONITOR_COOKIE_SECURE=1`，让会话 Cookie 只走 HTTPS。

也可以在服务器本机直接创建管理员，不需要启动 HTTP 服务：

```bash
SERVERMONITOR_ADMIN_PASSWORD='<至少8位密码>' \
  node dist/main.cjs --init-admin --data-dir /var/lib/servermonitor --username admin
```

### 远程客户端模式

桌面端是纯远程客户端：

```powershell
# 打包后的客户端（不带参数会弹出连接窗口）
ServerMonitor.exe

# 也可用命令行或环境变量覆盖已保存的地址
ServerMonitor.exe --server-url https://monitor.example.com
$env:SERVERMONITOR_REMOTE_URL = "https://monitor.example.com"
pnpm --dir apps/desktop start
```

首次启动会要求填写中心服务端地址，并保存到 Electron `userData/client-config.json`；托盘菜单可随时“切换中心服务器”。客户端只接受干净的 `http(s)` 源地址，不创建本地业务数据库，也不打包后端；登录、采集、历史和告警都来自中心服务端。实验室可信内网可直接使用 `http://192.168.x.x:8080`，客户端会在非回环 HTTP 时输出警告；跨网段或不完全可信的网络仍建议使用 HTTPS。开启「开机自启」时，当前远程地址会一并写入登录项，下次登录仍连接同一服务端。

## 目录结构

```text
apps/
  server/                 # 中心服务端 / 采集器 / REST API / 模板页面
    src/
      collect/            # SSH 采集与解析
      storage/            # SQLite 数据访问与迁移
      alerts/             # 告警规则、引擎、升级
      runtime/            # 调度任务与运行时接线
      web/                # Express 路由、中间件、页面
    test/                 # 单元 / 集成 / 差分测试
    assets/               # 模板与前端静态资源
  desktop/                # Electron 桌面客户端（apps/desktop）
    src/main/             # 主进程、托盘、更新、生命周期
    scripts/              # 构建脚本
    electron-builder.yml  # NSIS 打包配置

docs/
  API.md                  # 自动生成的 HTTP API 清单
  architecture/           # 架构与关键决策
  operations/             # 部署、备份、升级
  plans/archive/          # 历史实施计划（只读归档）
  superpowers/            # 历史规格与验收记录

scripts/                  # 版本同步等仓库级脚本
deploy/                   # Dockerfile、Compose、systemd unit 与部署说明
```

## 常用命令

| 命令 | 说明 |
| --- | --- |
| `pnpm test` | 后端全部测试 |
| `pnpm typecheck` | 后端类型检查 |
| `pnpm lint` | 后端代码规则检查 |
| `pnpm test:desktop` | 桌面端测试 |
| `pnpm build` | 后端生产构建 |
| `node scripts/bump-version.mjs desktop <ver>` | 客户端发版：升级 root + desktop 版本（不动服务端） |
| `node scripts/bump-version.mjs server <ver>` | 服务端发版：升级 server 版本并同步 `deploy/` 镜像标签（不动客户端） |
| `node scripts/bump-version.mjs --check` | 校验版本（root 跟随 desktop、deploy 跟随 server） |
| `pnpm --filter servermonitor-backend api:doc` | 重新生成 `docs/API.md` |

## 多用户与权限

| 角色 | 可见范围 | 主机操作 | 告警处理 | 用户 / 系统设置 |
| --- | --- | --- | --- | --- |
| `viewer` | 由 `scope` 决定 | 否 | 否 | 否 |
| `operator` | 全部主机 | 是 | 是 | 否 |
| `admin` | 全部主机 | 是 | 是 | 是 |

`scope` 是平台账号的可见范围：`all` 可查看全部主机，`self` 只能查看自己关联的服务器账号、这些主机的详情与告警；主机详情里的用户表也只保留本人账号。新建的 `viewer` 默认 `scope=self`，登录后进入“我的服务器”；管理员可以在“用户与权限”中改为 `all`。权限由 `apps/server/src/web/middleware/authorize.ts` 统一收口；未授权 API 返回 `403 {"error":"forbidden","required":...}`，页面跳转首页。

### 实验室成员与服务器账号

- **实验室成员**表示真实的人（如“张三”），可以关联多个平台登录名和多个服务器账号；同一个人在不同服务器的 `zhangsan`、`zs` 会合并到同一成员。
- **平台账号**用于登录客户端，保存密码哈希、角色和可见范围；管理员创建账号时可以同时创建或选择成员。
- **服务器账号匹配**从用户扫描结果读取账号，并按登录名、成员别名、邮箱、学号精确匹配；唯一命中自动关联，多个命中进入“冲突”，无命中进入“未匹配”，管理员可手工关联、忽略或重新匹配。系统账号（uid < 1000、nologin、root 等）默认忽略。
- “我的服务器”按当前登录账号关联的成员实时计算，不再依赖全局 `member_account`；旧配置仍作为兼容回退。

### 自助注册与批量操作

- **邀请码自助注册**：管理员在「设置 → 自助注册」开启并设置邀请码后，用户在客户端登录页用邀请码即可自助注册，立即得到一个 `viewer` / `scope=self` 账号（只能查看本人关联的服务器）；注册后按邮箱/学号自动匹配服务器账号。关闭或更换邀请码即可控制注册。实现见 `apps/server/src/web/routes/registration.ts`。
- **批量操作**：主机清单支持勾选多台后批量设置「允许账号写入 / 分组 / 标签」；管理员「容器认领审核」支持多选后批量通过/驳回；成员「我的容器」支持勾选多个运行中容器一次提交多条认领申请。

## 数据与安全

- 数据库：SQLite（WAL），默认位于数据目录；生产环境必须定期备份。
- 凭据：只保存在中心服务端。Linux 服务端使用 AES-256-GCM，密钥保存在 `<数据目录>/secrets.key`（权限 0600），必须和数据库一起备份。配置密钥后（`SERVERMONITOR_SECRET_KEY` base64/hex 或 `SERVERMONITOR_SECRET_KEY_FILE`），Windows 服务端上新写入的凭据也使用可迁移的 `SMENC1` 格式；旧 DPAPI 数据只能在 Windows 上读取。桌面客户端不保存业务凭据。
- 传输：本项目定位为实验室内部工具，可信内网可直接 HTTP；跨网段访问或网络不完全可信时，应由反向代理提供 HTTPS，并设置 `SERVERMONITOR_TRUST_PROXY` 与 `SERVERMONITOR_COOKIE_SECURE=1`。不要把服务端直接暴露到公网。
- 首次设置：`POST /api/setup` 默认仅本机可访问；远程初始化必须设置一次性 `SERVERMONITOR_SETUP_TOKEN`，并在 JSON 请求体里携带 `setup_token`。启用 `SERVERMONITOR_TRUST_PROXY` 后，未携带令牌的请求会被拒绝。
- 远程终端 / SFTP：仅已登录的 `admin` 账号可用，权限在服务端校验。
- 敏感配置不进入仓库：`.env`、`config.yaml`、`secrets.key`、私钥和数据库文件均被 `.gitignore` 排除。
- 安全问题请按 [SECURITY.md](SECURITY.md) 私下报告，不要公开提交可利用细节。

## CI / 发布

- `.github/workflows/ci.yml`：每次 push / PR 执行版本校验、lint、类型检查、测试、覆盖率、构建与生产依赖审计。
- `.github/workflows/codeql.yml`：JavaScript / TypeScript 静态安全扫描。
- `.github/workflows/release-windows.yml`：推送 `v*` 标签后打包 NSIS 安装包并发布 GitHub Release。
- `.github/dependabot.yml`：每周检查 npm 与 GitHub Actions 依赖更新。

发布流程、分支与提交规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 服务端部署

- Docker Compose：见 [`deploy/README.md`](deploy/README.md) 与 [`deploy/docker-compose.yml`](deploy/docker-compose.yml)；
- systemd：`deploy/systemd/servermonitor.service`；
- 健康检查：`/healthz` 为存活，`/readyz` 检查数据库、schema 与数据目录；
- 备份/恢复：`apps/server/scripts/backup.mjs` / `restore.mjs`，备份包含数据库与 `secrets.key`；
- 升级：先备份、停服务、替换镜像/`dist`、启动并确认 `/readyz`。

## 文档索引

- [架构总览](docs/architecture/overview.md)
- [部署与运维](docs/operations/deployment.md)
- [CI 与发布](docs/operations/ci.md)
- [HTTP API](docs/API.md)
- [版本规则](docs/VERSIONING.md)
- [更新日志](CHANGELOG.md)

## 许可

内部实验室项目，暂未声明开源许可证；对外分发前请先补充许可证与合规说明。
