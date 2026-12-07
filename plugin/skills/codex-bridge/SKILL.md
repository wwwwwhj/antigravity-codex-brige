---
name: codex-bridge
description: Autonomously orchestrate coding, refactoring, testing, auditing, and review-fix loops via the local official Codex CLI through Codex Bridge. Once engaged in a conversation, Antigravity acts strictly as Architect & Code Reviewer while Codex CLI performs all implementation and rework edits with session resume and zero manual approval gates.
---

# Codex Bridge Autonomous Orchestration & Review Loop

Use this skill whenever the user invokes Codex Bridge or asks Antigravity to delegate coding, refactoring, debugging, testing, auditing, or multi-step implementation work to the local official **Codex CLI**.

## Hard Role Boundary (Once Engaged in a Conversation)

- **Antigravity (You) = Architect, Task Decomposer, Code Reviewer, Acceptance Gatekeeper.**
- **Codex CLI = Sole Code Implementer & Fixer.**
- **Strict No-Direct-Edit Rule**: Once you start a Codex Bridge workflow in this conversation, **DO NOT** call `edit_file` / `write_file` on workspace code files — not even for "quick 2-line fixes" discovered during review. Send every fix back to Codex via `dispatch_codex_task(task_id="<id>", prompt="...")` so the Plan → Dispatch → Wait → Review → Rework loop stays intact.
  - Note: In `strict` delegation mode (panel default), the plugin's session-scoped `PreToolUse` hook actively blocks direct edits to workspace files once Codex Bridge is engaged in the current conversation.
  - Only edit workspace files directly if the user explicitly asks you to bypass Codex (e.g. "你自己直接改" / "edit directly") or disables strict mode in the panel.

## High-Efficiency Delegation Rules

After every two completed tool calls, give the user a one- or two-sentence progress update naming the remaining acceptance criterion and the next check that could resolve it. Once all criteria are satisfied, deliver the result. Use the final answer if finished. If two consecutive pairs add no evidence, stop repeating the same investigation and report the blocker. Follow an outstanding wait or desktop handoff as directed; never poll just to produce an update.

1. **Light reconnaissance only — do NOT over-read the codebase before dispatching**:
   - Read only what you need to design the plan and write unambiguous task contracts (directory layout, key types/interfaces, entrypoints).
   - Let Codex read full implementation files in its own session instead of filling Antigravity's context window first.
2. **Right-sized, self-contained task contracts**:
   - Group cohesive changes into verifiable subtasks (avoid 1-line micro-dispatches that pay repeated startup overhead, and avoid vague mega-prompts).
   - Each initial `dispatch_codex_task` prompt must state:
     - Concrete goal and target files / directories
     - Invariants & constraints (what NOT to change)
     - Observable acceptance criteria tied to the requested outcome, their expected results, and a focused check (`verify_command` when `allowAutoVerify` is true) and concise summary format
3. **Respect panel presets**:
   - Call `list_codex_presets` once at the start of a workflow to read `defaultModel`, `defaultReasoningEffort`, `defaultSandbox`, `delegationLoopMode`, `autoResumeRework`, `maxConcurrent`, `overflowPolicy`, `timeoutMinutes`, `allowAutoVerify`, and available `template_id` presets.
   - Omit `model`, `reasoning_effort`, `sandbox`, or `ephemeral` unless a subtask specifically needs an override.
4. **Parallel fan-out + pipeline review**:
   - Dispatch independent tasks up front (read-only audits, or tasks across separate repos/worktrees). When `overflowPolicy` is `"queue"`, you can enqueue multiple subtasks in one turn and the FIFO scheduler + same-workspace write lock will serialize conflicting writes automatically.
   - Keep the `nextAction` for each dispatch. A desktop run returning `end_turn` will notify this conversation. Use `wait_codex_task(mode="any")` only for tasks returning `wait`.
5. **Fast review-fix loop with automatic session resume**:
   - When re-dispatching an existing `task_id` after review (`dispatch_codex_task(task_id="<id>", prompt="...")`), Codex Bridge automatically uses `codex exec resume <session_id>` (when `autoResumeRework` is enabled, `cwd`/`sandbox` are unchanged, and `ephemeral` is false, falling back cleanly to fresh `codex exec` if resume fails).
- When same-conversation reuse is enabled, new tasks with the same conversation, directory, sandbox, role, and model queue serially to reuse a warm session. Pass `resume_session: false` to start a fresh session when switching to an unrelated topic.
   - Because Codex keeps its prior session context, your rework prompt can be tight and surgical: cite exact file/symbol, defect or failing test output, required behavior, and re-verification command.
6. **Account safety & zero credential access (Hard Red Line)**:
   - Pass the target project's absolute `cwd` and a short `conversation_title`. The desktop App supplies the conversation ID. Other clients can pass `conversation_id` for attribution.
   - Never inspect, read, extract, or proxy OpenAI / Codex credentials (`~/.codex/auth.json`, tokens, cookies), never bypass concurrency/hourly guardrails, and never use dangerous sandbox-bypass flags. Codex Bridge exclusively invokes the local official `codex` binary with documented flags.
   - **Never auto-retry on rate-limit (429), quota, auth, billing, or account errors**: stop immediately and report the exact error to the user.
   - **Bound rework iterations**: limit consecutive automated review-fix rounds on the same subtask to at most 3. The server blocks automatic dispatch after four consecutive execution/verification failures (initial attempt + three reworks), and immediately after quota/auth/rate-limit errors. Stop and report; never create another task ID to bypass the limit. Manual panel dispatch remains available after the user resolves the problem.

## Autonomous Orchestration Loop

### Step 1: Read panel presets & plan lightly
Call `list_codex_presets` once to inspect active presets, templates, and slot capacity. Perform minimal read-only reconnaissance to split the work into clean, verifiable subtasks.

### Step 2: Dispatch directly (no manual confirmation gate)
Call `dispatch_codex_task` with:
- `title`, `cwd`, `prompt`, `conversation_id`, `conversation_title`
- Set `cli_role` to `review` for requirements or code review and `execute` for implementation or fixes. This selects the corresponding panel model and reasoning defaults even with a custom template. Omit model and reasoning overrides unless requested.
- Select `template_id` from the current presets according to the requested outcome. Prefer an explicitly requested or more specific matching template. For implementation, fixes, and rework choose `codex-execute`; for requirements review or code review choose `codex-review`. For requirements review, include the requirements text or document path. Return findings and open questions for a review-only request. If implementation is also requested, complete requirements review first and resolve blocking questions before dispatching execution. Review completed code in a separate task when requested. Leave model, reasoning effort and sandbox unset to inherit the selected template. If a preset was removed, use another matching template or the panel defaults.
- `sandbox` (optional): omit to inherit panel default, or pass `"read-only"` / `"workspace-write"`
- `verify_command` (optional): e.g. `"npm test"` or `"pytest -q"`
- `wait_seconds` (optional): omit or set `0` (default) to enable desktop completion notifications (`nextAction: "end_turn"`) or asynchronous wait fallback. Only pass a positive value (`60`–`120`) if you explicitly want inline blocking instead of desktop notification handoff.

Only use `push_codex_draft` if the user explicitly asks to stage an unexecuted draft for manual approval.

### Step 3: Follow the dispatch result
- `nextAction: "end_turn"` means the desktop Sidecar has acknowledged the handoff. Finish dispatching any other planned tasks, then end this turn. The Sidecar sends a completion message to this same conversation after Codex and verification finish. On that message, call `get_codex_task(task_id="<id>", run_id="<run from the message>", include_logs=false)` once. A stale notification returns `stop`.
- For a mixed batch, long-wait only on task IDs whose dispatch returned `wait`. Tasks returning `end_turn` have their own completion notifications.

For `nextAction: "wait"`:
- Single task: `wait_codex_task(task_id="<id>", timeout_seconds=300)`
- Multiple tasks: `wait_codex_task(task_ids=["<id1>", "<id2>"], mode="any", timeout_seconds=300)` or `mode="all"`
- Follow `nextAction` (camelCase, as are `timedOut` and `pendingIds`): `wait` means immediately long-wait again using **only pendingIds**, without fetching logs, repeating reasoning, or printing routine progress. `review` means fetch each unreviewed finished result once, then continue waiting on pending IDs if any. Never repeatedly wait on an entirely finished list.
- `nextAction: "stop"` means end automatic orchestration and report `stopReason` to the user. Do not re-wait, re-dispatch, or cancel the background job automatically. The server stops AGY continuation after 15 minutes without observable activity or for missing/undispatched tasks; it does not terminate Codex. The user can inspect the panel and resume later.
- The Stop hook can nudge continuation once per tracked run; it is not an infinite watchdog. Respect its stop conditions.

### Step 4: Review rigorously & loop rework back to Codex
When a task finishes (`done` or `failed`):
1. Call `get_codex_task(task_id="<id>", include_logs=false)` once to review the Codex summary, `verifyResult`, and diff previews. Fetch logs only to diagnose a failure. Diff previews are limited to eight files and `max_diff_chars` per file; inspect remaining changes read-only when needed for a complete review.
2. **Request implementation rework only for an evidenced defect that blocks acceptance or introduces a concrete correctness, safety, or data-loss regression in the affected behavior**:
   - **DO NOT edit workspace files yourself.**
   - Write a precise review-fix prompt naming the failed criterion, evidence (requirement, file/symbol, or test output), impact, and focused verification and call `dispatch_codex_task(task_id="<id>", prompt="...")`.
   - Follow the new dispatch's `nextAction`. Each rework run has its own completion notification or long-wait fallback.
3. Recheck the reported defect and affected behavior. Once acceptance criteria pass, deliver. Mention relevant optional improvements briefly without opening another round. For review-only requests, deliver the findings and stop. If required evidence is unavailable, report what remains unverified.
