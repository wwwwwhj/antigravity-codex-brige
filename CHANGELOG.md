# 变更日志

本文件按版本记录项目的重要变更，最新版本列在最前。

**发版按 [AGENTS.md 的发版流程](AGENTS.md#发版流程) 执行。正式发版时，将对应版本的正文用作 GitHub Release 的中文说明。**

## [0.8.2] - 2026-12-08

### 修复与优化

- **内联任务卡片类 Codex 极简风格重构**。去除冗余外框、彩色状态胶囊和成排元信息药丸，改用 7px 语义状态点、极简纯文本元信息条、直落画布的 Markdown 摘要与统一 1.5px 线宽内联 SVG 图标，完整对齐主工作台的深浅宿主主题体系与高对比操作按钮规范。
- **改动文件整块可折叠（默认收起）**。内联任务卡片的「改动文件」改为默认收起的折叠区块，仅展示文件总数与 `+N / -N` 统计以节省对话流空间；展开后支持目录/文件名分层着色、自定义单色复选框、前 8 项分页展开与按需加载 Diff。
- **摘要安全截断与测试覆盖**。新增 `previewCardSummary` 按 5 行与 260 个完整 Unicode 字符安全截断长摘要，并补充对应单测。

### 升级说明

- 更新到 v0.8.2 后运行 `npm run install-plugin`，并在 Antigravity 的 **MCP Servers** 设置中重启或刷新 `codex-bridge_codex_bridge`。

## [0.8.1] - 2026-12-08

### 新增功能

- **对话内联任务卡片（MCP App）**。`get_codex_task` 新增内联任务卡片视图（`dist/task-card.html`）与 `app_get_task_card` 内部刷新接口，可在对话内直接查看单任务摘要、状态与按需加载的改动文件 diff，并同步纳入构建与插件安装校验。
- **同对话复用上下文阈值换新**。新增 `conversationSessionContextLimitPercent`（默认 `80%`，范围 `0..100`，`0` 表示不限）：上一轮同对话任务上下文占用达到阈值后，下一个新任务自动开启全新 Codex 会话；开启独立工作树时仍复用同步到最新目标分支的干净工作树；同任务返工与「继续执行」不受影响。设置页、`list_codex_presets` 与使用指南同步更新。

### 修复与优化

- **工作树发布与清理 `stdout maxBuffer` 加固**。重构 `checkLocalFiles` 为基于 Git NUL 分隔变更记录的定向逐级文件系统检查，移除全仓 `git ls-files --others` 枚举，彻底解决包含大型 `node_modules` 等忽略目录时发布阶段触发 `stdout maxBuffer length exceeded` 的问题，并补齐空目录、符号链接/Junction 与大小写别名的碰撞保护。工作树清理、洁净检查与写操作统一改为流式排空输出；集成冲突清单上限 50 条并提示查看其余冲突。
- **Diff 预览流式截断**。`LocalGitHelper.collectDiffs` 改为流式读取变更路径至前 40 条后即停，再按字面路径分批查询 `numstat`，避免超大改动清单触发 4 MiB 限制导致预览整页为空。
- **精简新会话提示词输入**。移除 `CodexCliRunner` 启动新会话时隐式注入 `stdin` 的 `【执行进度】` 前缀，保持派发指令所见即所得。
- **文档与护栏更新**。在 `README.md` 前置核心特性与本地官方 CLI 零凭证安全说明，并在 `LESSONS.md` 新增 Git 大输出与工作树本地路径保护经验。

### 升级说明

- 更新到 v0.8.1 后运行 `npm run install-plugin`，并在 Antigravity 的 **MCP Servers** 设置中重启或刷新 `codex-bridge_codex_bridge`。
- 兼容旧版 `settings.json` 与历史任务记录；缺少 `conversationSessionContextLimitPercent` 字段时默认按 `80%` 生效，可在面板「设置 → 编排与闭环」中调整或设为「不限」。

## [0.8.0] - 2026-12-08

### 新增功能

- **Token 用量与缓存命中率**。记录并展示每轮及任务级输入、缓存命中、输出、推理与总 Token 统计，在工作台面板与任务详情中均可查看。
- **工作台交互升级**。新增可点击面包屑、上下文窗口圆环及详情浮层、多轮时间轴分组折叠，并默认收起侧边栏以释放主内容区。
- **同对话写任务复用工作树**。同时开启「独立工作树」与「同对话复用 Codex 会话」时，同一 AGY 对话中目录、权限、角色与模型一致的写任务可在同一工作树内串行续跑并在续跑前对齐最新目标分支，不同对话仍并发隔离；传 `resume_session: false` 可单次开启独立工作树与新会话。空闲超时或关闭任一开关时自动清理干净的空闲工作树，保留带本地改动的工作树。设置页与 `list_codex_presets` 同步完善了相关说明。

### 修复与优化

- **项目内工作树与依赖复用**。任务工作树改为创建在项目根目录的 `.worktree/bridge-<UUID>`（通过仓库本地 Git 排除规则忽略），不再在派发和验收前自动执行离线 `npm ci`，直接复用项目根目录已安装的 `node_modules`，兼容无锁文件项目并减少派发开销。
- **额度扫描与轮询优化**。扩大本机 Codex 额度扫描窗口以覆盖更多近期会话文件；降低面板在空闲及请求失败时的轮询频率；仅在出现实质状态变化时上报执行进度。

### 升级说明

- 更新到 v0.8.0 后运行 `npm run install-plugin`，并在 Antigravity 的 **MCP Servers** 设置中重启或刷新 `codex-bridge_codex_bridge`。
- 兼容旧版 `settings.json` 与历史任务记录；工作树模式若此前依赖自动离线 `npm ci`，请先确保项目根目录已安装所需依赖。

## [0.7.2] - 2026-12-08

### 文档与发版流程

- 在仓库会话中对 Agent 说「发版」，即可完成版本检查、项目验证、发版提交、打 tag 和推送，并发布带中文说明的 GitHub Release。
- 使用指南补充了指定版本和仅本地发版的用法。发版中途失败时，Agent 会核对已完成的提交、tag 和 Release，再从缺失的步骤继续。

## [0.7.1] - 2026-12-08

### 修复与加固

- **Windows 运行中升级**。Antigravity 占用插件目录、导致目录重命名返回 `EBUSY` 或 `EPERM` 时，`scripts/install-plugin.mjs` 会逐文件原子替换，先更新构建产物和嵌套资源，最后更新清单。Antigravity 可在升级期间继续运行。
- **安装回归测试**。覆盖首次安装、目录交换和备份、Windows 文件级回退的更新顺序与清理，以及产物不完整时保留原安装。

### 升级说明

- 更新到 v0.7.1 后运行 `npm run install-plugin`，并在 Antigravity 的 **MCP Servers** 设置中重启或刷新 `codex-bridge_codex_bridge`。

## [0.7.0] - 2026-12-08

### 新增功能

- **本地一键诊断**。通过 `npm run doctor`、`dist/doctor.mjs` 或面板设置页的「一键诊断」，只读检查 Node.js、Codex CLI（含 Windows `.cmd` shim 和 `--no-daemon` 状态）、Git、数据目录锁、Sidecar 与插件产物。
- **跨平台实时终端查看器**。保留 Windows Terminal 和 `conhost.exe` 启动方式，新增 macOS Terminal.app 与 Linux 常见终端的启动回退。
- **按对话批量取消任务**。`cancel_codex_task` 支持传入 `conversation_id`，面板顶栏新增「取消当前对话任务」，可取消该对话中运行与排队的任务。空白和匿名会话 ID 会被拒绝。
- **面板零跳动加固**。侧边栏按工作目录和分支分组排序，同组任务按创建时间降序、ID 升序稳定排列。元数据使用固定网格，提示显示在浮层，继续使用 `default-src 'none'` 严格 CSP。

### 修复与加固

- **Windows Codex 启动**。按 `PATH` 顺序探测并解包 npm/pnpm 的 `.cmd` Node shim，剥离子进程继承的父宿主环境变量。自动探测支持后注入顶层 `--no-daemon`，为 `0xC0000142` 和 `-1073741502` 沙箱初始化失败提供中文排查提示。校验和启动时支持 Windows 批处理启动器，并支持刷新启动器缓存。
- **进程与持久化稳定性**。终止任务或升级时，强杀前用 `sameProcessIdentity` 校验存活进程身份。进程退出后若 stdio 仍未关闭，仅关闭管道以避免误杀复用 PID。服务关闭时排空活动任务，原子持久化草稿和任务状态，隔离严格闭环派发，并分阶段安全升级插件目录。
- **工作树与差异保护**。发布到目标分支前检测分支切换，保护未跟踪和忽略的文件。补齐 `post-merge` 钩子，增加超大 diff 上报提示，并加固 macOS 会话锁和工作树清理。

### 文档与协作规范

- 新增 [LESSONS.md](LESSONS.md) 记录生产经验与回归护栏，在 [AGENTS.md](AGENTS.md) 补充里程碑提交与发版 Tag 规范，精简 README 并将详细指南拆分到 `docs/`。

### 升级说明

- 更新到 v0.7.0 后运行 `npm run install-plugin`，并在 Antigravity 的 **MCP Servers** 设置中重启或刷新 `codex-bridge_codex_bridge`。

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
