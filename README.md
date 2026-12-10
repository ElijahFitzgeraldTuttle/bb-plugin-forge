# Forge for BB (`bb-plugin-forge`)

Continuous learning and local long-term semantic memory for [BB](https://getbb.app).

After a conversation goes quiet, Forge reviews what happened and extracts:

- **Long-term memories & lessons** stored in local [Mnemosyne](https://github.com/mnemosyne-oss/mnemosyne) SQLite banks with local `bge-small-en-v1.5` embeddings (no remote embedding API).
- **Skill fixes & new skills** stored per bot or per project, loaded on demand via `forge_skill_load` (and promotable to `~/.bb/skills`).
- **Tested script tools** (Python or Node) built when the same command sequence repeats across 3+ conversations, hash-verified before every run via `forge_tool_run`.
- **Weekly gardener** that runs overnight to merge fragmented memories, forget stale duplicates, and archive unused skills or tools — all undoable.

Works **per-bot** automatically if you have [Bots Sidebar](https://github.com/tobi/bb-bots-sidebar) installed, and automatically falls back to **per-project** learning on plain BB installs.

---

## Install

Requires **BB >= 0.46** and **Python 3.10+** (or [`uv`](https://docs.astral.sh/uv/)).

```bash
bb plugin install https://github.com/ElijahFitzgeraldTuttle/bb-plugin-forge
```

On first startup, the Memory service creates a private Python venv inside BB's plugin data directory, installs `mnemosyne-memory[embeddings]`, and downloads the ~65 MB local `bge-small-en-v1.5` embedding model. Everything stays local inside BB's plugin data folder.

To update later:

```bash
bb plugin update forge
```

---

## Pages & Surfaces

- **Forge** (left sidebar): review queue (`Approve` / `Reject`), `Learned` history with one-click `Undo`, `Skills` browser (`Promote` / `Archive` / `Restore`), `Tools` code viewer & activation, `Reviews` log, and per-bot/per-project learning modes (`Off` / `Memory` / `Full`).
- **Memory** (left sidebar): 2-D semantic embedding map, 30-day chart, hybrid keyword + semantic search, and delete controls.
- **Settings → Plugins → Forge**: configure scope mode (`auto` / `bots` / `projects` / `both`), default learning mode, `autoApprove`, optional reviewer provider & model, idle wait, daily review cap, gardener cadence, and skill/tool limits.

---

## Quick Configuration

By default:
- `scopeMode` is **`auto`** (per-bot when `bots-sidebar` is installed, per-project otherwise).
- `autoApprove` is **`off`** so you can inspect skill fixes, new skills, and tool requests on the **Forge** page before they apply.
- Reviewer/gardener threads use your **BB default provider and model**. To pin a faster/cheaper model for background reviews:

```bash
bb forge config provider claude-code
bb forge config model claude-sonnet-5-5
```

Or configure the same options in **Settings → Plugins → Forge**.

---

## CLI Cheat Sheet

```bash
bb forge status                           # Modes, settings, today's reviews
bb forge list --pending                   # Proposals waiting for review
bb forge show <id>                        # Inspect diff / SKILL.md / spec
bb forge approve <id>                     # Apply a proposal
bb forge undo <id>                        # Revert any applied proposal
bb forge mode "<name>" off|memory|full    # Set learning mode for a bot/project
bb forge review <thread-id>               # Force an immediate review
bb forge garden "<name>"                  # Run the gardener now
bb forge week                             # 7-day learning summary

bb forge memory status                    # Memory runtime status & counts
bb forge memory recall "<name>" <query>   # Hybrid semantic + keyword search
bb forge memory list "<name>"             # Recent memories
```

---

## Safety Guardrails

- **Secret scanning**: every memory, lesson, skill, and tool spec is scanned for API keys, tokens, private keys, and passwords before saving.
- **Tool integrity**: activating a Forge script tool runs its test and pins a SHA-256 hash of every file. If any file changes later, `forge_tool_run` blocks execution until re-reviewed.
- **Human review gates**: even when `autoApprove` is enabled, fixes that delete/rewrite lines in shared skills and tools with `external` side effects stay queued for approval (and notify via BB's built-in `push-notifications` plugin if enabled).
- **Live-reference protection**: skills mentioned in `~/.bb/AGENTS.md` or any project's `AGENTS.md` / `CLAUDE.md` / `REFERENCE.md` are never auto-archived.

---

## Develop

```bash
npm install
npm run typecheck
npm test
npm run build
```

## License

MIT
