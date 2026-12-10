---
name: forge
description: Inspect and steer what Forge learns (memories, skills, and tools) with the `bb forge` CLI. Use when the user asks what was learned, wants to approve, reject, or undo a proposal, manage learned skills or tools, change learning modes or settings, or trigger a review or gardener pass.
---

# Forge

Forge reviews conversations after they go quiet (`idleMinutes`, default 20) and extracts durable lessons:

- **memory** / **lesson**: saved into the scope's local Mnemosyne semantic memory bank at once (undoable).
- **skill.patch**: a fix to a skill used in that conversation (either a shared BB skill or a learned Forge skill).
- **skill.new**: a new learned skill stored in Forge's database, loaded on demand via `forge_skill_load`.
- **tool.request**: a small tested Python or Node script tool for commands repeated across at least 3 separate conversations in 30 days. Approving it spawns a builder thread that writes `tool.json`, entry script, and test under `~/.bb/forge-tools/<scope>/<tool>/`. Activating runs the test and pins a SHA-256 hash of the files; if files change later, runs are blocked until re-reviewed. Active tools are called via `forge_tool_run`.

Forge works per-bot when the **Bots Sidebar** (`bots-sidebar`) plugin is installed, and automatically falls back to per-project learning on plain BB installs (configurable via `scopeMode` in Plugin Settings).

Each bot or project has a learning mode: `off`, `memory` (memories only), or `full` (memories + skill fixes + new skills + script tools). By default `autoApprove` is `off` so skill and tool proposals wait on the **Forge** sidebar page. Turn `autoApprove` on in Plugin Settings or with `bb forge config autoApprove on` to apply proposals automatically (shared-skill rewrites and external-effect tools still wait for human approval).

The weekly **gardener** (`gardenDays`, default 7, runs between 2 and 6 AM local time) tidies each store by forgetting stale/duplicate memories, merging fragmented memories, and archiving or merging redundant skills and tools. Every gardener change is an undoable proposal.

## Commands

| Command | Effect |
| --- | --- |
| `bb forge status` | Scope mode, settings, targets, and today's review count. |
| `bb forge list [--bot <target>] [--pending]` | Recent proposals with ids. |
| `bb forge show <id>` | One proposal in full (including diffs and SKILL.md). |
| `bb forge approve <id>` / `reject <id>` | Decide a pending proposal. |
| `bb forge undo <id>` | Revert an applied memory, skill fix, new skill, or gardener edit. |
| `bb forge skills [--bot <target>] [--all]` | Learned skills with use counts and ids. |
| `bb forge skill-show <id>` | Print one learned skill's SKILL.md. |
| `bb forge archive <id> [--yes]` / `restore <id>` | Hide or restore a learned skill. |
| `bb forge promote <id>` | Copy a learned skill into `~/.bb/skills` so every thread sees it. |
| `bb forge tools [--bot <target>]` | Learned script tools with status, use counts, and ids. |
| `bb forge tool-show <id>` | Print every file of a tool for code review. |
| `bb forge tool-activate <id>` | Run a tool's test, pin its hash, and activate it. |
| `bb forge tool-archive <id>` / `tool-restore <id>` | Hide or restore a tool. |
| `bb forge tool-run <id> '<json>'` | Run an active tool with JSON arguments. |
| `bb forge mode <target> <off\|memory\|full>` | Set how much a bot or project learns. |
| `bb forge review <thread-id>` | Review a thread now (skips idle wait, score, and daily cap). |
| `bb forge runs` | Recent reviews and gardener runs, including skipped ones. |
| `bb forge garden <target>` | Queue the gardener for one bot or project now. |
| `bb forge week [--days n]` | Per-target summary of what Forge learned and gardened. |
| `bb forge config [key value]` | Show or change Forge settings. |
| `bb forge memory status\|list\|recall\|remember\|forget` | Inspect or edit Mnemosyne memory banks directly. |

## Rules

- Approving, rejecting, undoing, archiving, restoring, promoting, and activating tools are the user's decisions. Never activate a tool for the user without them reviewing its code first.
- Changing learning modes or settings is also the user's call.
