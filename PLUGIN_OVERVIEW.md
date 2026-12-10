Turn finished BB conversations into lasting memories, reusable skills, and
tested script tools — automatically, with a human review queue and one-click undo.

## What you get

- A **Forge** page in the left sidebar showing proposals waiting for approval,
  everything learned so far (with one-click undo), active and archived skills,
  script tools with a built-in code viewer, recent review runs, and per-target
  learning modes (`off`, `memory`, `full`).
- A **Memory** page in the left sidebar with a 2-D semantic map of each bank,
  a 30-day activity chart, hybrid keyword + embedding search, and delete controls.
- Native agent tools injected into threads: `bot_memory_recall`,
  `bot_memory_remember`, `bot_memory_update`, `bot_memory_forget`,
  `bot_memory_stats`, `forge_skill_load`, and `forge_tool_run`.
- The `bb forge` CLI (including `bb forge memory ...`) and a bundled `forge`
  agent skill.

## How it works

1. When a thread goes idle for `idleMinutes` (default 20), Forge reads the
   unreviewed stretch of its event log and scores it cheaply (user corrections,
   failed commands, nudges, question cards, skill uses). Routine stretches below
   `minScore` are skipped at zero model cost.
2. Worthwhile stretches run a hidden single-turn reviewer thread that proposes
   durable memories, structured lessons, fixes to existing skills, new skills,
   and (after 3+ separate conversations repeat the same command pattern) specs
   for tested Python or Node script tools.
3. Memories are stored locally in per-scope Mnemosyne SQLite banks with local
   embeddings (`BAAI/bge-small-en-v1.5`) so nothing leaves your machine.
4. Proposals wait for approval on the **Forge** page by default, or apply
   automatically if you enable `autoApprove` (shared-skill rewrites and
   external-effect tools always stay gated for human review). Every applied
   change can be undone, and a weekly overnight gardener tidies stale or
   duplicate items.
5. Works per-bot when **Bots Sidebar** (`bots-sidebar`) is installed, and
   automatically falls back to per-project learning on plain BB installs.

## Requirements

- Python 3.10+ or `uv` on `PATH` for the local Mnemosyne memory sidecar (first
  run creates a private virtual environment inside BB's plugin data directory
  and downloads the ~65 MB `bge-small-en-v1.5` embedding model).
- Background reviewer and gardener threads use your configured BB default
  provider and model (overridable in Plugin Settings or `bb forge config`).
