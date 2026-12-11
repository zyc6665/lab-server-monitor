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

## 3. 无界面启动

```bash
cd /opt/servermonitor
# 构建需要 esbuild 等 devDependency，先做完整安装，不要先 --prod
pnpm install --frozen-lockfile
pnpm build
cd apps/server
SERVERMONITOR_DATA_DIR=/var/lib/servermonitor \
SERVERMONITOR_HOST=0.0.0.0 \
SERVERMONITOR_PORT=8080 \
node dist/main.cjs --serve
```

- 只用内网时可直接绑定 `0.0.0.0`，但应配合主机防火墙只允许实验室网段访问 8080；若前面有反向代理，服务端改为绑定 `127.0.0.1`。
- 首次启动会在数据目录创建 SQLite 数据库和 `secrets.key`；若数据库已含 `SMENC1` 凭据而密钥丢失，服务端会拒绝启动，不会静默生成新密钥。
- 远程完成首次管理员设置时设置 `SERVERMONITOR_SETUP_TOKEN`，并访问 `/setup?token=...`；设置后本机与远程都必须携带令牌。未设置时 `/setup` 只接受无转发头的本机连接；启用 `SERVERMONITOR_TRUST_PROXY` 后，带 `X-Forwarded-For` / `X-Real-IP` / `Forwarded` 的请求一律拒绝，因此反向代理部署务必设置令牌。
- 使用反向代理时设置 `SERVERMONITOR_TRUST_PROXY=loopback`（或代理地址），否则审计/限流看到的是代理 IP；HTTPS 代理再设置 `SERVERMONITOR_COOKIE_SECURE=1`。
- `/healthz` 用于免登录存活检查，`SERVER_URL=` / `SERVER_HOST=` 会输出到 stdout；详细健康信息仍由登录后的 `/api/system/health` 提供。
- 服务端收到 `SIGTERM` / `SIGINT` 后会停止调度器并关闭 HTTP；SSE / 终端连接最多等待 3 秒，随后强制断开，适合 systemd / Docker 的默认停止流程。
- 桌面客户端：首次启动弹出连接窗口，填写 `http://192.168.1.10:8080` 并保存到 `userData/client-config.json`；也可用 `ServerMonitor.exe --server-url ...` 或 `SERVERMONITOR_REMOTE_URL` 覆盖。托盘菜单可切换服务器。客户端不启动本地后端、不创建本地业务数据库，安装包不携带后端与 SQLite。可信内网允许 HTTP；跨网段或不可信网络建议 HTTPS。
- 远程终端和 SFTP 仅对已登录的 `admin` 角色开放；`operator` / `viewer` 不可用。关闭登录（`dashboard.auth.enabled=false`）也不会向匿名访客开放终端。

## 4. 配置原则

- 配置通过环境变量或挂载配置文件提供，不写进镜像；
- SSH 私钥、SMTP 密码等敏感值使用只读 secret 挂载；
- 数据库目录必须持久化；
- 时区显式设置为 `Asia/Shanghai`（或实验室实际时区）。

## 5. 安全要求

- 用防火墙只允许实验室网段访问服务端端口，不要把端口映射到公网；
- 可信内网可 HTTP；跨网段或不可信网络使用 HTTPS，并配置 `SERVERMONITOR_TRUST_PROXY` / `SERVERMONITOR_COOKIE_SECURE`；
- 远程首次设置必须使用 `SERVERMONITOR_SETUP_TOKEN`，设置完成后从环境中移除；
- 管理员初始密码首次登录后立即修改；
- 限制 `/metrics` 和 SFTP 等高风险功能，默认关闭；远程终端 / SFTP 仅已登录的 `admin` 可用；
- 定期备份数据库并验证可恢复性。

## 6. 备份与升级

目标流程：

1. 升级前自动备份数据库；
2. 停止服务或进入维护窗口；
3. 拉取新版本并启动；
4. 健康检查通过后恢复流量；
5. 保留上一版本镜像和数据库备份，支持回滚。

## 7. 监控自身

- `/healthz` 用于存活检查；
- `/metrics` 可接入 Prometheus；
- 日志输出到 stdout，由 Docker / systemd 收集；
- 磁盘空间、数据库大小、采集失败率纳入自监控。

## 8. 备份与密钥

- 数据目录同时包含 `servermonitor.db`、`logs/`、`backups/` 和 `secrets.key`；
- `secrets.key` 用于解密 Linux 服务端保存的 SSH/SMTP/会话凭据，丢失后无法恢复，必须与数据库一起备份；
- 不要把 `secrets.key` 提交到 Git 或放进公开镜像层；Linux 上文件权限必须是 `0600`，权限过宽会拒绝启动；
- 显式设置 `SERVERMONITOR_SECRET_KEY_FILE` 时文件必须已存在，服务端不会在错误路径上自动创建新密钥；
- 迁移到另一台机器时，数据库和 `secrets.key` 必须成对迁移；Windows DPAPI 凭据不能直接在 Linux 解密，必须先在 Windows 上配置 `SERVERMONITOR_SECRET_KEY(_FILE)` 并重新保存凭据，或在 Windows 上完成迁移后再复制数据目录。

## 9. 成员与平台账号

- 管理员在“用户与权限”创建平台账号，可同时创建实验室成员；学生账号默认 `viewer` + `scope=self`，登录后只能看到“我的服务器”、本人关联主机的详情/告警，主机详情里的用户表也只保留本人账号。
- “账号匹配”从用户扫描结果自动关联服务器账号：登录名、成员别名、邮箱、学号唯一精确命中自动生效；冲突或未匹配需要管理员确认。系统账号默认忽略。
- 账号写操作支持创建、重置密码、加入 docker、创建 `/data`、停用和恢复；停用只锁定并让账号过期，不删除家目录或 `/data`，离校回收需管理员人工确认数据处置。每次执行都会写入操作审计。
- 如需查看全部主机，把账号 `scope` 改为 `all`；远程终端/SFTP 仍只对 `admin` 开放。
- 本版本不接 LDAP/统一认证；成员与账号均在平台内维护。

## 10. 待办

- [ ] 增加 Dockerfile 与 Compose
- [ ] 增加 systemd unit
- [ ] 增加备份 / 恢复脚本
- [ ] 增加健康检查与升级文档
