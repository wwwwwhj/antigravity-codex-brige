# Antigravity Codex Bridge

v0.8.0 是一款将 Antigravity 接入本地官方 Codex CLI 的 MCP App 插件，支持长任务委派、验收与自动返工。

> [!IMPORTANT]
> **本地官方 CLI，零凭证接触**：直接调用本机已登录的官方 Codex，不读取、不中转 `~/.codex/auth.json` 或任何凭证，无反代、无号池，遵循官方沙箱与限流护栏。详见[合规性与账号安全说明](docs/SECURITY.md)。

- **Antigravity** 拆解任务、审查结果并把关验收。
- **Codex CLI** 负责代码实现与缺陷修复。
- **Bridge 面板** 管理预设和队列，查看任务日志与 `git diff`。

## 核心特性

- **本地官方 CLI** 直接调用本机已登录的 Codex，Bridge 零凭证接触，架构边界与官方依据见[合规性与账号安全说明](docs/SECURITY.md)。
- **分角色预设与闭环钩子** 可分别配置执行和审核模型，严格模式让改动经过委派与验收。
- **并发调度** 提供 FIFO 队列、工作区写锁和可选独立 Git 工作树。
- **会话与工作树复用** 返工可续跑原会话；同一 Antigravity 对话可按上下文 1 对 1 复用 Codex 会话，开启独立工作树时写任务也可复用同一工作树。
- **桌面唤醒** Sidecar 在执行和验收结束后通知原 Antigravity 会话。
- **响应式工作台** 适配侧边栏和宽屏，可查看日志、差异、Token 用量与缓存命中率，打开 Windows/macOS/Linux 实时终端，并一键取消当前对话中运行或排队的任务。
- **本地诊断** 在「设置 → 本地 Codex CLI」点击「一键诊断」，或在仓库运行 `npm run doctor`。Windows `.cmd` 启动异常和 `-1073741502` 沙箱退出的排查步骤见[使用指南](docs/GUIDE.md#数据持久化与故障排查)。

## 快速安装

**前置条件**　`Node.js 22+` · 已登录本机官方 `Codex CLI` 或 `Codex Desktop` · `Antigravity` 客户端

### 方式一：发给 Agent 一键安装 / 升级（推荐）

复制以下提示词到 Antigravity 对话。

```text
请在本机安装或升级 Antigravity Codex Bridge，并报告结果。

1. 用 `node --version` 确认 Node.js >= 22，再用 `codex --version` 检查官方 CLI。
   若 PATH 找不到 `codex`，运行 Codex Desktop 内置 CLI 的 `--version`（Windows 可查 `%LOCALAPPDATA%\OpenAI\Codex\bin\`）。
   只检查可执行性和版本，不读取 `~/.codex/auth.json` 或其他凭证文件。条件不足时说明原因并暂停。

2. 建议一个存放目录并先问我。若选定位置已有本项目仓库，在仓库内执行 `git pull`。
   否则执行 `git clone https://github.com/wwwwwhj/antigravity-codex-brige.git` 后进入仓库。

3. 在仓库根目录执行 `npm install && npm run install-plugin`。

4. 询问我是否开启桌面完成通知。仅在我确认后，将 `~/.gemini/config/config.json` 中的
   `sidecars["codex-bridge/completion"].enabled` 设为 `true`，保留其他配置。

5. 提醒我在 Antigravity 的 MCP Servers 设置中重启或刷新 `codex-bridge_codex_bridge`，
   然后发送「打开 Codex Bridge 面板」，确认服务就绪并检测到本地 Codex CLI。
```

### 方式二：手动安装 / 升级

```bash
# 首次安装
git clone https://github.com/wwwwwhj/antigravity-codex-brige.git
cd antigravity-codex-brige
npm install
npm run install-plugin

# 升级时在仓库目录执行
git pull && npm install && npm run install-plugin
```

安装或升级后，在 Antigravity 的 **MCP Servers** 设置中重启或刷新 `codex-bridge_codex_bridge`。

## 快速使用

在 Antigravity 对话中发送「打开 Codex Bridge 面板」，确认面板检测到本地 Codex CLI。打开「设置」，按需调整模型、推理强度、并发数和闭环模式，也可开启「同对话复用 Codex 会话」或「独立工作树」。

1. **委派实现、验收与返工**

   ```text
   请用 Codex Bridge 补齐安装说明，运行 git diff --check 并审查改动。发现问题就派回同一任务修复，直到验收通过。
   ```

2. **只读审核**

   ```text
   请用 codex-review 只读审核当前需求和代码，只列发现及文件位置，不修改文件。
   ```

3. **开启同对话复用后切换话题**

   ```text
   请用 Codex Bridge 盘点当前仓库的文档入口，派发时传 resume_session=false，开启新会话。
   ```

用 `/goal` 写明目标和验收条件，启用[桌面完成通知 Sidecar](docs/GUIDE.md#桌面完成通知配置sidecar)并以 `wait_seconds=0` 派发后，即可在收到 `end_turn` 时结束当前回合，待执行和验收完成后自动唤醒原会话审查。

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [详细使用与配置指南](docs/GUIDE.md) | 安装、调度、工作树、会话复用与故障排查 |
| [合规性与账号安全说明](docs/SECURITY.md) | 架构边界、官方依据与账号使用提示 |
| [架构设计、工作流与 MCP 工具参考](docs/ARCHITECTURE.md) | 调度流程、工具接口与项目目录 |
| [生产经验与回归护栏](LESSONS.md) | Windows 启动、进程恢复、持久化、工作树与面板稳定性 |
| [变更日志与升级记录](CHANGELOG.md) | 各版本改动与升级说明 |
| [产品定位](PRODUCT.md) · [UI 设计规范](DESIGN.md) | 产品目标与工作台设计 |

## 致谢

感谢 [LINUX DO](https://linux.do/) 社区的交流与支持。
