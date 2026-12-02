# Antigravity Codex Bridge

An **Antigravity MCP App Plugin** for **unattended autonomous orchestration** of your local official **Codex CLI** (including the CLI bundled with **Codex Desktop**) on long-running coding tasks.

- **Panel = Presets & Live Control Plane**: Configure default model, reasoning effort, default sandbox, template suites, concurrency slots, FIFO queue policy, long-task timeouts (up to 4 hours), auto-verify toggle, and monitor live logs/diffs or cancel/intervene at any time.
- **Antigravity = Autonomous Orchestrator**: Dispatches to local Codex CLI, receives a completion notification in the originating desktop conversation, inspects the actual diff and verification results with `get_codex_task`, and sends rework back to Codex. Clients without desktop notifications use `wait_codex_task`.

## Key Features

- **Zero Manual Confirmation Gate**: Antigravity directly executes tasks via `dispatch_codex_task` inheriting panel presets (`defaultModel`, `defaultReasoningEffort`, `defaultSandbox`, `template_id`, `allowAutoVerify`).
- **Built for Long-Running Unattended Orchestration**:
  - Event-driven `wait_codex_task` (`mode: "all" | "any"`, default 300s) returns compact status only. Follow `nextAction` and wait on `pendingIds`; retrieve results once with `get_codex_task` for review.
  - After 15 minutes without observable activity, AGY stops automatic waiting and reports to the user; Codex stays in the background. Cancelled queued tasks become `aborted`. Hourly-limit expiry wakes queued work without model polling.
  - Automatic dispatch stops after four consecutive execution/verification failures (initial attempt + three reworks), or immediately after quota/auth/rate-limit errors. The counter survives restart; successful execution and verification reset it. Users can recover via manual panel dispatch.
  - Stop hooks persist a once-per-run continuation limit. `get_codex_task` applies log/diff limits to both text and structured output. These safeguards reduce orchestration waste; normal AGY reasoning and background Codex execution still consume their respective allowances.
  - Configurable execution timeout including **unlimited (`timeoutMinutes: 0`, recommended for `/goal`)** up to 240 minutes, plus optional unlimited hourly dispatches (`hourlyCap: 0`).
  - Default **local FIFO queue** (`overflowPolicy: "queue"`) with global concurrency limit (`1..8`) and per-workspace write lock.
  - Full autonomous lifecycle MCP tools: `list_codex_presets`, `dispatch_codex_task`, `wait_codex_task`, `get_codex_task`, `list_codex_tasks`, `cancel_codex_task`, `open_codex_bridge`.
- **Orca-Style Responsive Panel UI**:
  - `Project -> Branch -> Codex Session` collapsible tree with cross-project conversation attribution.
  - Customizable multi-set instruction templates persisted locally in `${PLUGIN_DATA}/templates.json`.
  - On Windows, select a running task and click **实时查看** to open a read-only Windows Terminal window (Windows Console Host fallback). It replays up to 256,000 characters from this run and follows new CLI events, including command output and replies. Closing the window leaves the task running.
  - Real local `git diff` viewer and one-click cancel / re-dispatch / edit controls.
- **Zero Credential Proxying**: Invokes your official local `codex.exe` (`codex exec --json`), automatically detecting `PATH` or Codex Desktop's newest versioned binary under `%LOCALAPPDATA%\OpenAI\Codex\bin\`.
- **Session Resume**: Re-dispatching the same task resumes its Codex session when compatible and enabled; otherwise it starts a fresh session. Workspace edits are retained.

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

### Desktop completion notifications

Enable the plugin Sidecar in the Antigravity App. Its entry in `~/.gemini/config/config.json` is `sidecars["codex-bridge/completion"].enabled = true`. Keep the App and the Bridge MCP server running while Codex works. Closing the MCP server cancels its active jobs. [Google Sidecar configuration](https://antigravity.google/docs/sidecars)

For a desktop dispatch with the default `wait_seconds=0`, the bridge uses the host's conversation ID and checks that the Sidecar is listening. The `end_turn` response lets the agent finish the current turn. After execution and verification, the Sidecar invokes the App's `agentapi send-message` with the task and run IDs. A new run on the same task receives a new ID. Cancelled runs do not send a review prompt. Inline waits, manual panel dispatches and clients without the desktop callback keep their existing workflows.

The task panel shows delivery status. A restarted Sidecar picks up undelivered results. If the App rejects a message or exits during delivery, open the dispatching conversation and ask it to review the task ID shown in the panel. The bridge records the delivery attempt before calling `agentapi` to avoid duplicate prompts after a crash.

If startup reports `Failed to load bridge data`, back up the named JSON file, repair it or restore a known-good copy, then restart the bridge. The bridge does not replace unreadable or invalid JSON with defaults.

## Architecture

- `src/server/codex-runner.ts` — `AgentRunner` interface + `CodexCliRunner` (`codex exec --json`, `-o`, stdin prompt, process-tree supervision).
- `src/server/scheduler.ts` — Autonomous dispatch, template inheritance, event-driven `waitForTasks`, global concurrency cap, FIFO queue pump, workspace write lock, and verification runner.
- `src/server/git-utils.ts` — Local `git status` / `git diff` collector and verification command runner.
- `src/server/store.ts` — Atomic JSON persistence in `${PLUGIN_DATA}`.
- `src/server/index.ts` — MCP Server exposing autonomous orchestration tools + MCP App resource (`ui://codex-bridge/app.html`).
- `src/ui/` — Self-contained MCP App UI built with `@modelcontextprotocol/ext-apps`.
- `plugin/` — Antigravity plugin manifest, `mcp_config.json`, logo, and bundled `codex-bridge` skill.
