# Birdseye (`stacksjs/birdseye`)

Ultra-lightweight, realtime, read-only local dashboard, CLI, and opt-in agent skill suite for monitoring parallel AI coding agents across **Antigravity (Gemini / Neon)**, **Claude Code (Opus / Sonnet)**, and **Codex (OpenAI)** on a single Mac.

Built standalone with **Bun**, **`@stacksjs/stx`**, **`bun-plugin-stx`**, and **`@stacksjs/ts-css`** with zero SQLite and a lightweight self-cleaning disk cache (8-hour log TTL, persistent session cards until `/unreport`).

## Core Design

- **Strictly opt-in, sticky per session**: Agents that do not invoke `/report` behave 100% normally with zero hooks, zero polling, and zero dashboard noise. Once `/report` is invoked (even as a standalone activation message), reporting stays active across every subsequent turn in that chat until `/unreport` is called.
- **Pure one-way realtime focus whiteboard**: Workers push reports via `POST /api/report` and the dashboard streams updates over SSE (`GET /api/stream`). Four read-only status filter tabs (**`Urgent`**, **`Active`**, **`CLI Mode`**, **`Done`**) show one live activity category at a time as full-width post-it cards, paired with a collapsible sticky **Live Summaries** sidebar (`Overseer`, `Ingest`, `Rules`) and full-prompt modal with zero borders and zero mutation buttons.
- **Automatic live activity state machine**:
  - Any session started with `/report` (`/report active`, `/report semibg`, `/report bg`) appears under **Active** (warm amber) while writing code (`--mode coding`).
  - Switching to tests, builds, or background scripts (`--mode cli`) moves the card into **CLI Mode** (cool blue) so you know it stopped editing code and is running background tasks.
  - Asking a question (`--mode question`) elevates the card to **Urgent** (soft rose), and resuming returns it automatically.
  - Completing all coding and background tasks (`--mode done`) moves the card to **Done** (calm soft green), ready for your next prompt or `/oversee suggest`.
- **Persistent session cards & 8-hour log pruning**:
  - Activated session cards (`~/.cache/birdseye/runs/*.json`) persist on the board for as long as the session is active and are only removed when you invoke `/unreport` (`birdseye leave`) or `birdseye clean`.
  - Ephemeral ingest logs and overseer notes under `~/.cache/birdseye/` auto-prune after 8 hours (`BIRDSEYE_TTL_MINUTES`, default `480`).
  - Persistent standing rules live under `~/.config/birdseye/rules.json` and are never deleted by cache pruning or `birdseye clean`.

## Installation

```bash
bun install
bun run src/cli.ts install-skills
```

`install-skills` creates symlinks for:

- `~/.local/bin/birdseye` -> `./src/cli.ts`
- `~/.gemini/config/skills/{report,oversee,unreport}` (Antigravity)
- `~/.claude/skills/{report,oversee,unreport}` (Claude Code)
- `~/.codex/skills/{report,oversee,unreport}` (Codex CLI)

Ensure `~/.local/bin` is on your `PATH`.

## Running the Wallboard

Start manually:

```bash
birdseye serve
# Listening on http://127.0.0.1:4199 (override with BIRDSEYE_PORT or --port)
```

Or install the optional macOS LaunchAgent (`~/Library/LaunchAgents/com.stacksjs.birdseye.plist`):

```bash
birdseye daemon install
birdseye daemon status
birdseye daemon uninstall
```

## CLI Reference

```bash
# Start HTTP + SSE server and 8h log/note pruner (session cards persist until /unreport)
birdseye serve [--port 4199]

# Send one-way agent report (15s throttle, auto-bypasses on lane/mode switch, question, done, or --force)
birdseye report --lane active --mode coding --detail "router/middleware" \
  --model "Antigravity Neon" --origin chris --done "Wired routes" --next "Run tests"

# Remove this agent card from Birdseye & /oversee while preserving today's commit count (used by /unreport)
birdseye leave --model "Antigravity Neon"

# Pull live fleet snapshot (used by /oversee)
birdseye state
birdseye state --json

# Post, replace, or dismiss Overseer summary notes (tag urgent alerts with --run/--app for auto-clear on recovery)
birdseye note --level info --author "Antigravity Neon" \
  --title "Morning sweep" --body "All 4 workers healthy; 1 card waiting for review." [--replace]
birdseye note --level urgent --run "<run-id>" --app "<app>" --author "Antigravity Neon" \
  --title "Approve push" --body "Tests green; waiting for push confirmation."
birdseye note remove <note-id>
birdseye note clear [--level urgent]

# Publish or inspect the combined Workday Progress breakdown (used by /oversee workday)
birdseye workday --author "Antigravity Neon" \
  --headline "Shipped LinkedIn OAuth, Craft 0.0.616 builds, and Birdseye isolation" \
  --overview "Combined progress across active repos today." \
  --items - <<'EOF'
- [shipped] postline: Closed #130 LinkedIn OAuth and verified live publish
- [in-progress] stacks: Upgrading core email templates and running lint
EOF
birdseye workday show
birdseye workday clear

# Attach a ready-to-paste next prompt directly onto a Done card (used by /oversee suggest)
birdseye suggest --app stacks --author "Antigravity Neon" \
  --summary "Harden core/events type definitions" \
  --prompt - <<'EOF'
/report bg
In ~/Documents/Projects/stacks, narrow remaining any types in core/events and verify with bun test.
EOF

# Manage persistent standing rules (~/.config/birdseye/rules.json)
birdseye rules list
birdseye rules add "Run builds and tests sequentially" --category workflow
birdseye rules remove <rule-id>

# Wipe ephemeral disk cache (~/.cache/birdseye/) while preserving standing rules
birdseye clean

# Symlink skills and CLI binary
birdseye install-skills
```

## HTTP & SSE Endpoints

Bound strictly to `127.0.0.1` (`BIRDSEYE_PORT`, default `4199`):

- `GET /` - STX wallboard UI hydrated with SSR state and live SSE stream
- `POST /api/report` - One-way agent report ingest (enforces strict one agent per directory; returns `409 Conflict` if another agent already claims that directory)
- `POST /api/leave`, `DELETE /api/run/:id` - Remove an agent card from dashboard and `/oversee` while preserving today's commits
- `GET /api/state` - Full `BirdseyeState` JSON (`Cache-Control: private, no-store`)
- `GET /api/stream` - Realtime SSE stream (`event: state`, `event: prune`, 25s `: ping` keepalive)
- `POST /api/overseer`, `DELETE /api/overseer`, `DELETE /api/overseer/:id` - Post, replace, clear, or dismiss Overseer notes (8h TTL)
- `GET /api/workday`, `POST /api/workday`, `DELETE /api/workday` - Read, publish/append, or clear today's combined Workday Progress breakdown (resets daily)
- `POST /api/suggest`, `DELETE /api/suggest/:runId` - Attach or clear an Overseer AI suggestion and ready-to-paste prompt on a card
- `GET /api/rules`, `POST /api/rules`, `DELETE /api/rules/:id` - Persistent standing rules API
- `DELETE /api/cache` - Clear ephemeral disk cache immediately
- `GET /api/health` - Lightweight health probe

## Verification

Run sequentially on macOS:

```bash
bun x --bun tsc --noEmit && bunx --bun pickier . && bun test
```
