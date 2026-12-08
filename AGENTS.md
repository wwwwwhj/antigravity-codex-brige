# 仓库协作规则

## 发版流程

用户要求执行「发版」时，即授权完成本流程，包括推送 `main` 和本次 tag，以及正式发布 GitHub Release。用户明确要求「仅本地发版」时，执行到创建本地 tag。常规开发、局部修复和文档调整默认不升版、不打 tag、不推送。

1. **确认发布范围**。检查工作区、当前分支和相对 `origin/main` 的本地提交。在 `main` 上发版，必要时先拉取远端并快进。保留未提交的工作，发布范围有分歧或无法确认时说明具体阻塞。正式发版还需确认 `origin` 对应的 GitHub 仓库、Git 推送凭据和已登录且有写权限的 GitHub CLI（`gh auth status`）。
2. **选版本并写中文说明**。以最近的正式版本 tag 为基线检查待发布改动。使用用户指定的版本号，未指定时按 SemVer 判断，兼容修复升 patch、兼容新增功能升 minor、不兼容变更升 major。有待发布改动才创建新版本。同步更新 `CHANGELOG.md`、`package.json`、`plugin/plugin.json`、`src/server/index.ts` 和 `README.md`，依赖有变更时同步更新 `package-lock.json`。在 `CHANGELOG.md` 顶部新增当日版本条目，用中文写用户可感知的变更、必要的升级步骤和兼容性说明。
3. **验证、提交并打 tag**。通过 `npm run typecheck && npm test && npm run build` 后，在 `main` 上提交 `release: vX.Y.Z — <摘要>`。使用 `git tag --list vX.Y.Z` 和 `git ls-remote --tags origin refs/tags/vX.Y.Z` 确认本地和远端均无同名 tag，再在发版提交上执行 `git tag -a vX.Y.Z -m "Release vX.Y.Z"`。远端查询失败时先排除故障。禁止覆盖 tag、强推或将无关改动混入发版。
4. **推送并发布 Release**。执行 `git push origin main vX.Y.Z`。将 `CHANGELOG.md` 对应版本的正文保存到临时 UTF-8 Markdown 文件，作为 GitHub Release 的中文说明。推送成功后运行 `gh release create vX.Y.Z --repo <OWNER/REPO> --verify-tag --title vX.Y.Z --notes-file <临时文件>`，其中仓库取自 `origin`。验证远端 `main` 包含发版提交、tag 指向该提交，并用 `gh release view vX.Y.Z --repo <OWNER/REPO> --json url,tagName,isDraft,body` 核实正式发布状态和中文说明。清理临时文件并汇报版本、验证结果及 Release 链接。
5. **续跑中断的发版**。如已有发版提交、tag 或 Release，先核对版本、提交和已完成步骤，再从缺失步骤继续。tag 已正确推送但 Release 未创建时，直接补建 Release。已发布的 Release 内容如需修改，须由用户明确要求。若遇到权限、验证失败或版本冲突，说明已完成的步骤和具体阻塞。

## 里程碑 Git 提交规范

1. 每完成一个独立可验证的里程碑（功能闭环、加固修复或一组关联文档变更）并通过标准验证命令后，应及时按语义化前缀（`feat:`、`fix:`、`docs:`、`refactor:` 等）提交到 Git，保持提交边界清晰、工作区整洁。
2. 常规里程碑提交默认不升版、不打 tag。需要形成对外版本节点时，按「发版流程」执行。
3. 严禁将未通过验证的半成品或无关临时文件混入里程碑提交。仅在用户明确要求推送或发版时推送远端。

## 协作与回归护栏

- 修改前查阅 [LESSONS.md](LESSONS.md) 中与本次改动相关的经验和回归护栏。
- 标准验证命令为 `npm run typecheck && npm test && npm run build`。
