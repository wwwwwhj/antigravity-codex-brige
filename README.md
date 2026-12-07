# Antigravity Codex Bridge

An **Antigravity MCP App Plugin**（v0.6.0）——用于将 **Antigravity** 与本地官方 **Codex CLI**（含 **Codex Desktop** 内置 CLI）安全桥接，实现**无人值守的长任务自主编排、审查与自动返工闭环**。

在启用 Codex Bridge 的会话中，职责被清晰隔离：
- **Antigravity = 架构师、任务拆解者、代码审查者与验收门禁**
- **Codex CLI = 唯一的代码实现者与修复者**
- **Bridge 控制面板 = 预设管理、并发/队列调度、实时日志与 `git diff` 审查工作台**

---

## 快速开始与使用指南

### 前置条件

- **Node.js 22+**（运行服务端及 `node --experimental-strip-types` 单元测试所需）
- 已安装并完成登录认证的本地官方 **Codex CLI**（或已登录的 **Codex Desktop**，使用其内置 CLI）
- **Antigravity** 客户端

### 方式一：发给 Agent（Antigravity）一键自动安装 / 升级（推荐）

将以下提示词完整复制到 Antigravity 对话中。

```text
请在我的本机安装或升级 Antigravity Codex Bridge，按以下步骤执行并报告结果。

1. 运行 `node --version`，确认 Node.js 主版本至少为 22。运行 `codex --version`，如果 PATH 中没有 `codex`，就用本地官方 Codex Desktop 内置的 CLI 二进制（Windows 可在 `%LOCALAPPDATA%\OpenAI\Codex\bin\` 下查找）运行 `--version`。只检查可执行性和版本，不读取 `~/.codex/auth.json` 或其他凭证文件。前置条件不满足时，说明缺少什么并暂停安装。
2. 询问我希望把源码放在哪个本地目录，并给出一个合适的默认位置。选定目录已有 `antigravity-codex-brige` 仓库时，进入仓库执行 `git pull`。否则在选定目录执行 `git clone https://github.com/wwwwwhj/antigravity-codex-brige.git`，再进入克隆出的仓库。
3. 在仓库根目录依次运行 `npm install` 和 `npm run install-plugin`。后者会构建产物并将插件安装到 `~/.gemini/config/plugins/codex-bridge`。
4. 询问我是否要同时启用桌面完成通知 Sidecar。仅在我确认后，将 `~/.gemini/config/config.json` 中的 `sidecars["codex-bridge/completion"].enabled` 设为 `true`，保留其他配置。
5. 安装完成后，提醒我进入 Antigravity 的 MCP Servers 设置，刷新或重启 `codex-bridge_codex_bridge` 服务，再执行「打开 Codex Bridge 面板」确认服务就绪并检测到本地 Codex CLI。
```

### 方式二：手动安装与升级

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

#### 升级插件与版本变更

1. 在仓库目录执行 `git pull`。
2. 执行 `npm install` 更新依赖。
3. 执行 `npm run install-plugin` 构建并安装插件。
4. 在 Antigravity 的 **MCP Servers** 中重启或刷新 `codex-bridge_codex_bridge`。

各版本的变更和升级说明见 [CHANGELOG.md](CHANGELOG.md)。后续每次迭代发版时，需同步更新 `CHANGELOG.md` 以及 `plugin/plugin.json`、`package.json`、`src/server/index.ts`、`README.md` 中的版本号。

### 如何使用本项目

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

---

## 工作流总览

```mermaid
flowchart LR
    A["Antigravity (Architect & Reviewer)"] -->|"1. list_codex_presets / dispatch_codex_task"| B["Bridge Scheduler (Concurrency / FIFO Queue / Workspace Lock)"]
    B -->|"2. codex exec --json + Host Verify"| C["Local Official Codex CLI"]
    C -->|"3a. Desktop Sidecar (wait_seconds=0)"| D["end_turn -> agentapi send-message"]
    C -->|"3b. Fallback Client"| E["wait_codex_task (mode: all | any)"]
    D --> F["4. get_codex_task (Summary, Diff, Verify Result)"]
    E --> F
    F -->|"5a. Defect Found"| G["dispatch_codex_task(task_id) -> codex exec resume"]
    G --> B
    F -->|"5b. Acceptance Passed"| H["Deliver to User"]
```

---

## 核心特性

### 1. 零凭证代理（Zero Credential Proxying）
- 直接调用本地官方 `codex` / `codex.exe`（`codex exec --json`，通过 stdin 传入 prompt 并配合 `-o` 获取最终回复）。
- 自动检测 `PATH` 中的 `codex`，或扫描 `%LOCALAPPDATA%\OpenAI\Codex\bin\` 下最新版本的 Codex Desktop 内置二进制文件，也支持在面板设置中手动指定 `codexPath`。
- 绝不读取、提取或代理 `~/.codex/auth.json`、Token 或 Cookie，也绝不启用危险的绕过沙箱参数。

### 2. 分角色预设与模板套装（Role Presets & Template Suites）
- 通过 `cli_role`（`execute` / `review`）区分实现与审核任务，面板可分别为默认执行与默认审核配置独立的模型与推理强度（`minimal` / `low` / `medium` / `high` / `xhigh`）。
- 内置角色模板 `codex-execute`、`codex-review`，以及前端 / TypeScript、Python 后端、通用迁移与文档等多个开箱即用的模板套装，持久化存储于 `${PLUGIN_DATA}/templates.json`，支持在面板中自由增删改。

### 3. 会话级编排护栏（Session-Scoped Delegation Hooks）
- 内置 `PreToolUse` / `PostToolUse` / `Stop` 生命周期钩子（`plugin/hooks.json` -> `dist/hook.mjs`），支持 `strict`（严格闭环）、`advisory`（软引导）和 `off` 三种模式。
- 严格按会话隔离：未接入 Codex Bridge 的会话完全不受影响；在 `strict` 模式下，一旦当前会话触发 Codex Bridge 编排，`PreToolUse` 钩子会拦截对工作区源码的直接编辑（除非用户显式要求直接修改或放行），强制变更通过 Codex 返工闭环完成。

### 4. 长任务调度、队列与安全熔断
- **并发与队列控制**：全局并发上限 `1..8`，支持 `overflowPolicy: "queue"`（本地 FIFO 队列自动补位）或 `"block"`，并配备同工作区写锁（`workspaceWriteLock`），自动串行化同一目录的写入任务。
- **灵活超时与配额窗口**：支持单任务超时设置（`0` 表示不限时，推荐搭配 `/goal` 使用；最高可配至 240 分钟）与每小时软上限（`hourlyCap: 0` 表示不限；配额窗口到期后自动唤醒排队任务，无需模型轮询）。
- **连续失败熔断与风控保护**：同一任务连续执行或验收失败达到 4 次（首次执行 + 最多 3 次自动返工）后自动停止派发；遇到 429 限流、配额耗尽、认证或计费异常时立即熔断并如实上报，不自动重试。熔断计数跨重启持久化，用户处理问题后可在面板手动重新派发以恢复。
- **静默等待保护**：`wait_codex_task` 在超过 15 分钟无任何可观测活动时自动结束等待并回报，后台 Codex 进程不会被强行中止。

**独立工作树（默认关闭）**：在面板设置中开启后，新派发的写任务从本地目标分支创建同级 Git worktree。只读任务仍在原目录运行。要同时执行两个写任务，将并发上限设为至少 2；同一目标工作树的集成和验收会串行执行。源工作区需要已提交且干净，Git 需要能创建本地提交。

- 任务从原仓库的子目录派发时，Codex 和验收命令在新工作树的对应子目录运行。成功时插件将结果快进合入目标分支并清理任务工作树和分支。未配置验收命令时，Codex 成功退出即可进入合并。
- npm 项目使用 v2/v3 `package-lock.json` 和本地 npm 缓存，执行 `npm ci --offline --ignore-scripts --no-audit --no-fund`。各工作树拥有独立依赖目录。缺包会报告失败，依赖安装不会回退到联网下载。依赖生命周期脚本不会运行；需要这些脚本的项目应自行准备离线构建流程。此限制适用于插件的依赖准备，任务自身及用户配置的验收命令仍使用各自的执行环境。
- 冲突先在任务工作树中交给 Codex 修复。验收期间目标分支前进时，插件会重新集成并验收一次。无法解决冲突、验收失败、取消或发现目标工作区有改动时，已创建的工作树会保留；路径和目标分支可在任务详情中查看。修正问题后重新派发同一任务，即可复用该工作树。关闭开关仅影响新派发的任务，已排队或持有工作树的任务继续按原模式处理。

### 5. 桌面完成通知（Sidecar）与事件驱动等待
- **桌面 Sidecar 通知（`codex-bridge/completion`）**：桌面端默认 `wait_seconds=0` 派发后，Bridge 会确认 Sidecar 就绪并返回 `nextAction: "end_turn"`，让 Antigravity 结束当前回合。待 Codex 执行与宿主验收命令全部完成后，Sidecar 通过 `agentapi send-message` 精确唤醒原桌面会话进行代码审查。具备投递状态持久化与 Sidecar 重启补发机制，避免崩溃后重复或漏发通知。
- **无通知客户端兜底**：不支持桌面唤醒的客户端可按 `nextAction: "wait"` 调用事件驱动的 `wait_codex_task`（`mode: "all" | "any"`，默认超时 300s），仅等待未完成的 `pendingIds`，无需轮询。

### 6. 自动续跑原会话（Session Resume on Rework）
- 在代码审查发现缺陷并向同一 `task_id` 派发返工时，若面板开启了 `autoResumeRework` 且 `cwd`、`sandbox` 未变更且非 `ephemeral` 模式，Bridge 会自动使用 `codex exec resume <session_id>` 延续原有 Codex 上下文，实现精准、低开销的局部修复；若续跑失败则自动回退至全新 `codex exec` 会话，工作区改动保留。
- 在「设置 → 编排与闭环」开启「同对话复用 Codex 会话」（`conversationSessionReuse`，默认关闭）后，同一 AGY 对话中目录、沙箱权限、执行角色、模型均相同的新任务会复用最近完成的 Codex 会话。前一个同上下文任务仍在执行时，后续任务按并发溢出策略排队或阻止。排队任务在实际启动时选取最新会话。临时会话（`ephemeral`）、隔离工作树以及匿名或手动对话不参与复用。
- 「会话空闲换新阈值」（`conversationSessionIdleMinutes`，默认 `60` 分钟，范围 `0..1440`）从上次任务完成时开始计时，达到阈值后下次任务会启动新会话。`0` 表示不限空闲时长。切换无关主题时可传 `resume_session: false` 单次开启新会话并跳过复用串行锁。该任务成功完成后，其会话也可供后续同上下文任务复用。

### 7. 响应式 MCP App 工作台界面
- 基于 `@modelcontextprotocol/ext-apps` 构建，单文件自包含打包为 `dist/app.html`，兼容严格 CSP。
- 参考 OpenAI Codex 风格设计，自动跟随 Antigravity 宿主深色/浅色主题，并适配窄侧边栏（`aux_pane`）与全局宽屏（`global`）两种视图。
- 提供 `Project -> Branch -> Codex Session` 可折叠任务树与跨项目会话归因、Markdown 渲染与时间线日志、真实本地 `git diff` 预览（支持跳转到工作区文件）、只读 **Session Snapshot（会话快照）** 查看器（读取 `~/.codex/sessions`），以及 Windows 平台一键打开只读 **实时终端（`实时查看`）**（优先拉起 Windows Terminal，回退至 `conhost.exe`，支持重放最近 256,000 字符并实时跟踪输出，关闭终端窗口不影响后台任务运行）。

### 8. 本地额度水位与手动刷新

- 展示 Codex 的 5 小时和 7 天额度窗口及重置倒计时。后台自动扫描默认关闭，额度随 Bridge 派发的任务会话更新。
- 侧边栏、总览卡片和设置页均提供「手动刷新」。需要自动刷新时，可在设置中开启「自动扫描本机 Codex 额度」，只读扫描 `CODEX_HOME` 下的 `sessions` 目录（默认 `~/.codex/sessions`），扫描间隔至少为 15 秒。

---

## 合规性与账号安全说明（官方依据）

许多第三方桥接工具之所以存在封号或风控风险，核心原因在于**窃取或中转 OAuth 凭证、逆向私有接口、搭建多用户反代/号池，或绕过官方沙箱与速率限制**。**Codex Bridge** 从架构设计上严格遵循 Google Antigravity 与 OpenAI Codex 的官方公开扩展/自动化规范：

### 架构对比

| 维度 | 高风险违规工具 | Codex Bridge 架构 |
| --- | --- | --- |
| **凭证与登录态** | 读取 `~/.codex/auth.json`、提取 OAuth Token / Cookie、伪造请求头转发 | **零凭证接触**：从不读取、提取或代理任何凭证，仅在本机直接拉起用户已登录的官方 `codex` 二进制进程 |
| **协议与接口** | 逆向私有 API、搭建第三方反代网关或多账号号池 | **纯官方接口**：仅调用 OpenAI 官方非交互式 CLI 与 Google Antigravity 官方 MCP / Plugin / Hooks / Sidecar 扩展接口 |
| **沙箱与限流保护** | 强行绕过沙箱、屏蔽安全检查、无限循环重试触发风控 | **遵守并加固护栏**：保留 `read-only` / `workspace-write` 沙箱，内置并发上限、小时软上限、连续失败 4 次自动熔断；遇到 429 限流、配额或认证异常**立即停止**，绝不自动重试 |
| **账号归属** | 跨用户共享凭证、云端集中代跑 | **单机本地自用**：完全运行在用户个人本机工作区，不涉及也不支持账号共享或凭证池化 |

### OpenAI 官方文档依据

- **官方原生支持非交互式自动化调用**：[Codex Non-interactive mode (`codex exec`)](https://developers.openai.com/codex/noninteractive/) 明确提供了 `codex exec` 命令（含 `--json`、`resume`、`--ephemeral` 等参数），本身即面向脚本、外部工具编排与 CI/CD 自动化流水线设计。
- **仅调用本机官方发行版二进制**：依据 [Codex CLI 官方文档](https://developers.openai.com/codex/cli/) 与 [openai/codex 官方仓库](https://github.com/openai/codex)，Bridge 仅探测并执行用户本机官方安装或 Codex Desktop 自带的 `codex` / `codex.exe`，不使用魔改客户端或未公开协议。
- **认证与沙箱完全交由官方 CLI 管理**：依据 [Codex Authentication](https://developers.openai.com/codex/auth/) 与 [Codex Security](https://developers.openai.com/codex/security/)，登录态校验、令牌刷新与沙箱隔离均由官方 CLI 进程内部自行完成，Bridge 仅通过标准 stdin/stdout 与官方本地进程通信（仅在用户主动查看面板「会话快照」时只读解析本地 `~/.codex/sessions` 的对话记录）。
- **规避服务条款中的核心禁用行为**：依据 [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/) 与 [OpenAI Usage Policies](https://openai.com/policies/usage-policies/)，OpenAI 重点禁止账号/凭证共享、未授权自动化滥用及绕过平台安全或限制机制。Bridge 的零凭证代理、单机本地运行与 429/配额错误即停策略从技术上主动避开了这些高危行为。

### Google Antigravity 官方文档依据

- **标准 MCP 协议接入**：依据 [Model Context Protocol (MCP)](https://antigravity.google/docs/mcp)，Antigravity 原生支持通过开放标准 MCP 协议连接本地开发工具并提供自定义工具与上下文能力。
- **官方插件体系完整声明**：依据 [Plugins](https://antigravity.google/docs/plugins)、[Hooks](https://antigravity.google/docs/hooks) 与 [Sidecars](https://antigravity.google/docs/sidecars)，本插件严格使用官方规定的 `plugin.json`、`mcp_config.json`、`hooks.json` 与 `sidecar.json` 清单机制扩展工作台、编排护栏与完成唤醒，不对 Antigravity 宿主程序做任何注入、篡改或逆向操作。
- **遵守宿主权限与安全边界**：依据 [Agent Permissions & Security](https://antigravity.google/docs/permissions) 与 [Antigravity Terms](https://antigravity.google/terms)，所有工具调用、文件系统访问与面板交互均受宿主权限体系约束，不绕过任何平台安全校验或访问控制。

> [!NOTE]
> **使用前提与理性提示**：上述官方架构依据意味着 **Codex Bridge 本身不会引入因窃取凭证、反代转接、号池共享或绕过限制而导致的封号技术风险**；但账号安全最终仍取决于您的个人使用方式——请始终遵守 OpenAI 与 Google 当期有效的服务条款（Terms of Use / Terms of Service）及订阅配额限制（例如在低配额个人订阅下避免设置过高的并发与连续派发频率，且不要多人共享同一账号）。

---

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

---

## MCP 工具参考（模型可见工具）

| 工具名 | 作用说明 |
| --- | --- |
| `open_codex_bridge` | 打开或刷新 Codex Bridge 工作台面板（侧边栏 `aux_pane` 或全页 `global`）。 |
| `list_codex_presets` | 读取当前面板预设（模型、推理强度、沙箱、并发、超时、闭环模式、Binary 状态）与模板套装列表。 |
| `dispatch_codex_task` | 直接向本地 Codex CLI 派发新任务或向既有 `task_id` 派发返工；支持 `cli_role`、`template_id`、`verify_command` 与 `wait_seconds`。 |
| `wait_codex_task` | 事件驱动等待单个或多个任务（`mode: "all" | "any"`，默认 300s），返回紧凑状态与下一步 `nextAction`。 |
| `get_codex_task` | 获取指定 `task_id`（及可选 `run_id`）的执行状态、Codex 摘要、宿主机验收结果、本地 `git diff` 预览与近期日志。 |
| `list_codex_tasks` | 按状态、工作目录或会话 ID 列出近期任务元数据、并发槽位占用与队列深度（不跨项目泄露私有 prompt）。 |
| `cancel_codex_task` | 中止正在运行的 Codex CLI 任务（终止进程树）或从本地 FIFO 队列中移除排队任务。 |
| `push_codex_draft` | 仅在用户显式要求手动审阅前暂存草稿时使用，向面板保存一个未执行的任务草稿。 |

> 注：工作台前端界面还会通过 `app_*` 私有应用工具（`visibility: ["app"]`）与后端直连交互，不消耗模型上下文或 Token。

---

## 项目架构

```text
├── CHANGELOG.md                    # 版本变更与升级说明
├── plugin/                         # Antigravity 插件清单与分发配置
│   ├── plugin.json                 # 插件元数据与推荐提示词
│   ├── mcp_config.json             # MCP Server 启动配置（server.mjs + --data-dir）
│   ├── hooks.json                  # PreToolUse / PostToolUse / Stop 钩子声明
│   ├── sidecars/completion/        # Desktop 完成唤醒 Sidecar 清单
│   ├── skills/codex-bridge/        # 内置 codex-bridge 编排规范 Skill
│   └── assets/logo.svg             # 插件图标
├── src/
│   ├── server/
│   │   ├── index.ts                # MCP Server 入口、工具注册与 App Resource 服务
│   │   ├── scheduler.ts            # 并发调度、FIFO 队列、工作区写锁、验收与返工上限控制
│   │   ├── task-worktree.ts        # 独立工作树、离线依赖准备、集成与清理
│   │   ├── codex-runner.ts         # CodexCliRunner（Binary 自动探测、JSONL 解析、进程树管理）
│   │   ├── git-utils.ts            # 本地 git status / git diff 采集与宿主验收命令执行
│   │   ├── store.ts                # ${PLUGIN_DATA} 原子 JSON 持久化与防损坏校验
│   │   ├── data-dir-lock.ts        # 单实例数据目录独占锁
│   │   ├── desktop-wake.ts         # 桌面唤醒协议与 Sidecar 投递状态管理
│   │   ├── live-terminal.ts        # 本地 SSE 实时终端日志流与 Windows Terminal 拉起
│   │   ├── viewer.ts               # Windows 独立终端查看器进程
│   │   └── session-snapshot.ts     # 只读读取 ~/.codex/sessions 下的 rollout 会话快照
│   ├── hooks/
│   │   ├── cli.ts                  # dist/hook.mjs 入口
│   │   └── delegation-guard.ts     # 会话级严格闭环拦截与跨进程状态锁
│   ├── sidecar/
│   │   └── completion.ts           # 桌面 Sidecar 守护进程（调用 agentapi send-message）
│   ├── shared/                     # 共享类型定义、默认预设模板套装与返工守卫逻辑
│   └── ui/                         # 响应式工作台前端（index.html + main.ts + timeline-logs.ts）
├── scripts/
│   ├── build.mjs                   # esbuild 打包服务端、钩子、Sidecar、查看器与内联 app.html
│   └── install-plugin.mjs          # 复制 plugin/ 与 dist/ 到 ~/.gemini/config/plugins/codex-bridge
└── tests/                          # Node 内置 test runner 单元测试套件
```

---

## 数据持久化与故障排查

- **数据目录**：默认位于 `${PLUGIN_DATA}`（即 `~/.gemini/config/plugin-data/codex-bridge`），也可通过 `--data-dir=` 或 `CODEX_BRIDGE_DATA_DIR` 指定。同一数据目录受单服务端实例文件锁保护。
- **JSON 损坏保护**：若启动时报错 `Failed to load bridge data`，请先备份报错提示的 JSON 文件，修复格式或恢复已知可用副本后再重启 Bridge。Bridge 不会静默用默认值覆盖损坏的持久化文件。
- **更多设计文档**：工作台的产品定位与主题设计规范可参考 [PRODUCT.md](PRODUCT.md) 与 [DESIGN.md](DESIGN.md)。

---

## 致谢与社区

- 感谢 [LINUX DO](https://linux.do/) 社区的交流与支持。
