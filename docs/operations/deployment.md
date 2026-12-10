# 部署与运维（目标方案）

> 当前 `0.5.x` 仍是 Windows Electron 单机模式。本文描述中心服务端模式落地后的目标部署方式；具体镜像、systemd unit 和 Compose 文件将在后续阶段加入 `deploy/`。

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
- 2 vCPU / 2 GB 内存起步，按主机数量增加
- 数据盘单独挂载，保存 SQLite 数据库、日志和备份
- 到被监控服务器 SSH 端口可达

## 3. 配置原则

- 配置通过环境变量或挂载配置文件提供，不写进镜像；
- SSH 私钥、SMTP 密码等敏感值使用只读 secret 挂载；
- 数据库目录必须持久化；
- 时区显式设置为 `Asia/Shanghai`（或实验室实际时区）。

## 4. 安全要求

- 只允许反向代理访问服务端端口；
- 强制 HTTPS，禁用弱 TLS；
- 管理员初始密码首次登录后立即修改；
- 限制 `/metrics` 和 SFTP 等高风险功能，默认关闭；
- 定期备份数据库并验证可恢复性。

## 5. 备份与升级

目标流程：

1. 升级前自动备份数据库；
2. 停止服务或进入维护窗口；
3. 拉取新版本并启动；
4. 健康检查通过后恢复流量；
5. 保留上一版本镜像和数据库备份，支持回滚。

## 6. 监控自身

- `/api/health` 用于存活检查；
- `/metrics` 可接入 Prometheus；
- 日志输出到 stdout，由 Docker / systemd 收集；
- 磁盘空间、数据库大小、采集失败率纳入自监控。

## 7. 待办

- [ ] 增加 Dockerfile 与 Compose
- [ ] 增加 systemd unit
- [ ] 增加备份 / 恢复脚本
- [ ] 增加健康检查与升级文档
- [ ] 服务端去掉 DPAPI / Electron 依赖
