# 版本号与发布规则

本文件说明项目版本号的来源与发布约定。

## 1. 服务端与客户端独立版本

服务端和桌面客户端是**两个独立发布的东西**，各自的版本号互不影响：

| 文件 | 作用 | 由谁决定 |
| --- | --- | --- |
| `apps/desktop/package.json` `version` | **客户端版本**：`v*` 发布标签、NSIS 安装包名、`latest.yml`、自动更新 | 客户端发版 |
| `apps/server/package.json` `version` | **服务端版本**：构建时注入 `__APP_VERSION__`，`/api/version`、`/api/system/health` 返回；Docker 镜像标签 | 服务端有代码改动时 |
| `package.json`（根）`version` | 产品伞版本，跟随客户端版本 | 随客户端一起 |

`deploy/Dockerfile` 与 `deploy/docker-compose.yml` 里的镜像标签 `lab-server-monitor:<ver>`
**自动跟随服务端版本**，由版本脚本维护，不需要手改。

> **要点**：客户端发版**不会**改动服务端版本号，因此纯客户端更新**不需要重新部署 k80**。
> 只有当 `apps/server` 代码确实变化、需要发布服务端时，才 bump 服务端版本并重新部署。

## 2. 版本脚本

`scripts/bump-version.mjs` 支持按目标升级：

```bash
# 客户端发版（root + desktop），不动服务端
node scripts/bump-version.mjs desktop 0.22.0

# 服务端发版（server + deploy 镜像标签），不动客户端
node scripts/bump-version.mjs server 0.13.0

# 校验（CI 使用）：三处版本均为合法语义化版本；root 跟随 desktop；deploy 镜像标签跟随 server
node scripts/bump-version.mjs --check
```

（兼容旧用法：`node scripts/bump-version.mjs <version>` 仍会一次性升级全部目标。）

## 3. 客户端发布（GitHub Release）

`.github/workflows/release-windows.yml` 由 `v*` 标签或手动 `workflow_dispatch` 触发：

1. `test` Job 作为门禁：`--check`、服务端 lint/类型检查/测试、桌面测试/类型检查；
2. `build-and-release`：`bump-version.mjs desktop <version>` 只升级客户端版本、构建 Electron 主进程、
   electron-builder 打 NSIS 包、发布 GitHub Release（`Setup.exe` / `latest.yml` / `.blockmap`）。

已安装的客户端通过 electron-updater 自动检查并更新。**服务端不参与此流程。**

## 4. 服务端发布（部署到 k80）

服务端**不通过 GitHub 标签发布**，而是直接部署到服务器：

```bash
# 1) 仅在确实改了 apps/server 时，先升级服务端版本（同时自动更新 deploy 镜像标签）
node scripts/bump-version.mjs server 0.13.0

# 2) 同步到服务器后构建并重启
docker compose build && docker compose up -d
docker compose logs -f servermonitor
```

升级前先备份数据库（容器内 `backup.mjs`），并用 `/readyz`、`/api/version` 验证。

## 5. 约定

1. **发布前必须 bump 对应目标**，并让版本号与即将创建的 Release 标签（客户端）或镜像标签（服务端）一致；
2. **不要手改 deploy 镜像标签**——用 `bump-version.mjs server` 自动同步；
3. **客户端发版不要 bump 服务端版本**——两者独立，避免无谓的 k80 重部署；
4. 提交前跑 `node scripts/bump-version.mjs --check`（CI 也会跑）。
