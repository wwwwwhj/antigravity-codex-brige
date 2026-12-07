# 变更日志

本文件按版本记录项目的重要变更，最新版本列在最前。

**每次发版须按 [AGENTS.md](AGENTS.md) 同步更新 `CHANGELOG.md`、`package.json`、`plugin/plugin.json`、`src/server/index.ts` 和 `README.md` 中的版本号（依赖变更时同步更新 `package-lock.json`），在 `main` 的发版提交上创建带附注的 SemVer Git Tag `vX.Y.Z`，并在用户要求推送发版时将 `main` 和对应 tag 一并推送。**

## [0.6.0] - 2026-12-07

### 新增功能

- **同对话复用 Codex 会话**。开启后，同一 AGY 对话中目录、沙箱权限、角色和模型一致的新任务可以续跑最近完成的会话。运行中的同上下文任务按并发溢出策略串行排队或阻止，排队任务启动时重新选取会话。切换主题时可传 `resume_session: false` 单次开启新会话。
- **空闲换新**。`conversationSessionReuse` 默认 `false`。`conversationSessionIdleMinutes` 默认 `60`，支持 `0..1440` 的整数。达到空闲阈值后自动开启新会话，设为 `0` 则不限空闲时长。可在面板「设置 → 编排与闭环」中配置。

### 升级说明

- 更新到 v0.6.0 后运行 `npm run install-plugin`，然后在 Antigravity 的 **MCP Servers** 中重启或刷新 `codex-bridge_codex_bridge`。
- 可直接沿用旧版 `settings.json`。缺少的新字段会按默认值补齐，需要时可在设置页启用同对话复用。

## [0.5.0] - 2026-12-07

### 新增功能

- **独立工作树模式**（`worktreeMode`，默认关闭）。写任务自动创建同级 Git worktree。使用 v2/v3 `package-lock.json` 的 npm 项目会离线准备依赖，跳过生命周期脚本。发生冲突时自动交由 Codex 修复，验收通过后快进合入目标分支并清理任务工作树。
- **Codex 额度水位与限流可视化**。展示 5 小时（5h）和 7 天（7d）额度窗口、重置倒计时、代理与限流错误分类及来源归因。**后台自动扫描默认关闭**，额度随 Bridge 派发的任务会话更新。侧边栏、总览卡片和设置页均提供「手动刷新」（`app_refresh_quota`），也可开启「自动扫描本机 Codex 额度」（15 秒节流）。

### 修复与加固

- 工作区写锁识别父子目录、嵌套仓库和子模块的重叠，同时允许独立 linked worktree 和同前缀兄弟目录并行运行。
- 服务重启清理孤儿进程时校验进程启动时间（`pidStartTime`），避免 PID 复用导致误杀。Windows 派发任务时异步采集启动时间，避免阻塞 MCP 事件循环。
- 成功路径在宿主机验收命令结束后采集 `git diff`。取消验收时仍保留本轮已落盘的变更视图。
- 修复额度开关保存失败时错误提示被覆盖的问题。设置页明确扫描范围为 `CODEX_HOME` 下的 `sessions` 目录（默认 `~/.codex/sessions`），关闭开关仅停止额度后台扫描，手动刷新、Bridge 派发会话的额度更新和按需查看会话快照仍可使用。

### 升级说明

- 新增 `worktreeMode` 和 `observeLocalQuota`，默认均为 `false`。旧版 `settings.json` 可直接沿用，缺少的字段按默认值补齐。
- 执行 `git pull`，如有依赖变更则执行 `npm install`，再执行 `npm run install-plugin`。随后在 Antigravity 的 **MCP Servers** 中重启或刷新 `codex-bridge_codex_bridge`。

## [0.4.0]

- 重构工作台界面，提供会话快照查看器和实时终端查看器。
- 提供分角色预设与模板套装、桌面 Sidecar 完成通知，以及会话级严格闭环钩子。
