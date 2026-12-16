# 部署与运维

> `0.5.2` 起服务端已支持 Linux 无界面运行。本文按“实验室内部网络、不暴露公网”的部署方式编写；镜像与 systemd unit 仍计划放入 `deploy/`。

## 1. 推荐拓扑

```text
实验室内部网络
        │ HTTP（可信内网）或 HTTPS（跨网段 / 不可信网络）
  反向代理（可选：Nginx / Caddy）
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

## 3. Docker Compose（推荐）

部署文件在仓库 `deploy/`：

```bash
cd deploy
cp .env.example .env          # 如不存在可跳过，直接设置环境变量
docker compose build
docker compose up -d
docker compose logs -f servermonitor
```

- 数据目录：`deploy/data`，包含 SQLite、`secrets.key`、日志和备份；
- 镜像以非 root 的 `node` 用户运行，根文件系统只读，只有 `/data` 与 `/tmp` 可写；
- 首次设置：默认只允许本机访问 `/setup`。推荐在 `deploy/.env` 设置
  `SERVERMONITOR_SETUP_TOKEN=<随机字符串>`，然后访问
  `http://<服务器>:8080/setup?token=<随机字符串>`；或通过 SSH 隧道访问
  `http://127.0.0.1:8080/setup`；
- 容器健康检查使用 `/readyz`，失败时 Docker 会显示 unhealthy；
- 升级：先备份，再 `docker compose build && docker compose up -d`；旧镜像保留用于回滚。
  服务端版本号在 `apps/server/package.json`，独立于客户端；服务端有代码改动时先运行
  `node scripts/bump-version.mjs server <version>`（会自动同步 `deploy/` 的镜像标签），再构建部署。
  纯客户端发版不涉及这里。

镜像内已包含 `backup.mjs` / `restore.mjs`：

```bash
docker compose exec servermonitor node /app/scripts/backup.mjs --data-dir /data
docker compose exec servermonitor ls /data/backups

# 恢复前先停止服务
docker compose stop servermonitor
docker compose run --rm servermonitor node /app/scripts/restore.mjs \
  --data-dir /data --backup /data/backups/servermonitor-YYYYMMDD-HHMMSS-000
docker compose up -d
```

## 4. systemd

假设代码位于 `/opt/servermonitor`，数据位于 `/var/lib/servermonitor`：

```bash
sudo useradd --system --home /var/lib/servermonitor --shell /usr/sbin/nologin servermonitor
sudo mkdir -p /opt/servermonitor /var/lib/servermonitor /etc/servermonitor
sudo chown -R servermonitor:servermonitor /var/lib/servermonitor
sudo rsync -a --delete ./ /opt/servermonitor/
cd /opt/servermonitor
pnpm install --frozen-lockfile
pnpm --filter servermonitor-backend build
sudo cp deploy/systemd/servermonitor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now servermonitor
```

unit 默认使用 `/opt/servermonitor/apps/server/dist/vendor/node_modules` 作为
`NODE_PATH`，并通过 `/etc/servermonitor/servermonitor.env` 提供可选配置：

```dotenv
SERVERMONITOR_SETUP_TOKEN=change-me
# SERVERMONITOR_TRUST_PROXY=loopback
# SERVERMONITOR_COOKIE_SECURE=1
```

## 5. 手工前台启动

```bash
cd /opt/servermonitor
# 构建需要 esbuild 等 devDependency，先做完整安装，不要先 --prod
pnpm install --frozen-lockfile
pnpm --filter servermonitor-backend build
SERVERMONITOR_DATA_DIR=/var/lib/servermonitor \
SERVERMONITOR_HOST=0.0.0.0 \
SERVERMONITOR_PORT=8080 \
NODE_PATH=/opt/servermonitor/apps/server/dist/vendor/node_modules \
node apps/server/dist/main.cjs --serve
```

- 只用内网时可直接绑定 `0.0.0.0`，但应配合主机防火墙只允许实验室网段访问 8080；若前面有反向代理，服务端改为绑定 `127.0.0.1`。
- 首次启动会在数据目录创建 SQLite 数据库和 `secrets.key`；若数据库已含 `SMENC1` 凭据而密钥丢失，服务端会拒绝启动，不会静默生成新密钥。
- 远程完成首次管理员设置时设置 `SERVERMONITOR_SETUP_TOKEN`，并访问 `/setup?token=...`；设置后本机与远程都必须携带令牌。未设置时 `/setup` 只接受无转发头的本机连接；启用 `SERVERMONITOR_TRUST_PROXY` 后，带 `X-Forwarded-For` / `X-Real-IP` / `Forwarded` 的请求一律拒绝，因此反向代理部署务必设置令牌。
- 使用反向代理时设置 `SERVERMONITOR_TRUST_PROXY=loopback`（或代理地址），否则审计/限流看到的是代理 IP；HTTPS 代理再设置 `SERVERMONITOR_COOKIE_SECURE=1`。
- 服务端收到 `SIGTERM` / `SIGINT` 后会停止调度器并关闭 HTTP；SSE / 终端连接最多等待 3 秒，随后强制断开。
- 桌面客户端首次启动弹出连接窗口，填写 `http://192.168.1.10:8080` 并保存到 `userData/client-config.json`；也可用 `ServerMonitor.exe --server-url ...` 或 `SERVERMONITOR_REMOTE_URL` 覆盖。托盘菜单可切换服务器。客户端不启动本地后端、不创建本地业务数据库。

## 6. 配置原则

- 配置通过环境变量或挂载配置文件提供，不写进镜像；
- SSH 私钥、SMTP 密码等敏感值使用只读 secret 挂载；
- 数据库目录必须持久化；
- 时区显式设置为 `Asia/Shanghai`（或实验室实际时区）。

## 7. 安全要求

- 用防火墙只允许实验室网段访问服务端端口，不要把端口映射到公网；
- 可信内网可 HTTP；跨网段或不可信网络使用 HTTPS，并配置 `SERVERMONITOR_TRUST_PROXY` / `SERVERMONITOR_COOKIE_SECURE`；
- 远程首次设置必须使用 `SERVERMONITOR_SETUP_TOKEN`，设置完成后从环境中移除；
- 管理员初始密码首次登录后立即修改；
- 全局 sudo 密码只保存在 `app_secrets`（加密），设置页只显示“已配置/未配置”；单主机 sudo 密码优先，备份数据库即可保留；
- 普通成员固定 `scope=self`，只能查看与其服务器账号关联的主机；服务器清单与账号匹配仅管理员可编辑；
- 账号到期后由每小时任务自动停用平台账号、忽略服务器账号；到期处理只改变状态，不删除家目录或 `/data`；
- 停用、改密、角色/可见范围/成员变更会立即撤销该账号已签发的登录会话，无需等待 cookie 到期；
- 停用实验室成员会联动禁用平台账号并忽略其服务器账号；重新启用成员不会自动恢复访问，需管理员逐项确认；
- 限制 `/metrics` 和 SFTP 等高风险功能，默认关闭；远程终端 / SFTP 仅已登录的 `admin` 可用；
- Docker 镜像使用非 root、只读根文件系统与 `no-new-privileges`；systemd unit 开启 `ProtectSystem=strict`、`ProtectHome`、`NoNewPrivileges`。

## 8. 健康检查

- `/healthz`：进程存活，不访问数据库，适合 liveness probe；
- `/readyz`：检查 SQLite 可读、`user_version` 与代码 schema 版本一致、关键表存在、数据目录可写；任一失败返回 503，适合 readiness probe 与容器健康检查；
- `/api/events`：鉴权 SSE 事件流（任务、采集、告警），客户端断线后自动重连；
- `/metrics`：可选 Prometheus 指标，默认关闭；除主机/告警指标外，还包含任务运行/失败次数、任务与采集耗时、用户历史慢查询计数；
- `/api/system/health`：登录后的详细系统状态。

升级后如果 `/readyz` 返回 503，不要恢复流量；响应中的 `checks` 会指出数据库、schema、表或目录问题。

## 9. 备份、恢复与升级

数据目录包含 `servermonitor.db`、`logs/`、`backups/` 和 `secrets.key`。

```bash
# 在线备份，默认保留 7 份
node apps/server/scripts/backup.mjs --data-dir /var/lib/servermonitor --keep 7

# 恢复（先停止服务）
node apps/server/scripts/restore.mjs \
  --data-dir /var/lib/servermonitor \
  --backup /var/lib/servermonitor/backups/servermonitor-...
```

备份行为：

- 使用 SQLite 在线备份 API，服务运行时也可执行；
- 备份目录包含数据库、`secrets.key`、`config/config.yaml`、`config/.env`（存在时）和 `manifest.json`；
- 备份后做 `integrity_check` 并记录 schema 版本、大小和 SHA-256；
- 默认清理旧的 `servermonitor-*` 备份，保留最新 N 份。

恢复行为：

- 服务运行中（存在 `runtime.json`）会拒绝恢复；崩溃残留可确认后用 `--force`；
- 恢复前把当前数据库复制到 `backups/pre-restore-<时间>/`；
- 校验备份数据库完整性后再替换，并清理旧的 `-wal` / `-shm`；
- `secrets.key` 与数据库必须成对恢复，否则 SSH/SMTP/会话凭据无法解密。

升级流程：

1. 执行一次备份；
2. 停止服务；
3. 替换 `apps/server/dist` 或拉取新镜像；
4. 启动服务；
5. 访问 `/readyz`，通过后再恢复流量；
6. 保留上一版本镜像和备份用于回滚。

启动时自动执行 schema 迁移，迁移前会写入 `backups/`。`secrets.key` 用于解密 Linux 服务端保存的 SSH/SMTP/会话凭据，丢失后无法恢复；Linux 上权限必须是 `0600`。迁移到另一台机器时数据库和 `secrets.key` 必须成对迁移；Windows DPAPI 凭据不能直接在 Linux 解密，必须先在 Windows 上配置 `SERVERMONITOR_SECRET_KEY(_FILE)` 并重新保存凭据。

## 10. 成员与平台账号

- 管理员在“用户与权限”创建平台账号，可同时创建实验室成员；学生账号默认 `viewer` + `scope=self`，登录后只能看到“我的服务器”、本人关联主机的详情/告警，主机详情中的用户表只保留本人账号。
- “账号匹配”从用户扫描结果自动关联服务器账号：登录名、成员别名、邮箱、学号唯一精确命中自动生效；冲突或未匹配需要管理员确认。系统账号默认忽略。
- 成员可维护课题组、年级和身份（学生/老师/外部/其他）；“批量账号”页可按主机/主机组/标签和成员分类生成服务器账号计划，逐项确认后执行，也可为没有登录的成员批量创建平台账号。
- 账号写操作支持创建、重置密码、加入 docker、创建 `/data`、停用和恢复；停用只锁定并让账号过期，不删除家目录或 `/data`，离校回收需管理员人工确认数据处置。每次执行都会写入操作审计。
- 如需查看全部主机，把账号 `scope` 改为 `all`；远程终端/SFTP 仍只对 `admin` 开放。
- 本版本不接 LDAP/统一认证；成员与账号均在平台内维护。

## 11. 运维检查清单

- [x] Dockerfile 与 Compose
- [x] systemd unit
- [x] 备份 / 恢复脚本
- [x] `/readyz` 健康检查
- [x] schema 升级前自动备份
- [ ] 外部对象存储 / 异地备份（按需）

- 报表订阅：通过 `/api/reports/subscriptions` 按 `daily/weekly/monthly/executive` 配置额外邮箱，发送时与 SMTP 默认收件人合并。
