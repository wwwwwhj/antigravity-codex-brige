# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Developers using Antigravity to autonomously orchestrate local official Codex CLI tasks (long-running coding, auditing, and review-rework loops). They use the Codex Bridge panel across both narrow Antigravity side panes (`aux_pane`) and full-page sidebar views (`global`) to scan task status at a glance, inspect execution streams and real `git diff` changes, and occasionally adjust presets, templates, or manual re-dispatch parameters.

## Product Purpose

Provide a live control plane and presets workbench for Antigravity's autonomous Codex CLI orchestration. Success means a developer can immediately see which tasks are running, queued, completed, or failed across projects and branches, read execution output and file diffs without visual clutter, open a live terminal or session snapshot when needed, and configure unattended defaults without friction.

## Positioning

A local-first MCP App control plane paired directly with the user's official local `codex` CLI binary — zero credential proxying, real local git diffs, cross-project Antigravity conversation attribution, global concurrency & workspace write-lock guards, and seamless session resume on rework.

## Operating Context

- Embedded inside Antigravity as an MCP App iframe (`ui://codex-bridge/app.html`) in two surfaces: narrow side pane (`aux_pane`, typically ~380–650px wide) and full-page global view (`global`, 1000px+ wide).
- Live theme switching between Antigravity's dark and light host themes via MCP Apps `styles.variables` (`--color-background-*`, `--color-text-*`, `--color-border-*`, `--font-sans`).
- High-frequency operations: scanning active/recent tasks by project and branch, reading execution logs/results and session snapshots, inspecting git diffs and jumping to workspace files, cancelling/continuing/re-dispatching tasks, and opening live Windows Terminal viewers.
- Occasional operations: editing delegation loop mode, concurrency limits, model/reasoning defaults, template suites, and local `codex` binary path.

## Capabilities and Constraints

- Single self-contained HTML artifact (`dist/app.html`, bundled via `esbuild` from `src/ui/index.html` + `src/ui/main.ts`) under strict CSP (`default-src 'none'`; inline CSS/JS and inline SVG allowed, no external font/script/image URLs).
- Must strictly adapt to Antigravity host light and dark themes using the standard MCP Apps CSS custom properties with complete fallbacks.
- All existing MCP App tool interactions (`app_get_state`, `app_update_draft`, `app_dispatch_approved_task`, `app_cancel_task`, `app_delete_task`, `app_save_suites`, `app_save_settings`, `app_reset_hourly`, `app_detect_codex`, `app_session_snapshot`, `app_open_live_terminal`, `toggle-aux-pane`, `sendMessage`) must remain intact.
- Chinese UI language; verbose helper prose and repetitive badges may be streamlined for faster scanning while preserving all factual identifiers (task IDs, conversation attribution, CLI preview, exit codes, verification results, and delivery status).

## Brand Commitments

- Name: **Codex Bridge**.
- User-pinned reference direction: OpenAI Codex (Desktop / Web App) style — calm, restrained, high-craft developer workbench aesthetic with restructured information hierarchy across header, sidebar, execution timeline, composer/action bar, diff inspector, templates, session viewer, and settings.

## Evidence on Hand

- Existing implementation: `src/ui/index.html`, `src/ui/main.ts`, `src/ui/timeline-logs.ts`, `plugin/assets/logo.svg`.
- Build & verification scripts: `npm run typecheck`, `npm test`, `npm run build`, `npm run install-plugin`.

## Product Principles

1. **Status at a glance**: Task state, elapsed time, and active runs are legible within one second in both narrow side panes and wide views.
2. **Content over chrome**: Execution logs, diffs, prompts, and run facts take center stage; borders, pills, and secondary metadata recede.
3. **Calm precision**: Every control follows one consistent, restrained component vocabulary across sidebar, timeline, composer, inspector, and full-page views.
4. **Adaptive by construction**: Seamless parity across dark and light host themes and across narrow, medium, and wide container widths.
