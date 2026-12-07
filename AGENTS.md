# 仓库协作规则

## 版本升级与 Git Tag 规范

1. 仅在明确执行版本升级或发版时更新版本号。常规开发、局部修复和文档调整默认不升版、不打 tag。
2. 每次发版都要同步更新 `CHANGELOG.md`、`package.json`、`plugin/plugin.json`、`src/server/index.ts` 和 `README.md` 中的版本号。依赖有变更时同步更新 `package-lock.json`。
3. 发版前必须通过 `npm run typecheck && npm test && npm run build`。
4. 在 `main` 上以 `release: vX.Y.Z — <摘要>` 格式提交发版 commit 后，必须在该提交上创建带附注的 SemVer Git Tag `vX.Y.Z`，命令为 `git tag -a vX.Y.Z -m "Release vX.Y.Z"`。创建前先确认本地和远端均不存在同名 tag，禁止覆盖已推送的远端 tag。
5. 用户要求推送发版到远端时，必须将 `main` 和对应 tag 一并推送，例如 `git push origin main --follow-tags` 或 `git push origin main vX.Y.Z`，确保 `main` 上的发版提交有明确的版本标记。

## 协作与回归护栏

- 修改前查阅 [LESSONS.md](LESSONS.md) 中与本次改动相关的经验和回归护栏。
- 标准验证命令为 `npm run typecheck && npm test && npm run build`。
