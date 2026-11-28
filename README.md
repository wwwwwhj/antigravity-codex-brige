# Antigravity Codex Bridge

An **Antigravity MCP App Plugin** for **unattended autonomous orchestration** of your local official **Codex CLI** (including the CLI bundled with **Codex Desktop**) on long-running coding tasks.

- **Panel = Presets & Live Control Plane**: Configure default model, reasoning effort, default sandbox, template suites, concurrency slots, FIFO queue policy, long-task timeouts (up to 4 hours), auto-verify toggle, and monitor live logs/diffs or cancel/intervene at any time.
- **Antigravity = Autonomous Orchestrator**: Directly dispatches tasks to local Codex CLI (`dispatch_codex_task`), waits event-driven for long runs (`wait_codex_task`), inspects real `git diff` + verification results + logs (`get_codex_task`), and retries/chains subtasks with **zero manual confirmation gate**.

## Key Features

- **Zero Manual Confirmation Gate**: Antigravity directly executes tasks via `dispatch_codex_task` inheriting panel presets (`defaultModel`, `defaultReasoningEffort`, `defaultSandbox`, `template_id`, `allowAutoVerify`).
- **Built for Long-Running Unattended Orchestration**:
  - Event-driven `wait_codex_task` (`mode: "all" | "any"`, bounded wait slices up to 300s) with zero busy polling — supports arbitrarily long multi-step pipelines and parallel fan-out.
  - Configurable execution timeout including **unlimited (`timeoutMinutes: 0`, recommended for `/goal`)** up to 240 minutes, plus optional unlimited hourly dispatches (`hourlyCap: 0`).
  - Default **local FIFO queue** (`overflowPolicy: "queue"`) with global concurrency limit (`1..8`) and per-workspace write lock.
  - Full autonomous lifecycle MCP tools: `list_codex_presets`, `dispatch_codex_task`, `wait_codex_task`, `get_codex_task`, `list_codex_tasks`, `cancel_codex_task`, `open_codex_bridge`.
- **Orca-Style Responsive Panel UI**:
  - `Project -> Branch -> Codex Session` collapsible tree with cross-project conversation attribution.
  - Customizable multi-set instruction templates persisted locally in `${PLUGIN_DATA}/templates.json`.
  - Live JSONL execution logs, real local `git diff` viewer, and one-click cancel / re-dispatch / edit controls.
- **Zero Credential Proxying**: Invokes your official local `codex.exe` (`codex exec --json`), automatically detecting `PATH` or Codex Desktop's newest versioned binary under `%LOCALAPPDATA%\OpenAI\Codex\bin\`.
- **Independent Runs**: Every dispatch starts a fresh `codex exec` session with the full task prompt; re-dispatching does not inherit stale conversation context or revert workspace edits.

## Development & Installation

```bash
# Install dependencies (Node 22+ recommended for running unit tests)
npm install

# Typecheck and run unit tests
npm run typecheck
npm test

# Build dist/server.mjs + dist/app.html and install to ~/.gemini/config/plugins/codex-bridge
npm run install-plugin
```

After running `npm run install-plugin`, restart the `codex-bridge_codex_bridge` server in Antigravity's **MCP Servers** settings (or via `RefreshMcpServers`) so the new server binary takes effect.

If startup reports `Failed to load bridge data`, back up the named JSON file, repair it or restore a known-good copy, then restart the bridge. The bridge does not replace unreadable or invalid JSON with defaults.

## Architecture

- `src/server/codex-runner.ts` — `AgentRunner` interface + `CodexCliRunner` (`codex exec --json`, `-o`, stdin prompt, process-tree supervision).
- `src/server/scheduler.ts` — Autonomous dispatch, template inheritance, event-driven `waitForTasks`, global concurrency cap, FIFO queue pump, workspace write lock, and verification runner.
- `src/server/git-utils.ts` — Local `git status` / `git diff` collector and verification command runner.
- `src/server/store.ts` — Atomic JSON persistence in `${PLUGIN_DATA}`.
- `src/server/index.ts` — MCP Server exposing autonomous orchestration tools + MCP App resource (`ui://codex-bridge/app.html`).
- `src/ui/` — Self-contained MCP App UI built with `@modelcontextprotocol/ext-apps`.
- `plugin/` — Antigravity plugin manifest, `mcp_config.json`, logo, and bundled `codex-bridge` skill.
