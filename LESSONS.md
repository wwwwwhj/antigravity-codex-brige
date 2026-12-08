# 生产经验与回归护栏

## 1. Windows PATH 与 `.cmd` shim

- **症状**：`where codex` 找到了 npm 或 pnpm 安装的 `codex.cmd`，Node 22 直接启动它时仍可能报 `EINVAL`。
- **根因**：PATH 查找返回的是批处理入口。Windows 批处理需要命令解释器，Node shim 则有可直接执行的 JavaScript 入口。
- **规则**：按 PATH 目录顺序检查 `.exe`、`.cmd`、`.bat`。`resolveLaunchTarget` 将已识别的 Node shim 展开成 `node.exe <script.js>`，其他批处理交给 `cmd.exe`。版本探测、帮助探测和实际派发共用解析结果。见 [codex-runner.ts](src/server/codex-runner.ts)。
- **回归检查**：覆盖 PATH 顺序、npm/pnpm shim、普通批处理回退，以及 Windows 下探测与派发使用相同的批处理回退。见 [scheduler-and-runner.test.ts](tests/scheduler-and-runner.test.ts)。

## 2. Windows 沙箱 DLL 初始化失败

- **症状**：Codex 退出码为 `-1073741502`（无符号表示 `3221225794`），或 stderr 出现 `0xC0000142` / `STATUS_DLL_INIT_FAILED`。
- **根因**：Antigravity 的 `WinSta0\exebox-*` 桌面可能让 Windows 沙箱 `mxc` 无法初始化 `user32.dll`。
- **规则**：Windows 上先探测顶层 `codex --help`，成功探测的结果按路径和 CLI 版本缓存，失败时下次重试。检测到支持后才在 `exec` 或 `exec resume` 前加入 `--no-daemon`。探测失败或旧版 CLI 继续使用原有参数。识别退出码或 stderr 时保留专门的故障提示。见 [codex-runner.ts](src/server/codex-runner.ts)。
- **回归检查**：检查帮助文本中的完整旗标、两种执行形式的参数位置、两种退出码和 stderr 匹配。见 [scheduler-and-runner.test.ts](tests/scheduler-and-runner.test.ts)。

## 3. 隔离宿主会话环境

- **症状**：启动的 Codex 子进程继承了 Antigravity 或父 Codex 会话标识。
- **根因**：子进程默认继承宿主环境，其中有 `ANTIGRAVITY_*` 会话与 Agent 标识、`CODEX_THREAD_ID`、`CODEX_SESSION_ID` 和 Bridge 客户端标识。
- **规则**：通过 `buildChildEnv` 按 `PARENT_HOST_ENV_KEYS` 过滤已知键。Windows 忽略键名大小写，其他平台按原始大小写匹配。保留 PATH 等正常运行环境，构造新对象供子进程使用。见 [codex-runner.ts](src/server/codex-runner.ts)。
- **回归检查**：同一输入分别走 Windows 和 Linux 路径，检查大小写匹配、PATH 保留和输入对象完整性。见 [scheduler-and-runner.test.ts](tests/scheduler-and-runner.test.ts)。

## 4. 重启清理与 PID 复用

- **症状**：服务重启后，任务记录里的 PID 可能已被另一进程复用。
- **根因**：PID 只在进程存活期间代表该进程。旧任务记录还可能缺少启动时间。
- **规则**：持久化 `pidStartTime`。恢复时只有当前进程的启动时间匹配、且进程名通过 Codex 检查（Windows 批处理启动的任务核对派发时记录的 node 或 cmd 启动器名称），才终止进程树。旧记录缺少启动时间时跳过终止。见 [store.ts](src/server/store.ts) 和 [scheduler.ts](src/server/scheduler.ts)。
- **回归检查**：覆盖正确身份、PID 复用、旧记录、可执行文件名不符和进程已退出。另检查迟到的进程身份不会写入已退出或已切换轮次的任务。见 [git-and-store.test.ts](tests/git-and-store.test.ts) 和 [scheduler-and-runner.test.ts](tests/scheduler-and-runner.test.ts)。

## 5. 原子 JSON 与 Windows 短时文件锁

- **症状**：状态保存中，临时文件重命名遇到 `EPERM`、`EBUSY` 或 `EACCES`。
- **根因**：Windows 上目标文件可能被短时占用。直接覆盖目标文件会失去原子替换提供的保护。
- **规则**：`writeJsonAtomic` 先在同目录写 UTF-8 临时文件，对上述重命名错误做有限退避。耗尽后清理临时文件并抛出错误，保留原目标文件。见 [store.ts](src/server/store.ts)。
- **回归检查**：注入短时锁和持续锁，检查退避、成功替换以及耗尽后的临时文件清理和原数据保留。见 [git-and-store.test.ts](tests/git-and-store.test.ts)。

## 6. 重叠路径的写锁与工作树依赖

- **症状**：父子目录、嵌套仓库或子模块并发写入同一目录范围。自动准备依赖会给每个写任务增加重复安装，并可能因锁文件或缓存缺失而挡住任务。
- **根因**：单凭 cwd 或分支名称无法识别路径重叠。工作树的用途是隔离源码修改，项目内工作树可通过 Node.js 的正常模块解析访问上级依赖。
- **规则**：按解析后的工作区路径及目录边界判断重叠，独立 linked worktree 按各自的工作区路径判断。Bridge 派发和验收时不自动安装依赖，共享依赖目录只供任务使用。见 [scheduler.ts](src/server/scheduler.ts) 和 [task-worktree.ts](src/server/task-worktree.ts)。
- **回归检查**：覆盖父子目录、嵌套 Git 仓库、子模块、独立工作树和同前缀兄弟目录。验证无锁文件的 Node.js 项目可并发派发，并用主工作区依赖通过验收。见 [scheduler-and-runner.test.ts](tests/scheduler-and-runner.test.ts)。

## 7. MCP App 排序、布局与 CSP

- **症状**：流式快照改变任务条目位置，长进程徽章或提示把正在阅读的日志推开。外部资源在严格 CSP 下被拦截。
- **根因**：以快照插入顺序渲染任务、按内容换行或条件插入横幅都会改变布局。构建产物在宿主 iframe 中运行，受资源加载策略约束。
- **规则**：项目按 cwd 排序、分支按名称排序、任务按 `createdAt` 降序和 ID 升序。线程元信息使用固定网格和 `-` 占位，提示与展开的限额详情放在浮层。`dist/app.html` 保持自包含，使用 `default-src 'none'`，仅为内联脚本和样式声明例外。导入 MCP SDK 前关闭 Zod 的动态代码校验优化，避免 SDK 初始化探测 `eval`。见 [main.ts](src/ui/main.ts)、[index.html](src/ui/index.html) 和 [build.mjs](scripts/build.mjs)。
- **回归检查**：现有用例覆盖面板工具边界、快照增量和旧日志归属。浏览器复核时，在窄/宽视口中改变快照顺序、任务状态和进程字段，比较任务顺序、执行区域和 Diff 坐标，并检查 CSP 违规事件。见 [server-boundaries.test.ts](tests/server-boundaries.test.ts) 和 [timeline-logs.test.ts](tests/timeline-logs.test.ts)。

## 8. Windows 运行中插件目录重命名 EBUSY 与文件级原子回退

- **症状**：Antigravity 正在运行时，安装器重命名现有插件目录，报 `EBUSY` 或 `EPERM`，导致升级中断。
- **根因**：Windows 上运行中的进程可能持有目录或其子项的句柄，阻止目录重命名。单个目标文件仍可能允许原子替换。
- **规则**：在 `plugins/` 旁暂存并校验完整产物，优先交换目录。仅在 Windows 上移走原目录遇到上述错误时，使用同目录临时文件逐文件原子替换。短时文件锁做有限重试，失败时清理临时文件。先替换构建产物和嵌套资源，再更新根清单，最后替换 `plugin.json`。
- **回归检查**：覆盖首次安装、目录交换与回滚、Windows 文件级回退的顺序、重试与清理，以及缺少产物时保留原安装。见 [install-plugin.test.ts](tests/install-plugin.test.ts)。

## 9. Git 大输出与工作树本地路径保护

- **症状**：大型 ignored 目录让工作树发布或空闲清理触发 `stdout maxBuffer`，大批路径也可能让 Diff 预览整页为空。Git 写操作若在输出过程中被强制中断，可能只更新了部分检出文件。
- **根因**：把 Git 输出全部缓存在内存，且为判断碰撞枚举了整个工作区。仅凭忽略规则或路径折叠也无法判定空目录、链接和独立硬链接是否会被覆盖。
- **规则**：发布和工作树复用按 Git 的 NUL 分隔变更记录检查实际目的路径，只有旧跟踪项能解释的占位才放行。清理用流式洁净检查保留含有本地内容或读取异常的工作树。Git 写操作持续排空输出并限制诊断及执行时间。Diff 路径流式收集到上限，再以字面路径分批查统计。见 [task-worktree.ts](src/server/task-worktree.ts) 和 [git-utils.ts](src/server/git-utils.ts)。
- **回归检查**：用真实仓库覆盖超大 ignored 清单、写操作大量输出、路径碰撞与合法类型转换、清理保留规则、批量冲突和超过 4 MiB 的 Diff 清单。检查拒绝操作后的引用、索引和本地内容。见 [task-worktree.test.ts](tests/task-worktree.test.ts) 和 [git-and-store.test.ts](tests/git-and-store.test.ts)。
