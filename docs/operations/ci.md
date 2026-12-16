# CI 与发布流程

## 1. 目标

- `main` 始终可构建、可测试、可回滚；
- 每次 push / PR 自动跑同一套门禁；
- 发布只由受保护的 `v*` 标签触发；
- 依赖漏洞在进入主分支前被拦截（至少生产依赖）。

## 2. 工作流

### `ci.yml`

触发：所有分支 push（忽略 `v*` 标签）、Pull Request、手动触发。

| Job | 运行环境 | 内容 |
| --- | --- | --- |
| `server` | `windows-latest` | 版本一致性、安装、lint、类型检查、测试 + 覆盖率、构建、生产依赖审计 |
| `desktop` | `windows-latest` | 安装、测试、类型检查、单元测试、构建主进程、生产依赖审计（阻塞） |

服务端覆盖率报告作为 `server-coverage` artifact 保存 7 天。原生模块（better-sqlite3）和 Electron 打包依赖 Windows，因此当前两个 Job 都跑 Windows；后续服务端容器化后可增加 Linux Job。

### `codeql.yml`

触发：`main` push、PR、每周一、手动。

使用 GitHub CodeQL 扫描 JavaScript / TypeScript，结果进入 Security 面板。

### `release-windows.yml`

触发：推送 `v*` 标签或手动输入版本。**只发布桌面客户端，不涉及服务端**（服务端独立版本、单独部署，见 [部署文档](deployment.md) 与 [版本规则](../VERSIONING.md)）。

1. `test` Job 作为发布门禁：版本校验（`bump-version.mjs --check`）、服务端 lint/类型检查/测试、桌面测试/类型检查；
2. `build-and-release`：`bump-version.mjs desktop <version>` 只升级客户端版本、安装桌面端依赖、构建 Electron 主进程、electron-builder 打 NSIS 包（不构建或打包服务端）；
3. 校验 `Setup.exe`、`latest.yml`、`.blockmap` 与 sha512；
4. 发布 GitHub Release，自动更新依赖 `latest.yml`。

### `dependabot.yml`

每周一检查：
- 根工作区依赖；
- `apps/desktop` 依赖；
- GitHub Actions。

依赖更新走 PR，必须通过完整 CI 后才合并。

## 3. 分支保护建议

在 GitHub 仓库设置中为 `main` 开启：

- Require a pull request before merging；
- Require status checks to pass：`Server (lint + typecheck + test + build)`、`Desktop (test + typecheck + build)`、`Analyze JavaScript/TypeScript`；
- Require branches to be up to date before merging；
- Do not allow force pushes；
- 至少 1 人 review（单人项目可先只保留状态检查）。

## 4. 密钥与权限

- CI 默认 `contents: read`；
- 发布工作流单独声明 `contents: write`；
- CodeQL 需要 `security-events: write`；
- 不在 CI 日志中打印 token、私钥、数据库内容；
- 发布使用 `GITHUB_TOKEN`，无需额外 PAT。

## 5. 本地等价命令

```powershell
pnpm version:check
pnpm test:scripts
pnpm lint
pnpm typecheck
pnpm test
pnpm --dir apps/desktop test
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop build:main
pnpm audit --prod --audit-level high --registry=https://registry.npmjs.org
```

### Windows 本地内测打包

如果 NSIS 在生成卸载程序时执行临时 `Setup.exe` 失败，日志出现 `ERR_ELECTRON_BUILDER_CANNOT_EXECUTE` 和 `Exit code: null`，可将输出目录直接指定为短英文路径。映射盘可能被构建工具还原到原始路径。以下命令从仓库根目录执行，假设临时目录是可写的英文路径。

```powershell
$out = Join-Path $env:TEMP ("LiaoLab-" + [guid]::NewGuid().ToString("N"))
pnpm.cmd --dir apps/desktop build:main
if ($LASTEXITCODE) { throw "桌面端构建失败" }
pnpm.cmd --dir apps/desktop exec electron-builder --win nsis --x64 --publish never "--config.directories.output=$out"
if ($LASTEXITCODE) { throw "NSIS 打包失败，请勿分发临时文件" }
Get-ChildItem -LiteralPath $out
```

按 `release-windows.yml` 校验 `latest.yml` 中的文件名和 SHA-512，确认同名 `.blockmap` 已生成。将同一次构建的安装包、差分文件和更新清单一起保留。验证图标时，可直接解包检查安装器、卸载器和主程序的 Windows 图标资源，以及 `app.asar` 内的 `dist/renderer/liaolab.png`。

## 6. 常见失败

| 现象 | 处理 |
| --- | --- |
| `ERR_PNPM_OUTDATED_LOCKFILE` | 在对应目录执行 `pnpm install` 后提交 lockfile |
| `ERR_PNPM_IGNORED_BUILDS` | 在 `pnpm-workspace.yaml` 的 `allowBuilds` 中显式允许该包 |
| 审计 405 / 无法访问 | 使用 `--registry=https://registry.npmjs.org` |
| 桌面打包缺少连接页 | 确认 `apps/desktop/dist/connect.html` 存在；`pnpm build:main` 会从 `src/main/connect.html` 复制 |
| 测试找不到仓库根 | 确认 `findRepoRoot` 从 `apps/server` 向上查找 `pnpm-workspace.yaml` 与 `apps/server/src/storage` |

## 7. 后续增强

- [ ] 服务端 Linux 容器构建 Job
- [ ] 端到端桌面冒烟（启动安装包并访问健康接口）
- [ ] 覆盖率阈值门禁
- [ ] 发布前自动生成 Release Notes
- [ ] 构建产物签名与校验
