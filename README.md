# Antigravity Codex Bridge

An Orca-style **Antigravity MCP App Plugin** for orchestrating your local official **Codex CLI** (including the CLI bundled with **Codex Desktop**) on fixed-instruction tasks while Antigravity handles creative design, planning, and final code review.

## Key Features

- **Manual Approval Gate (Zero Auto-Spam)**: Antigravity pushes structured drafts into the panel; Codex CLI only runs after you review and click **确认并派发**.
- **Orca-Style Responsive Orchestrator UI**:
  - `Project -> Branch -> Codex Session` collapsible tree with cross-project **source conversation attribution** (`conversation_id` + `conversation_title`).
  - Automatic 3-tier responsive layout (`wide` 3-pane / `medium` 2-pane + overlay / `narrow` Aux Pane full-width workbench + slide-over drawers) so the center workbench is never squished.
- **Customizable Multi-Set Templates**: Configure multiple template suites (Frontend TS, Python Backend, General Ops, or your own) persisted locally in `${PLUGIN_DATA}/templates.json`.
- **Local Concurrency & Safety Controls**:
  - Global max concurrent Codex executions (default `1`, strictly serial).
  - Overflow policy (`block` or local FIFO `queue`).
  - Per-workspace write lock (prevents two write tasks from modifying the same repo concurrently).
  - Local timeout & hourly soft cap (zero external billing/quota API calls).
- **Zero Credential Proxying**: Invokes your official local `codex.exe` (`codex exec --json`), automatically detecting `PATH` or Codex Desktop's bundled `%LOCALAPPDATA%\OpenAI\Codex\bin\codex.exe`.
- **Independent Runs**: Every dispatch starts a new Codex session with the full task prompt. Re-dispatching does not inherit conversation context or undo changes already in the workspace.

## Development & Installation

```bash
# Install dependencies
npm install

# Typecheck and run unit tests
npm run typecheck
npm test

# Build dist/server.mjs + dist/app.html and install to ~/.gemini/config/plugins/codex-bridge
npm run install-plugin
```

If startup reports `Failed to load bridge data`, back up the named JSON file, repair it or restore a known-good copy, then restart the bridge. The bridge does not replace unreadable or invalid JSON with defaults.

## Architecture

- `src/server/codex-runner.ts` — `AgentRunner` interface + `CodexCliRunner` (`codex exec --json`, `-o`, stdin prompt).
- `src/server/scheduler.ts` — Global concurrency cap, queue pump, workspace write lock, and verification runner.
- `src/server/git-utils.ts` — Local `git status` / `git diff` collector and verification command runner.
- `src/server/store.ts` — Atomic JSON persistence in `${PLUGIN_DATA}`.
- `src/ui/` — Self-contained MCP App UI built with `@modelcontextprotocol/ext-apps`.
- `plugin/` — Antigravity plugin manifest, `mcp_config.json`, logo, and bundled `codex-bridge` skill.
