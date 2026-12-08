# 详细使用与配置指南

## 安装、升级与发版

### 前置条件

- **Node.js 22+**（运行服务端及 `node --experimental-strip-types` 单元测试所需）
- 已安装并完成登录认证的本地官方 **Codex CLI**（或已登录的 **Codex Desktop**，使用其内置 CLI）
- **Antigravity** 客户端

### 安装与本地校验

Agent 一键安装提示词见 [README 快速安装](../README.md#快速安装)。

```bash
git clone https://github.com/wwwwwhj/antigravity-codex-brige.git
cd antigravity-codex-brige

# 安装依赖
npm install

# 类型检查与单元测试
npm run typecheck
npm test

# 构建全部产物并安装插件到 ~/.gemini/config/plugins/codex-bridge
npm run install-plugin
```

`npm run install-plugin` 会构建 `dist/server.mjs`、`dist/hook.mjs`、`dist/completion.mjs`、`dist/viewer.mjs` 与 `dist/app.html`，并将其与 `plugin/` 目录同步复制至 `~/.gemini/config/plugins/codex-bridge`。

安装完成后，请在 Antigravity 的 **MCP Servers** 设置中重启或刷新 `codex-bridge_codex_bridge` 服务（或触发 `RefreshMcpServers`），以加载最新构建的 MCP 服务二进制。

### 升级插件与版本变更

1. 在仓库目录执行 `git pull`。
2. 执行 `npm install` 更新依赖。
3. 执行 `npm run install-plugin` 构建并安装插件。
4. 在 Antigravity 的 **MCP Servers** 中重启或刷新 `codex-bridge_codex_bridge`。

各版本的变更和升级说明见 [CHANGELOG.md](../CHANGELOG.md)。

### 让 Agent 发版

在此仓库的会话中对 Agent 说「发版」，它会按仓库规则确定版本、验证项目、提交并打 tag、推送到 GitHub，再发布带中文说明的 GitHub Release。也可以说「发版 vX.Y.Z」指定版本，或说「仅本地发版」将流程执行到创建本地 tag。正式发版需要 Git 推送权限及已登录的 GitHub CLI。详见 [发版流程](../AGENTS.md#发版流程)。

## 面板入门与常用提示词

**首次打开与配置**

在 Antigravity 对话中发送「打开 Codex Bridge 面板」，确认面板检测到本地 Codex CLI。在「设置」中按需配置模型、推理强度、并发数和委派闭环模式（`strict` / `advisory` / `off`）。也可开启「同对话复用 Codex 会话」来提高连续任务的缓存命中率，或开启「独立工作树」（`worktreeMode`）来隔离新派发的写任务。

**常见使用方式（可直接复制的对话示例）**

1. 委派实现与自动验收、返工

   ```text
   请用 Codex Bridge 把当前仓库的安装和升级说明集中到 README 开篇。完成后运行 git diff --check 验收，并审查改动是否只涉及 README.md。发现问题就派回同一个任务修复，直到验收通过。
   ```

2. 只读代码或需求审核

   ```text
   请用 Codex Bridge 的 codex-review 模板，以只读模式审查当前需求是否可验收，并核对现有代码。只列出发现、对应的文件或需求条目及待确认问题，不修改文件。
   ```

3. 查看状态与面板

   ```text
   请打开 Codex Bridge 面板，并告诉我当前仓库有哪些任务正在运行、排队或等待审查。
   ```

4. 开启同对话复用后切换到无关任务

   ```text
   接下来是一个与前面无关的新任务。请用 Codex Bridge 盘点当前仓库中的文档入口，派发时设置 resume_session=false，单独开启一个新的 Codex 会话。
   ```

**长任务推荐用法**

用 `/goal` 写明长任务的目标、完成条件和验收命令，再通过 Codex Bridge 派发。启用[桌面完成通知 Sidecar](#桌面完成通知配置sidecar)后，使用 `wait_seconds=0` 派发，收到 `nextAction: "end_turn"` 即可结束当前回合。Codex 和宿主验收命令运行完毕后，Sidecar 会自动唤醒原 Antigravity 对话进行审查，发现缺陷时可继续派发返工。

## 桌面完成通知配置（Sidecar）

如需在桌面端享受“派发即结束回合，Codex 完成后自动唤醒原会话审查”的体验，请在 Antigravity App 中启用插件 Sidecar。对应 `~/.gemini/config/config.json` 中的配置项为：

```json
{
  "sidecars": {
    "codex-bridge/completion": {
      "enabled": true
    }
  }
}
```

- 在 Codex 执行期间，请保持 Antigravity App 与 Bridge MCP Server 运行；关闭 MCP Server 会终止其托管的活跃任务。
- 详情可参考官方 [Google Sidecar configuration](https://antigravity.google/docs/sidecars)。
- 面板会显示每轮运行的桌面通知投递状态（`pending` / `unconfirmed` / `sent` / `read` / `failed`）；若 Sidecar 重启，会自动补发尚未投递的完结结果；若投递因 App 退出失败，可在对应桌面会话中直接要求 Antigravity 审查面板中显示的 `task_id`。

### 派发与等待

- **桌面 Sidecar 通知（`codex-bridge/completion`）**：桌面端默认 `wait_seconds=0` 派发后，Bridge 会确认 Sidecar 就绪并返回 `nextAction: "end_turn"`，让 Antigravity 结束当前回合。待 Codex 执行与宿主验收命令全部完成后，Sidecar 通过 `agentapi send-message` 精确唤醒原桌面会话进行代码审查。具备投递状态持久化与 Sidecar 重启补发机制，避免崩溃后重复或漏发通知。
- **无通知客户端兜底**：不支持桌面唤醒的客户端可按 `nextAction: "wait"` 调用事件驱动的 `wait_codex_task`（`mode: "all" | "any"`，默认超时 300s），仅等待未完成的 `pendingIds`，无需轮询。

## 零凭证代理（Zero Credential Proxying）

- 直接调用本地官方 `codex` / `codex.exe`（`codex exec --json`，通过 stdin 传入 prompt 并配合 `-o` 获取最终回复）。
- 自动检测 `PATH` 中的 `codex`，或扫描 `%LOCALAPPDATA%\OpenAI\Codex\bin\` 下最新版本的 Codex Desktop 内置二进制文件，也支持在面板设置中手动指定 `codexPath`。
- 绝不读取、提取或代理 `~/.codex/auth.json`、Token 或 Cookie，也绝不启用危险的绕过沙箱参数。

## 并发调度与闭环

### 分角色预设与模板套装（Role Presets & Template Suites）

- 通过 `cli_role`（`execute` / `review`）区分实现与审核任务，面板可分别为默认执行与默认审核配置独立的模型与推理强度（`minimal` / `low` / `medium` / `high` / `xhigh`）。
- 内置角色模板 `codex-execute`、`codex-review`，以及前端 / TypeScript、Python 后端、通用迁移与文档等多个开箱即用的模板套装，持久化存储于 `${PLUGIN_DATA}/templates.json`，支持在面板中自由增删改。

### 会话级编排护栏（Session-Scoped Delegation Hooks）

- 内置 `PreToolUse` / `PostToolUse` / `Stop` 生命周期钩子（`plugin/hooks.json` -> `dist/hook.mjs`），支持 `strict`（严格闭环）、`advisory`（软引导）和 `off` 三种模式。
- 严格按会话隔离：未接入 Codex Bridge 的会话完全不受影响；在 `strict` 模式下，一旦当前会话触发 Codex Bridge 编排，`PreToolUse` 钩子会拦截对工作区源码的直接编辑（除非用户显式要求直接修改或放行），强制变更通过 Codex 返工闭环完成。

### 长任务调度、队列与安全熔断

- **并发与队列控制**：全局并发上限 `1..8`，支持 `overflowPolicy: "queue"`（本地 FIFO 队列自动补位）或 `"block"`，并配备同工作区写锁（`workspaceWriteLock`），自动串行化同一目录的写入任务。
- **灵活超时与配额窗口**：支持单任务超时设置（`0` 表示不限时，推荐搭配 `/goal` 使用；最高可配至 240 分钟）与每小时软上限（`hourlyCap: 0` 表示不限；配额窗口到期后自动唤醒排队任务，无需模型轮询）。
- **连续失败熔断与风控保护**：同一任务连续执行或验收失败达到 4 次（首次执行 + 最多 3 次自动返工）后自动停止派发；遇到 429 限流、配额耗尽、认证或计费异常时立即熔断并如实上报，不自动重试。熔断计数跨重启持久化，用户处理问题后可在面板手动重新派发以恢复。
- **静默等待保护**：`wait_codex_task` 在超过 15 分钟无任何可观测活动时自动结束等待并回报，后台 Codex 进程不会被强行中止。

## 独立工作树

**工作树模式（`worktreeMode`，默认关闭）**：写任务在项目根目录下的 `.worktree/bridge-<UUID>` 中执行，Bridge 通过仓库本地的 Git 排除规则忽略这些目录。只读任务仍在原目录运行。不同对话的写任务可在独立工作树中并发执行，同一目标分支的集成和验收仍会串行。源工作区需要已提交且干净，Git 需要能创建本地提交。

- 任务从原仓库的子目录派发时，Codex 和验收命令在工作树的对应子目录运行。验收通过后，Bridge 将结果快进合入目标分支。同对话复用开启且任务符合复用条件时，Bridge 保留工作树供续跑，其余任务在合入后清理工作树和分支。未配置验收命令时，Codex 成功退出即可进入合并。
- Bridge 不在派发或验收前安装、下载或复制依赖。Node.js 可按正常的模块解析规则使用项目根目录已有的 `node_modules`。如果缺少依赖或任务修改了依赖版本，验收以本机实际可用的依赖为准。验收命令本身仍按配置执行。
- 冲突先在任务工作树中交给 Codex 修复。验收期间目标分支前进时，插件会重新集成并验收一次。无法解决冲突、验收失败、取消或发现目标工作区有改动时，已创建的工作树会保留给原任务返工，路径和目标分支可在任务详情中查看。关闭工作树模式后，已排队或持有未发布工作树的任务仍按工作树模式执行。

## 返工续跑与同对话 1 对 1 会话复用

- 在代码审查发现缺陷并向同一 `task_id` 派发返工时，若面板开启了 `autoResumeRework` 且 `cwd`、`sandbox` 未变更且非 `ephemeral` 模式，Bridge 会自动使用 `codex exec resume <session_id>` 延续原有 Codex 上下文，实现精准、低开销的局部修复；若续跑失败则自动回退至全新 `codex exec` 会话，工作区改动保留。
- 在「设置 → 编排与闭环」开启 `conversationSessionReuse`（默认关闭）。复用要求 Antigravity 对话 ID、工作目录、沙箱权限、执行角色与模型一致。后续任务按并发溢出策略串行排队或阻止，实际启动时选择最近完成的会话。`ephemeral`、匿名和手动对话各自独立执行。
- 同时开启「独立工作树」时，符合条件的写任务在同一工作树目录中串行续跑，续跑前将干净的工作树对齐到最新目标分支。工作树已删除、分支切换或存在未提交改动时，后续派发会创建新工作树和新会话，保留外部改动。新写任务可传 `resume_session: false` 单次开启独立工作树与会话并跳过复用串行锁。在原目录执行的非临时任务可传该参数开启新会话，成功后仍可供后续匹配任务复用。
- 「会话空闲换新阈值」（`conversationSessionIdleMinutes`，默认 `60` 分钟，范围 `0..1440`）从上次任务完成时计时，`0` 表示不限。启动服务或派发任务时会检查超时，超时后新任务换用新会话与工作树。超时或关闭任一开关会清理干净的空闲工作树，带有本地改动的工作树会保留。
- 「会话上下文换新阈值」（`conversationSessionContextLimitPercent`，默认 `80%`，范围 `0..100`，`0` 表示不限）检查最近完成的匹配任务最后一轮的上下文占用。达到或超过阈值时，下一个新任务开启全新 Codex 会话；开启独立工作树时，仍可复用同步后的干净工作树。缺少上下文指标时沿用原会话，同任务返工与继续执行不受此阈值影响。

## 响应式 MCP App 工作台界面

- 基于 `@modelcontextprotocol/ext-apps` 构建，单文件自包含打包为 `dist/app.html`，采用 `default-src 'none'`。
- 参考 OpenAI Codex 风格设计，自动跟随 Antigravity 宿主深色/浅色主题，并适配窄侧边栏（`aux_pane`）与全局宽屏（`global`）两种视图。
- 可折叠任务树按工作目录、分支名和任务创建时间排序，新任务在分支内排前。同一创建时间按任务 ID 排序，流式更新期间条目位置保持稳定。任务视图保留跨项目会话归因、Markdown 回复、时间线日志、本地 `git diff`（支持跳转到工作区文件）以及 `~/.codex/sessions` 下的只读会话快照。
- 「实时查看」在 Windows 优先打开 Windows Terminal，回退至 `conhost.exe`。macOS 打开 Terminal，Linux 依次尝试 `x-terminal-emulator`、`gnome-terminal`、`konsole`、`xfce4-terminal` 和 `xterm`。查看器重放最近 256,000 字符并跟踪实时输出，关闭窗口后后台任务继续运行。
- 当前 Antigravity 对话有执行中或排队的任务时，顶栏显示「取消当前对话任务 (N)」。窄面板用停止图标和数量显示同一操作。其他会话的任务和待确认草稿保留。

## 本地额度水位与手动刷新

- 展示 Codex 的 5 小时和 7 天额度窗口及重置倒计时。后台自动扫描默认关闭，额度随 Bridge 派发的任务会话更新。
- 侧边栏、总览卡片和设置页均提供「手动刷新」，点击即可只读扫描 `CODEX_HOME/sessions`（默认 `~/.codex/sessions`）。开启「自动扫描本机 Codex 额度」后，常规自动扫描使用同一目录，扫描间隔至少为 15 秒。手动刷新可在自动扫描关闭时使用，也不受这一节流限制。

## 数据持久化与故障排查

- **一键诊断** 在「设置 → 本地 Codex CLI」运行，或在仓库执行 `npm run doctor`。报告包含 Node.js、Codex、Git、数据目录和锁、桌面通知配置与插件产物。命令行可加 `-- --json` 导出结构化结果，或用 `-- --data-dir=目录 --codex-path=路径` 检查指定配置。
- **Windows `.cmd` 或 `EINVAL`** `where codex` 找到的可能是 npm/pnpm shim。诊断会显示实际入口和 shim 处理方式。若 PATH 指向了失效的 shim，可在设置中填写有效的 Codex 可执行文件路径并重新探测。
- **Windows `-1073741502`** `0xC0000142` / `STATUS_DLL_INIT_FAILED` 可能来自 `WinSta0\exebox-*` 桌面中的 Codex `mxc` 沙箱初始化。诊断会显示 CLI 是否支持 `--no-daemon`，Bridge 检测到支持时自动启用。若仍失败，可重启 Codex daemon 并检查 Windows 沙箱配置。
- **数据目录**：默认位于 `${PLUGIN_DATA}`（即 `~/.gemini/config/plugin-data/codex-bridge`），也可通过 `--data-dir=` 或 `CODEX_BRIDGE_DATA_DIR` 指定。同一数据目录受单服务端实例文件锁保护。
- **JSON 损坏保护**：若启动时报错 `Failed to load bridge data`，请先备份报错提示的 JSON 文件，修复格式或恢复已知可用副本后再重启 Bridge。Bridge 不会静默用默认值覆盖损坏的持久化文件。
- **更多设计文档**：参考 [PRODUCT.md](../PRODUCT.md)、[DESIGN.md](../DESIGN.md) 与 [LESSONS.md](../LESSONS.md)。
