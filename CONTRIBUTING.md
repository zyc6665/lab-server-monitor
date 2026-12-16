# 贡献指南

## 分支与提交

- `main` 保持可发布、可回滚；不直接提交大改动。
- 功能分支命名：`feat/<short-name>`、`fix/<short-name>`、`chore/<short-name>`。
- 提交信息使用 Conventional Commits：
  - `feat(server): ...`
  - `fix(desktop): ...`
  - `test(...)` / `docs(...)` / `ci(...)` / `refactor(...)`
- 每个可验收改动完成后必须：
  1. 本地通过测试与类型检查；
  2. 提交；
  3. 推送到 `origin`；
  4. 等待 CI 通过。

## 本地门禁

```powershell
pnpm install
pnpm version:check
pnpm test:scripts
pnpm lint
pnpm typecheck
pnpm test
pnpm --dir apps/desktop test
pnpm --dir apps/desktop typecheck
```

提交前至少运行受影响包的命令；涉及版本号时还要跑 `node scripts/bump-version.mjs --check`。

## Pull Request

- 使用 `.github/pull_request_template.md`；
- 说明改动目的、影响范围、验证方式；
- 涉及数据库 schema / API / 权限的改动必须更新文档和迁移测试；
- 不在 PR 中提交 `.env`、数据库文件、私钥、日志或构建产物。

## 版本与发布

服务端与桌面客户端使用**独立版本号**（详见 `docs/VERSIONING.md`）：

- 客户端版本在 `apps/desktop/package.json`，根 `package.json` 跟随它；发版用 `node scripts/bump-version.mjs desktop <version>`；
- 服务端版本在 `apps/server/package.json`，`deploy/` 镜像标签自动跟随；服务端有改动时用 `node scripts/bump-version.mjs server <version>`；
- 客户端发布通过 `v*` 标签触发 `release-windows` 工作流；服务端直接部署到服务器，不走 GitHub 标签；
- 提交前用 `node scripts/bump-version.mjs --check` 校验。

## 目录约定

- 服务端代码：`apps/server`
- 桌面客户端：`apps/desktop`
- 架构文档：`docs/architecture`
- 运维文档：`docs/operations`
- 历史计划：`docs/plans/archive`（只读）
- 新计划：`docs/plans`
