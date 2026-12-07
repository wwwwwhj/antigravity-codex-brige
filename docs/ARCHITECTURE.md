# 架构设计、工作流与 MCP 工具参考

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

## MCP 工具参考（模型可见工具）

| 工具名 | 作用说明 |
| --- | --- |
| `open_codex_bridge` | 打开或刷新 Codex Bridge 工作台面板（侧边栏 `aux_pane` 或全页 `global`）。 |
| `list_codex_presets` | 读取当前面板预设（模型、推理强度、沙箱、并发、超时、闭环模式、Binary 状态）与模板套装列表。 |
| `dispatch_codex_task` | 直接向本地 Codex CLI 派发新任务或向既有 `task_id` 派发返工；支持 `cli_role`、`template_id`、`verify_command` 与 `wait_seconds`。 |
| `wait_codex_task` | 事件驱动等待单个或多个任务（`mode: "all" \| "any"`，默认 300s），返回紧凑状态与下一步 `nextAction`。 |
| `get_codex_task` | 获取指定 `task_id`（及可选 `run_id`）的执行状态、Codex 摘要、宿主机验收结果、本地 `git diff` 预览与近期日志。 |
| `list_codex_tasks` | 按状态、工作目录或会话 ID 列出近期任务元数据、并发槽位占用与队列深度（不跨项目泄露私有 prompt）。 |
| `cancel_codex_task` | 中止正在运行的 Codex CLI 任务（终止进程树）或从本地 FIFO 队列中移除排队任务。 |
| `push_codex_draft` | 仅在用户显式要求手动审阅前暂存草稿时使用，向面板保存一个未执行的任务草稿。 |

> 注：工作台前端界面还会通过 `app_*` 私有应用工具（`visibility: ["app"]`）与后端直连交互，不消耗模型上下文或 Token。

## 面板运行边界

- 顶栏的「取消当前对话任务」调用 `app_cancel_conversation`。调度器按明确的 `conversation_id` 筛选执行中和排队任务，并返回更新后的面板快照。
- `app_run_doctor` 为「一键诊断」返回检查明细，与 `npm run doctor` 共用 `runDoctorReport`。Windows CLI 探测与派发共用 `.cmd` shim 解析，并按帮助探测结果启用 `--no-daemon`。`-1073741502` 等沙箱退出特征提供专用提示。
- 实时终端查看器通过本地 SSE 接收日志。启动计划按 Windows、macOS 和 Linux 选择各自的终端，复用同一个查看器。
- `dist/app.html` 在 `default-src 'none'` 下通过自包含的内联脚本和样式运行。任务树按稳定键排序，线程元信息使用固定网格，临时提示使用浮层。

## 项目架构

```text
├── README.md                      # 项目入口、快速安装与使用
├── PRODUCT.md                     # 产品定位
├── DESIGN.md                      # UI 设计规范
├── LESSONS.md                     # 生产经验与回归护栏
├── CHANGELOG.md                    # 版本变更与升级说明
├── docs/                          # 详细文档
│   ├── GUIDE.md                   # 使用与配置
│   ├── SECURITY.md                # 合规性与账号安全
│   └── ARCHITECTURE.md            # 工作流、工具参考与目录结构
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
│   │   ├── live-terminal.ts        # 本地 SSE 实时日志流与跨平台终端启动
│   │   ├── viewer.ts               # 独立终端查看器进程
│   │   ├── doctor.ts               # 面板与命令行共用的环境诊断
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

相关文档：[产品定位](../PRODUCT.md) · [UI 设计规范](../DESIGN.md) · [变更日志与升级记录](../CHANGELOG.md) · [生产经验与回归护栏](../LESSONS.md)
