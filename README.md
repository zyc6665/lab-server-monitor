<p align="center">
  <img src="docs/assets/logo.svg" width="96" height="96" alt="LiaoLab ServerMonitor">
</p>

<h1 align="center">LiaoLab ServerMonitor</h1>

<p align="center">
  面向实验室 GPU 服务器集群的<b>监控 · 归属 · 预约 · 告警</b>一体化平台
</p>

<p align="center">
  <img alt="阶段" src="https://img.shields.io/badge/%E9%98%B6%E6%AE%B5-0.x%20%E9%A2%84%E5%8F%91%E5%B8%83-2563eb">
  <img alt="平台" src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%20%7C%20Linux-0f172a">
  <img alt="服务端" src="https://img.shields.io/badge/%E6%9C%8D%E5%8A%A1%E7%AB%AF-Node.js%2022-339933?logo=node.js&logoColor=white">
  <img alt="客户端" src="https://img.shields.io/badge/%E5%AE%A2%E6%88%B7%E7%AB%AF-Electron-47848f?logo=electron&logoColor=white">
  <img alt="数据库" src="https://img.shields.io/badge/%E6%95%B0%E6%8D%AE%E5%BA%93-SQLite-003b57?logo=sqlite&logoColor=white">
</p>

> ⚠️ **预发布（Preview）阶段**：当前处于 `0.x` 预发布，正在实验室小范围试点，暂不进入 `v1.0`。接口、字段与数据结构仍可能调整，请先在测试实例上验证，再用于正式环境。

---

## 这是什么

实验室的 GPU 服务器通常由多个人共用，谁是哪台机器、哪块显卡、哪个容器的"实际使用者"，往往靠群消息和口头确认。LiaoLab ServerMonitor 把这些信息收敛到一个平台：

- **看得见**：一次采集全部主机的 CPU / 内存 / 磁盘 / GPU / 用户 / Docker / Slurm 状态，提供实时大屏与历史曲线。
- **分得清**：把 Linux 账号、平台账号、实验室成员三者关联起来，普通成员只看自己的机器，管理员看全机队。
- **管得住**：GPU 预约、容器归属认领、告警处理、账号生命周期、审计报表，一屏掌握。

一句话：**让实验室的算力分配从"靠问"变成"看得见、说得清"。**

---

## 界面预览

<p align="center">
  <img src="docs/screenshots/dashboard.svg" width="49%" alt="实时监控大屏">
  <img src="docs/screenshots/containers.svg" width="49%" alt="我的容器 · 多选认领">
</p>
<p align="center">
  <img src="docs/screenshots/login.svg" width="60%" alt="登录与邀请码自助注册">
</p>

<p align="center"><sub>以上为界面示意图（已脱敏、非真实数据）。真实截图请见 <a href="docs/screenshots/README.md">docs/screenshots</a>，可按需替换。</sub></p>

> 🎬 **演示视频**：录制好的演示 GIF / 视频放在 [`docs/media`](docs/media/README.md)，可在此处嵌入（建议脱敏后上传）。

---

## 功能亮点

<table>
<tr><td width="50%" valign="top">

### 📊 监控与可视化
- 多主机 SSH 采集：CPU、内存、磁盘、负载、网络、GPU、在线用户、进程
- 单次 SSH 批量采集（多阶段合并），按主机缓存 Docker / NVIDIA 能力
- 实时监控大屏：GPU 利用率 / 温度 / 显存曲线、趋势与进程
- 90 天历史、降采样、容量预测

### 🖥️ GPU 与容器
- GPU 进程识别与归属（账号 / 容器 / 成员）
- 容器归属认领与解绑，成员多选一次提交、管理员批量审核
- 实时 GPU 进程与容器归属解析

</td><td width="50%" valign="top">

### 👥 用户与权限
- 实验室成员 ↔ 平台账号 ↔ 服务器账号自动匹配
- 多角色 RBAC：`admin` / `operator` / `viewer`
- 普通成员 `scope=self`，只看本人关联的主机
- 邀请码自助注册、账号到期与生命周期治理

### 🔔 告警 · 报表 · 运维
- 可用性 / 离线 / 容量 / 磁盘健康告警，认领、指派、维护窗口、SLA
- 邮件日报 / 周报 / 月报、Webhook、桌面通知
- 审计日志、资产清单与漂移、只读 API 令牌

</td></tr>
</table>

---

## 架构一览

<p align="center">
  <img src="docs/assets/architecture.svg" width="82%" alt="架构示意">
</p>

设计原则：

1. **轮询只发生一次** —— 中心服务端是唯一调度器，客户端不直连被监控服务器，避免重复 SSH 采集。
2. **服务端无界面运行** —— 以 Linux Docker / systemd 服务运行，作为纯 API 服务（`SERVERMONITOR_API_ONLY=1`）。
3. **客户端优先** —— 最终用户使用 Windows Electron 客户端；托盘驻留、桌面通知、自动更新。
4. **数据只存一份** —— 历史、告警、审计与配置都在中心服务端；客户端不保存业务数据与凭据。
5. **最小可见** —— 普通成员仅能看到本人关联的服务器，敏感操作在服务端统一鉴权。

---

## 快速上手

### 1. 服务端（Linux / Docker Compose）

```bash
cd deploy
cp .env.example .env        # 按需设置环境变量（如初始 setup 令牌）
docker compose build
docker compose up -d
docker compose logs -f servermonitor
```

- 健康检查：`/healthz`（存活）、`/readyz`（数据库 / schema / 数据目录就绪）。
- 首次初始化管理员：`POST /api/setup`（默认仅本机；远程初始化需设置 `SERVERMONITOR_SETUP_TOKEN`）。
- 详细部署、HTTPS 反代、备份/恢复、systemd 见 [**部署与运维**](docs/operations/deployment.md)。

### 2. 桌面客户端（Windows）

从 [**Releases**](https://github.com/zyc6665/lab-server-monitor/releases) 下载最新 `ServerMonitor-*-Setup.exe` 安装即可；后续版本由客户端**自动检查并下载更新**，退出应用时自动安装。

首次启动填写中心服务端地址（如 `https://monitor.example.com`），登录后可切换服务器、查看监控大屏、认领容器、管理预约等。

### 3. 邀请成员

- 管理员在「设置 → 主机」添加服务器，在「用户与权限」关联成员与账号；
- 需要成员自助加入时，在「设置 → **自助注册**」开启并设置邀请码，成员在客户端登录页用邀请码即可注册（只能看本人关联的服务器）。

---

## 角色与权限

| 角色 | 可见范围 | 主机操作 | 告警处理 | 用户 / 系统设置 |
| --- | --- | --- | --- | --- |
| `viewer` | 由 `scope` 决定 | 否 | 否 | 否 |
| `operator` | 全部主机 | 是 | 是 | 否 |
| `admin` | 全部主机 | 是 | 是 | 是 |

- `scope=self` 的成员只能看到自己关联的服务器账号、这些主机的详情与告警；新建 `viewer` 默认 `scope=self`。
- 权限在 `apps/server/src/web/middleware/authorize.ts` 统一收口，未授权 API 返回 `403`。
- 成员在不同服务器的 `zhangsan`、`zs` 会合并到同一成员；账号按登录名 / 别名 / 邮箱 / 学号自动匹配。

---

## 安全与数据

- **数据**：SQLite（WAL），位于服务端数据目录；生产环境务必定期备份。
- **凭据**：仅存于服务端，使用 AES-256-GCM 加密（密钥 `secrets.key`，权限 0600），须与数据库一同备份；客户端不保存凭据。
- **传输**：定位实验室内部工具，可信内网可直接 HTTP；跨网段建议由反向代理提供 HTTPS，并设置 `SERVERMONITOR_TRUST_PROXY` 与 `SERVERMONITOR_COOKIE_SECURE=1`。**不要直接暴露到公网。**
- **初始化**：`POST /api/setup` 默认仅本机；远程初始化必须带一次性 `SERVERMONITOR_SETUP_TOKEN`。
- **终端 / SFTP**：仅已登录 `admin` 可用，服务端校验。
- 安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

---

## 预发布状态与路线图

当前为 **0.x 预发布**，面向实验室小范围试点；核心能力已就绪，仍在不改变大方向的前提下迭代：

- [x] 多主机采集、实时大屏、历史与容量预测
- [x] 成员 / 账号 / 权限与数据隔离
- [x] GPU 进程与容器归属、GPU 预约与用量统计
- [x] 告警全流程、报表、审计、备份恢复
- [x] 客户端自动更新、邀请码自助注册、批量操作
- [ ] 试点反馈打磨（稳定性、易用性、文档完善）
- [ ] 视反馈评估进入 `1.0` 的时间点

> 版本策略：服务端与客户端**独立版本**，详见 [版本规则](docs/VERSIONING.md)。当前 `0.x`。

---

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [架构总览](docs/architecture/overview.md) | 分层、模块与关键决策 |
| [实时监控与容器归属](docs/architecture/realtime-monitoring.md) | 采样、GPU 预约、容器认领、升级说明 |
| [部署与运维](docs/operations/deployment.md) | Docker / systemd / 备份恢复 / 升级 |
| [CI 与发布](docs/operations/ci.md) | 测试门禁、发布流程 |
| [HTTP API](docs/API.md) | 自动生成的接口清单 |
| [版本规则](docs/VERSIONING.md) | 服务端 / 客户端独立版本 |
| [更新日志](CHANGELOG.md) | 逐版本变更 |

---

## 开发

<details>
<summary>本地开发与常用命令（点击展开）</summary>

要求：Node.js 22、pnpm 12。

```bash
corepack enable
pnpm install

pnpm --filter servermonitor-backend typecheck
pnpm --filter servermonitor-backend test
pnpm --filter servermonitor-backend build

pnpm --dir apps/desktop test
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop build:main
pnpm --dir apps/desktop start   # 启动开发客户端
```

仓库结构：`apps/server`（中心服务端 / 采集 / API）、`apps/desktop`（Electron 客户端）、`deploy/`（Docker / systemd）、`docs/`（文档）。贡献流程与提交规范见 [CONTRIBUTING.md](CONTRIBUTING.md)。

</details>

---

## 许可

内部实验室项目，暂未声明开源许可证；对外分发前请先补充许可证与合规说明。
