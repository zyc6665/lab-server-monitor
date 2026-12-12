# 架构总览

## 1. 目标

把 ServerMonitor 从“每台客户端各自运行后端并轮询服务器”的单机工具，改造成：

- **一个中心服务端**：唯一负责 SSH 采集、调度、存储、告警和报表；
- **多个客户端**：Electron 客户端通过实验室内部网络访问中心服务端（可信内网可 HTTP，跨网段建议 HTTPS）；
- **一套账号体系**：平台账号关联实验室成员，成员再关联多台服务器账号；按角色和可见范围控制操作与数据。

这样每台被监控服务器只会被中心服务端连接一次，不会因为用户数量增加而重复消耗 SSH、CPU 和网络资源。

## 2. 组件

### 2.1 中心服务端 `apps/server`

职责：

- 调度采集任务（主机指标、磁盘健康、用户、资产、Slurm）
- 采集器把各监控阶段合并为一次 SSH 执行，并按主机缓存 Docker/NVIDIA 能力；缺少工具时跳过相关阶段
- 维护 SSH 连接池与凭据；采集周期之间复用健康连接，凭据/端口变化或 SSH 异常时销毁重建
- 每个采集周期的所有主机快照在一个 SQLite 事务中批量写入；首页与 `/api/overview` 共享 10 秒概览缓存
- 保存 SQLite 数据库、历史、告警、审计、报表
- 提供 REST API 和 SSE 实时事件
- 执行告警规则、升级、通知
- 校验用户身份与 RBAC 权限

运行形态：无界面常驻进程，目标部署为 Linux Docker / systemd；不依赖 Windows 登录用户、DPAPI 或 Electron。`0.5.2` 起可用 `--serve` 在 Linux 直接启动，密钥默认保存为数据目录下的 AES-256-GCM `secrets.key`（0600）；Windows 服务端仍优先使用 DPAPI，配置可迁移密钥后新凭据使用 `SMENC1` 格式。服务端启动时会校验已有加密凭据，密钥缺失或错误时拒绝启动；若数据目录仍含 Windows DPAPI 凭据，在 Linux 上会拒绝启动并提示先在 Windows 迁移。

### 2.2 桌面客户端 `apps/desktop`

职责：

- 登录中心服务端
- 展示主机、告警、报表、终端等界面
- 提供托盘、桌面通知、自动更新
- 不直接轮询被监控服务器，不保存业务数据库

Electron 只支持远程模式：首次启动弹出连接窗口，地址保存到 `userData/client-config.json`；`--server-url` / `SERVERMONITOR_REMOTE_URL` 可覆盖已保存地址，托盘菜单可切换服务器。客户端不启动本地后端、不创建本地业务数据库，安装包也不再携带后端、SQLite 或 `assets`。远程地址会写入开机自启登录项；窗口导航、重定向和 IPC 均校验同源，跨源重定向会被拦截。服务端提供鉴权 SSE 流 `GET /api/events`，推送任务、采集与告警事件；页面仍保留轮询作为兜底，客户端可逐步改为事件驱动刷新。

### 2.3 共享契约 `packages/shared`（规划）

后续抽取 API 请求/响应类型、错误码、枚举和版本常量，供服务端与客户端共同引用，避免两端字段漂移。

## 3. 数据流

```text
被监控服务器
   ▲ SSH（仅中心服务端发起）
   │
中心服务端 ── SQLite
   │  REST（HTTP/HTTPS）+ SSE `/api/events`
   ├── Electron 客户端 A
   ├── Electron 客户端 B
   └── 自动化脚本 / Prometheus
```

- 客户端刷新数据只读 API，不触发采集；外部看板可用只读 API 令牌（仅 GET/HEAD，令牌哈希入库）；
- 采集周期由服务端统一配置；
- 告警由服务端产生并推送，客户端只负责展示和操作。

## 4. 认证与权限

- 登录：用户名 + 密码，服务端会话 Cookie（HttpOnly、SameSite；HTTPS 代理下可开 Secure）；
- 角色：`admin` / `operator` / `viewer`；
- 身份三层：`web_users`（平台登录）1:1 `members`（实验室成员）1:N `server_account_links`（服务器账号）；服务器账号按登录名、别名、邮箱、学号精确匹配，冲突/未匹配由管理员处理；
- 可见范围 `scope`：`all` 查看全部主机，`self` 只能查看自己关联的服务器账号；普通 `viewer` 默认 `self`，登录后进入“我的服务器”，服务端同时限制其页面与 API 访问范围；
- 会话撤销：`web_users.session_version` 在停用、改密、角色/范围/成员变更时递增，签名 cookie 携带版本，认证中间件逐请求校验，旧会话立即失效；停用成员还会联动禁用平台账号并忽略其服务器账号，重新启用需管理员逐项恢复；
- 权限在 `apps/server/src/web/middleware/authorize.ts` 收口；远程终端 / SFTP 仅已登录的 `admin`；
- 所有写操作进入审计日志；
- 首次部署通过一次性 setup 流程创建管理员；默认仅 loopback，远程初始化需 `SERVERMONITOR_SETUP_TOKEN`。反向代理场景可设置 `SERVERMONITOR_TRUST_PROXY`，默认不信任转发头。

## 5. 管理员操作中心

- `/operations` 仅 `admin` 可访问，聚合待处理告警、异常/过期任务、账号匹配冲突与未匹配、磁盘 warning/critical、无平台账号的成员，以及最近审计和账号操作；
- 数据直接复用告警、任务、成员链接、磁盘健康、审计和账号操作的存储读取函数，不建立第二套状态；
- 页面每 30 秒刷新，API 为 `GET /api/operations`；普通成员与 `viewer` 不可访问。

## 6. 部署边界

- 中心服务端不暴露数据库文件；
- 服务定位为实验室内部工具，只允许实验室网段访问 API 端口，不映射公网；跨网段访问时使用反向代理 + HTTPS；
- 提供 Dockerfile / Compose 与 systemd unit；数据库、日志、备份和 `secrets.key` 都放在持久化数据目录；
- `/healthz` 只表示进程存活，`/readyz` 校验数据库、schema 版本、关键表和数据目录；
- 备份通过 SQLite 在线备份 API，包含数据库、`secrets.key`、配置和 manifest；恢复前保留安全副本；
- 客户端只保存服务端地址和会话，不保存 SSH/SMTP 凭据。

## 6. 演进阶段

1. **工程规范化**：CI、目录、README、发布流程（已完成）
2. **服务端解耦**：去掉 Electron/DPAPI 强绑定，支持无界面运行（`0.5.4` 完成基础能力：`--serve`、持久化 host、跨平台密钥、密钥校验、优雅退出、远程 setup）
3. **远程客户端**：Electron 远程模式已支持 CLI/环境变量接入（进行中），已补同源导航/IPC、远程自启动、健康探测；后续增加连接设置界面并让更多页面消费 SSE 事件
4. **成员身份与多用户**：成员/平台账号/服务器账号匹配、`scope=self` 已覆盖我的服务器、主机列表/详情和告警，主机详情用户表只保留本人账号；成员支持课题组/年级/身份分类，账号执行器已覆盖开通、重置、docker、/data、停用与恢复，并支持按主机组/标签与成员分类批量计划和执行；平台账号支持批量创建；不接 LDAP
5. **服务端运维**：Docker Compose、systemd、在线备份/恢复、`/readyz` 和升级前自动备份已完成；后续按需补外部对象存储或异地备份

- 报表由服务端定时任务生成并通过 SMTP 发送；`report_subscriptions` 可按 `daily/weekly/monthly/executive` 追加收件人，发送时与 SMTP 默认收件人合并去重。
