# 合规性与账号安全说明（官方依据）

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
