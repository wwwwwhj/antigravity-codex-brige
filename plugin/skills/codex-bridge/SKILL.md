---
name: codex-bridge
description: Autonomously dispatch and orchestrate long-running coding tasks on the local official Codex CLI through Codex Bridge, inheriting user-configured panel presets (models, templates, concurrency, timeouts) with zero manual approval gate.
---

# Codex Bridge Autonomous Orchestration Workflow

Use this skill whenever Antigravity should delegate coding, testing, refactoring, auditing, or multi-step long-running execution directly to the local official **Codex CLI** via Codex Bridge.

**Role split**:
- **Codex Bridge Panel**: User configures presets (default model, reasoning effort, default sandbox, template suites, concurrency slots, FIFO queue policy, timeout, auto-verify) and monitors live logs/diffs or intervenes if needed.
- **Antigravity (You)**: Plans architecture, decomposes long tasks into verifiable subtasks, dispatches directly to Codex CLI with **no manual second confirmation**, waits for completion, inspects real `git diff` + verification results, and iterates autonomously until the full goal is achieved.

## Core Principles

1. **Direct autonomous dispatch (no manual confirmation gate)**: Call `dispatch_codex_task` to start or queue Codex CLI immediately. Only use `push_codex_draft` if the user explicitly asks to stage an unexecuted draft for review.
2. **Respect panel presets**: Call `list_codex_presets` before starting a workflow to read the user's configured defaults (`defaultModel`, `defaultReasoningEffort`, `defaultSandbox`, `maxConcurrent`, `overflowPolicy`, `timeoutMinutes`, `allowAutoVerify`) and template suites. Omit `model`, `reasoning_effort`, `sandbox`, or `ephemeral` unless the task specifically requires an override.
3. **Self-contained task contracts**: Each `dispatch_codex_task` call starts an independent `codex exec` session that cannot see this Antigravity chat. Every prompt must clearly state:
   - Target files / directories and concrete goal
   - Constraints (what NOT to modify)
   - Acceptance criteria and concise summary format
4. **Accurate attribution**: Pass the target project's absolute `cwd`, `conversation_id`, and a short `conversation_title`.
5. **Never inspect or proxy OpenAI credentials**: Codex Bridge exclusively invokes the local official `codex` binary.

## Autonomous Long-Task Orchestration Loop

### Step 1: Read panel presets and current capacity
Call `list_codex_presets` once at the start of a long task to see:
- Active presets (`defaultModel`, `defaultReasoningEffort`, `defaultSandbox`, `maxConcurrent`, `overflowPolicy`, `timeoutMinutes`, `allowAutoVerify`)
- Available `template_id` presets (e.g. `fe-unit-test`, `fe-lint-fix`, `fe-dead-code`, `py-pytest`)
- Current running/queued slots and Codex CLI readiness

### Step 2: Decompose and dispatch directly
Call `dispatch_codex_task` with:
- `title`: Concise subtask title
- `cwd`: Absolute path to the target project directory
- `prompt`: Complete self-contained instruction contract
- `template_id` (optional): Inherit template rules, sandbox, model, and verify command automatically (`use_template_prompt: true` by default)
- `sandbox` (optional): `"read-only"` for audits/analysis, `"workspace-write"` for edits (omit to inherit template or panel default)
- `verify_command` (optional): Shell verification command (e.g. `"npm test"`, `"pytest -q"`) run automatically after Codex finishes when `allowAutoVerify` is enabled
- `wait_seconds` (optional): `0` (default, async) for long or parallel tasks; set e.g. `60`–`120` only for quick single subtasks

When `overflowPolicy` is `"queue"` (recommended for long tasks), you can enqueue multiple subtasks and the local FIFO scheduler will automatically start each task as slots and workspace write locks release.

### Step 3: Wait cleanly and monitor long tasks
Use `wait_codex_task` instead of tight polling loops:
- Single task: `wait_codex_task(task_id="<id>", timeout_seconds=180)`
- Parallel fan-out: `wait_codex_task(task_ids=["<id1>", "<id2>"], mode="any", timeout_seconds=180)` to react immediately as each subtask completes, or `mode="all"` to join a stage.
- If `timed_out: true` (a long task is still running past one wait slice — note that `wait_codex_task` slicing does **not** kill Codex; when panel `timeoutMinutes` is `0`, Codex has no hard execution timeout), inspect the returned `phase`, `elapsedMs`, `lastEventAt`, and recent log tail. If Codex is making healthy progress, call `wait_codex_task` again. Only call `cancel_codex_task(task_id="<id>")` if it is clearly stuck or heading in the wrong direction.

### Step 4: Verify, iterate, and complete
When a task finishes (`done` or `failed`):
1. Review the returned Codex summary, `verifyResult`, real local `git diff`, and logs (call `get_codex_task(task_id="<id>")` if you need full diffs after a multi-task wait).
2. If tests failed or changes are incomplete, write a complete corrective prompt and re-dispatch directly via `dispatch_codex_task(task_id="<id>", prompt="...")` (starts a fresh `codex exec` run in the current workspace without reverting existing edits) or dispatch the next pipeline stage.
3. Repeat Steps 2–4 autonomously until all subtasks and final verification pass, then present a concise summary of all completed work and diffs.
