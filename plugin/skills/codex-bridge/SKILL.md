---
name: codex-bridge
description: Delegate fixed-instruction coding tasks to the local official Codex CLI through the Codex Bridge Orca panel while Antigravity handles creative planning, architecture, and final diff review.
---

# Codex Bridge Collaboration Workflow

Use this skill whenever a task splits cleanly into **creative / architectural planning** (Antigravity) and **fixed-instruction execution** (local official Codex CLI — such as writing boundary unit tests, fixing lint/type errors, mechanical refactoring, boilerplate generation, or read-only audits).

## Core Guardrails

1. **Never auto-execute Codex CLI directly via shell when using Codex Bridge.** Always push a structured draft via `push_codex_draft` and let the user review and explicitly click **「确认并派发」** in the Codex Bridge panel.
2. **Always include accurate cross-project source attribution.** Pass the target project's absolute `cwd`, the current `conversation_id`, and a short, recognizable `conversation_title` so tasks from different Antigravity conversations never overwrite each other.
3. **Prefer `read-only` sandbox for analysis/audit tasks**, and only set `sandbox: "workspace-write"` when file edits are explicitly intended.
4. **Never inspect or proxy the user's OpenAI credentials.** Codex Bridge exclusively invokes the local official `codex` binary.

## Standard Workflow

### Step 1: Check user presets (optional but recommended)
Call `list_codex_presets` to see the user's configured template suites and align your drafted instructions, constraints, and `verify_command` with their standards.

### Step 2: Push a self-contained draft
Call `push_codex_draft` with:
- `title`: Concise task title (e.g., `"为 date.ts 补齐边界单测"`).
- `cwd`: Absolute path of the target project directory.
- `conversation_id` & `conversation_title`: Identify which Antigravity conversation originated this draft.
- `sandbox`: `"read-only"` or `"workspace-write"`.
- `verify_command`: Optional verification command (e.g., `"npm test -- --run"` or `"pytest -q"`).
- `prompt`: Self-contained instruction contract (Codex cannot see this chat!), explicitly specifying:
  1. Target files / scope
  2. Strict constraints (what NOT to modify)
  3. Acceptance criteria & expected summary format

Then call `open_codex_bridge` with `focus_task_id` (and `conversation_id` / `conversation_title`) so the side pane opens or refreshes directly onto the new draft waiting for the user's click.

### Step 3: Review Codex results when handed back
When the user clicks **「回传审查」** or asks you to review a completed Codex task:
1. Call `get_codex_task` with the `task_id`.
2. Inspect the real local `git diff`, verification command status, and Codex summary.
3. If changes are needed, write a complete new instruction that states what to fix and what to keep. The user can edit the instruction and click **「重新派发」**. Each dispatch starts a new `codex exec` session in the current workspace; it neither inherits prior conversation context nor reverts existing changes.
