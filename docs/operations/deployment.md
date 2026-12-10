# 部署与运维

> `0.5.2` 起服务端已支持 Linux 无界面运行。本文给出当前可用的启动方式，以及后续 Docker / systemd 部署的目标形态；镜像与 unit 文件仍计划放入 `deploy/`。

## 1. 推荐拓扑

```text
Internet / 实验室网络
        │ HTTPS
  反向代理（Nginx / Caddy）
        │ 127.0.0.1:8080
  中心服务端容器 / systemd 服务
        │
  数据卷：/var/lib/servermonitor
        │ SSH
  被监控 Linux 服务器
```

## 2. 主机要求

- Linux（推荐 Debian/Ubuntu LTS 或 Rocky Linux）
- Node.js 22（或后续 Docker 镜像）
- 2 vCPU / 2 GB 内存起步，按主机数量增加
- 数据盘单独挂载，保存 SQLite 数据库、日志和备份
- 到被监控服务器 SSH 端口可达

## 3. 无界面启动

```bash
cd /opt/servermonitor/apps/server
pnpm install --prod
pnpm build
SERVERMONITOR_DATA_DIR=/var/lib/servermonitor \
SERVERMONITOR_HOST=127.0.0.1 \
SERVERMONITOR_PORT=8080 \
node dist/main.cjs --serve
```

- 建议由反向代理监听公网，服务端只绑定 `127.0.0.1`；若直接暴露局域网，显式设置 `SERVERMONITOR_HOST=0.0.0.0` 并配置防火墙。
- 首次启动会在数据目录创建 SQLite 数据库和 `secrets.key`。
- `/healthz` 用于免登录存活检查，`SERVER_URL=` / `SERVER_HOST=` 会输出到 stdout；详细健康信息仍由登录后的 `/api/system/health` 提供。
- 桌面客户端远程连接：`ServerMonitor.exe --server-url https://monitor.example.com`，或设置 `SERVERMONITOR_REMOTE_URL`。远程模式不会启动本地后端，也不创建本地业务数据库；服务端必须由反向代理提供 HTTPS。

## 4. 配置原则

- 配置通过环境变量或挂载配置文件提供，不写进镜像；
- SSH 私钥、SMTP 密码等敏感值使用只读 secret 挂载；
- 数据库目录必须持久化；
- 时区显式设置为 `Asia/Shanghai`（或实验室实际时区）。

## 5. 安全要求

- 只允许反向代理访问服务端端口；
- 强制 HTTPS，禁用弱 TLS；
- 管理员初始密码首次登录后立即修改；
- 限制 `/metrics` 和 SFTP 等高风险功能，默认关闭；
- 定期备份数据库并验证可恢复性。

## 6. 备份与升级

目标流程：

1. 升级前自动备份数据库；
2. 停止服务或进入维护窗口；
3. 拉取新版本并启动；
4. 健康检查通过后恢复流量；
5. 保留上一版本镜像和数据库备份，支持回滚。

## 7. 监控自身

- `/api/health` 用于存活检查；
- `/metrics` 可接入 Prometheus；
- 日志输出到 stdout，由 Docker / systemd 收集；
- 磁盘空间、数据库大小、采集失败率纳入自监控。

## 8. 备份与密钥

- 数据目录同时包含 `servermonitor.db`、`logs/`、`backups/` 和 `secrets.key`；
- `secrets.key` 用于解密 Linux 服务端保存的 SSH/SMTP/会话凭据，丢失后无法恢复，必须与数据库一起备份；
- 不要把 `secrets.key` 提交到 Git 或放进公开镜像层；
- 迁移到另一台机器时，数据库和 `secrets.key` 必须成对迁移。

## 9. 待办

- [ ] 增加 Dockerfile 与 Compose
- [ ] 增加 systemd unit
- [ ] 增加备份 / 恢复脚本
- [ ] 增加健康检查与升级文档
