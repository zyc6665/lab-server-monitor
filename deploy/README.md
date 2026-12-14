# 部署方式

服务端支持两种部署方式：Docker Compose（推荐）和 systemd。两种方式都使用
`apps/server/dist/main.cjs --serve`，数据目录必须持久化。

生产部署默认启用 `SERVERMONITOR_API_ONLY=1`：服务端只提供 `/api/*`、健康检查和
`/metrics`，浏览器访问 `/`、`/login` 等页面统一返回 JSON 404，不再提供网页版。
nginx 仍然保留，用于 HTTPS/TLS、SSE 和反向代理。

首次初始化也走 JSON API（远程初始化需先设置 `SERVERMONITOR_SETUP_TOKEN`）：

```bash
curl -k -X POST https://<服务器>:18443/api/setup \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"<至少8位密码>","confirm":"<至少8位密码>","setup_token":"<SERVERMONITOR_SETUP_TOKEN>"}'
```

桌面客户端随后通过 `POST /api/auth/login` 登录。

也可以在容器内直接创建管理员，不依赖 HTTP 初始化：

```bash
docker compose exec -e SERVERMONITOR_ADMIN_PASSWORD='<至少8位密码>' \
  servermonitor node /app/dist/main.cjs --init-admin --data-dir /data --username admin
```

若只是开发调试需要临时恢复旧网页版，可显式设置 `SERVERMONITOR_API_ONLY=0`。

## Docker Compose

```bash
cd deploy
./certs/gen-cert.sh .          # 仅在还没有证书时执行一次（自签名，825 天）
docker compose build
docker compose up -d
docker compose logs -f servermonitor
```

- API 入口：`https://<服务器>:18443/api`。证书是自签名的，桌面客户端首次
  连接会提示不受信任，确认继续即可；换成正式证书的方法见下。浏览器访问
  `https://<服务器>:18443/` 只会得到 JSON 404，这是纯 API 模式的预期行为。
- `http://<服务器>:18080` 只做 308 跳转到 `https://<服务器>:18443`。
- 应用容器只发布到 `127.0.0.1:8080`，局域网不能直接访问明文端口；TLS 由
  `nginx` 服务（`deploy/nginx/servermonitor.conf`）终结。不与其他组共用的
  系统 nginx（占用 :443）冲突。
- 证书放在 `deploy/certs/server.crt` 与 `deploy/certs/server.key`，已被
  `.gitignore` 忽略。有 DNS 域名后改用正式证书（把证书放到同一路径即可），
  并在 `servermonitor.conf` 中打开 HSTS。
- 数据目录：`deploy/data`（SQLite、`secrets.key`、配置、备份）。
- 首次初始化：默认只允许本机访问 `POST /api/setup`。在服务器上直接请求
  `http://127.0.0.1:8080/api/setup`，或在 `deploy/.env` 设置
  `SERVERMONITOR_SETUP_TOKEN=<随机字符串>` 后通过
  `https://<服务器>:18443/api/setup` 提交 JSON（`setup_token` 放在请求体内）。
- 健康检查：`/healthz` 只检查进程；`/readyz` 检查数据库、schema 和目录可写。
- 升级前备份：

  ```bash
  docker compose exec servermonitor node /app/scripts/backup.mjs --data-dir /data
  docker compose exec servermonitor ls /data/backups
  ```

- 恢复（先停止服务）：

  ```bash
  docker compose stop servermonitor
  docker compose run --rm servermonitor node /app/scripts/restore.mjs \
    --data-dir /data --backup /data/backups/servermonitor-YYYYMMDD-HHMMSS-000
  docker compose up -d
  ```

`secrets.key` 与数据库必须一起备份；只复制数据库会导致服务器上的 SSH/SMTP
凭据无法解密。

## systemd

```bash
# 1. 安装到 /opt/servermonitor（示例）
sudo useradd --system --home /var/lib/servermonitor --shell /usr/sbin/nologin servermonitor
sudo mkdir -p /opt/servermonitor /var/lib/servermonitor /etc/servermonitor
sudo chown -R servermonitor:servermonitor /var/lib/servermonitor
sudo rsync -a --delete ./ /opt/servermonitor/

# 2. 构建（需要 Node 22 与 pnpm）
cd /opt/servermonitor
pnpm install --frozen-lockfile
pnpm --filter servermonitor-backend build

# 3. 安装 unit
sudo cp deploy/systemd/servermonitor.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now servermonitor
sudo systemctl status servermonitor
```

可选环境文件 `/etc/servermonitor/servermonitor.env`：

```dotenv
SERVERMONITOR_SETUP_TOKEN=change-me
# SERVERMONITOR_TRUST_PROXY=loopback
# SERVERMONITOR_COOKIE_SECURE=1
```

## 备份与恢复

从仓库运行：

```bash
node apps/server/scripts/backup.mjs --data-dir /var/lib/servermonitor --keep 7
node apps/server/scripts/restore.mjs \
  --data-dir /var/lib/servermonitor \
  --backup /var/lib/servermonitor/backups/servermonitor-...
```

备份使用 SQLite 在线备份 API，服务运行时也可以执行。恢复要求先停止服务；
检测到 `runtime.json` 会拒绝，除非使用 `--force` 处理崩溃残留。
恢复前会把当前数据库复制到 `backups/pre-restore-<时间>/`。

## 升级检查

启动时会自动执行 schema 迁移，迁移前写入 `backups/`。升级步骤：

1. `node scripts/backup.mjs`
2. 停止服务
3. 替换 `apps/server/dist` 或拉取新镜像
4. 启动服务并访问 `/readyz`

`/readyz` 返回 503 时不要继续放流量：响应中的 `checks` 会指出数据库、
schema 版本、关键表或数据目录的问题。
