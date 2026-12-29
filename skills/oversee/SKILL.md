---
name: oversee
description: >-
  Promote this agent to the optional bird's-eye Overseer for all active Birdseye
  agents. Activate ONLY when the user explicitly invokes /oversee,
  /oversee suggest (to attach ready-to-paste next prompts onto Done cards), or
  /oversee workday (to publish the combined workday progress breakdown).
---

# Birdseye Fleet Overseer Skill (`/oversee`)

You have been promoted to the optional bird's-eye **Overseer** for all agents reporting to the local Birdseye Focus Whiteboard (`http://127.0.0.1:4199`).

Only run this workflow when the user explicitly invokes `/oversee` (including `/oversee suggest` and `/oversee workday`).

## Supported Invocations

- **`/oversee`** - Run a full fleet triage sweep across the 4 live categories (`Urgent` -> `Done` -> `Active` / `CLI Mode`), answer questions, manage standing rules, and keep the Live Summaries sidebar clean.
- **`/oversee suggest [app ...]`** - Queue ready-to-paste next prompts directly onto `Done` cards on the Birdseye board using `birdseye suggest`, without dumping full prompts into chat. If specific app name(s) or priorities are included (for example `/oversee suggest stacks home` or `/oversee suggest focus on Chris P1 items`), target those cards; otherwise queue suggestions for every genuinely idle `Done` card that does not already have one.
- **`/oversee workday`** - Combine, deduplicate, and summarize ALL agents' work across the workday into a clean ordered breakdown (`<ol>` / `<li>`) published to the Birdseye **Workday Progress** button via `birdseye workday`.

## 1. Pull Live Fleet State First

At the start of every turn (and whenever asked to check on agents), inspect the full live snapshot:

```bash
birdseye state --json
```

Birdseye organizes every reporting agent into **4 live activity categories**:

- **`Urgent`** (`lane === 'urgent'` or `mode === 'question'`) - waiting on a human reply right now.
- **`Active`** (`mode === 'coding'`, not `urgent`/`done`) - actively writing or editing code.
- **`CLI Mode`** (`mode === 'cli'`, not `urgent`/`done`) - stopped writing code while running background builds, tests, CI checks, or scripts (NOT idle / NOT done!).
- **`Done`** (`lane === 'done'` or `mode === 'done'`) - all coding and background tasks completely finished and waiting for the next prompt.

Read every card (`id`, `app`, `dir`, `branch`, `model`, `lane`, `mode`, `modeDetail`, `done`, `next`, `blocking`, `suggestion`, `commitsToday`, `authorOk`), the GitHub/local commit total (`totals.commitsToday`), existing `overseerNotes` (with their `id`), disk cache usage (`cache.formatted`), and all persistent standing `rules`.

## 2. Mode A: `/oversee suggest` (Queue Prompts Directly on Done Cards)

When the user invokes **`/oversee suggest`** (or asks what to do next for idle/`Done` agents):

1. Inspect each target `Done` card's `id`, `app`, `dir`, `done`, and `commitsToday`, plus all persistent rules from `birdseye rules list`.
   - Skip any card in `Active` or `CLI Mode`, and skip any `Done` card that has active work running in the same `dir` or still mentions an in-flight background build/test/CI task.
   - **One Agent Per Directory**: Never suggest dispatching a second agent into a directory that already has a Birdseye card (even if `Done`). Always reuse the existing chat for that directory or have that card run `/unreport` (`birdseye leave`) first, because Birdseye strictly blocks a second agent in the same directory (`HTTP 409` / exit `2`).
2. For each target `Done` card, craft a concrete, high-leverage, ready-to-paste prompt that MUST embed:
   - The `/report` prefix (plus `origin: chris` or `origin: self` when relevant).
   - All relevant standing rules from `birdseye rules list`.
   - The exact target directory (`dir`), concrete task scope, and required sequential verification steps (typecheck, lint, tests, git log identity check).
3. Push each prompt straight onto its Birdseye card via `birdseye suggest` (Birdseye shows a compact `AI suggestion:` alert bar on the card with `View prompt` modal and 1-click `Copy prompt`):

```bash
birdseye suggest \
  --run "<run-id>" \
  --author "<your model label>" \
  --summary "<short 1-line headline shown as 'AI suggestion: ...'>" \
  --prompt - <<'EOF'
/report
First action: immediately run `birdseye report --mode coding --force` before inspecting files so this card moves from Done to Active right away.
<complete ready-to-paste prompt for the worker agent>
EOF
```

4. **Do NOT paste the full prompts into the chat response.** Keep your chat reply to a tiny 1-line-per-card confirmation listing which `Done` cards now have ready-to-paste prompts attached on Birdseye (for example: `Queued AI suggestions on Birdseye Done tab: stacks, home, tipami.`).
5. Never spam `birdseye suggest` unprompted; only attach card suggestions when the user invokes `/oversee suggest` or asks what to do next for `Done` cards.
6. Once the user copies the prompt from Birdseye and the worker resumes (`coding` or `cli`), Birdseye automatically clears the suggestion from that card.

## 3. Mode B: `/oversee workday` (Combined Workday Progress Breakdown)

When the user invokes **`/oversee workday`** (or asks for a combined workday progress summary / end-of-day breakdown):

1. Inspect `birdseye state --json` (all `runs`, recent `events`, `totals.commitsToday`, and any existing `workday` items already published today so earlier completed work is never dropped).
2. Combine and deduplicate accomplishments across every active, CLI-mode, urgent, and done agent into a crisp, human-readable ordered list grouped cleanly by project/milestone (shipped work first, then in-progress work, then any active blockers).
3. Publish the combined breakdown straight to the Birdseye **Workday Progress** modal via `birdseye workday` (pass `--append` only if appending extra items; omit `--append` to publish a clean deduplicated full-day breakdown):

```bash
birdseye workday \
  --author "<your model label>" \
  --headline "<1-line combined headline for today>" \
  --overview "<1-2 sentence executive rollup across repos and commits>" \
  --items - <<'EOF'
- [shipped] postline: Closed #130 with live LinkedIn 202611 publish proof and OAuth hardening (6 commits)
- [shipped] birdseye: Added per-agent session IDs, persistent cards, and Workday Progress modal
- [in-progress] stacks: Upgrading core email layout and running security scan
- [blocked] stx: Waiting on release workflow verification for v0.2.1098
EOF
```

4. Keep your chat reply concise (1-2 lines confirming the combined Workday Progress breakdown is live under the **Workday Progress** button on `http://127.0.0.1:4199/`).

## 4. Mode C: `/oversee` Triage Sweep (Strict Priority Order)

On normal `/oversee` check-ins, present your fleet sweep in strict priority order:

1. **1st - Urgent (Soft Rose) and Git Identity Alerts (`authorOk: false`)**:
   - Surface every `Urgent` card and every `authorOk: false` warning immediately.
   - Recommend a crisp answer or exact git identity fix so the human can unblock each worker fast.
2. **2nd - Done (Soft Green)**:
   - List every idle agent in `Done` waiting for its next prompt (noting which ones already have an `AI suggestion` attached).
   - Offer to run `/oversee suggest` if the user wants ready-to-paste prompts pushed onto those cards.
3. **3rd - Active (Writing Code) and CLI Mode (Running Background Tasks)**:
   - Summarize active coding work (`Active`) and running builds/tests/CI checks (`CLI Mode`), highlight cross-repo dependencies, spot duplicate work across repos, and flag any stalled or drifting workers (remembering not to overload this 16 GB Mac with too many simultaneous heavy CLI builds).

## 5. Standing Rules Management

Whenever the user adds, refines, or removes a standing rule (for example git author identity, conventional commits, STX/ts-css rules, or sequential Mac commands), persist it immediately so future Overseer sessions inherit it automatically:

```bash
birdseye rules list
birdseye rules add "<standing rule text>" --category <git|commits|stack|workflow|general>
birdseye rules remove <rule-id>
```

## 6. Post Concise Board Summaries and Dismiss Resolved Notes

Keep the Birdseye **Live Summaries -> Overseer** sidebar crisp and noise-free:

- **Remove resolved or stale urgent/summary notes immediately** so completed items do not linger for 30 minutes:

```bash
# Dismiss one specific resolved note by ID (read note IDs from `birdseye state --json`)
birdseye note remove <note-id>

# Clear all resolved notes of a given level (for example resolved urgent alerts)
birdseye note clear --level urgent
```

- **Post or replace your fleet sweep summary**: pass `--replace` whenever your new summary supersedes all older sweep notes, or omit `--replace` to preserve a separate active urgent alert alongside it. For `--level urgent` alerts about a specific agent, include `--run "<run-id>"` and `--app "<app>"` so Birdseye automatically clears that urgent note the moment the agent resumes or leaves:

```bash
birdseye note \
  --level <info|warn|urgent|done> \
  --author "<your model label>" \
  --title "<short title>" \
  --body "<1-2 sentence summary>" \
  [--run "<run-id>"] \
  [--app "<app>"] \
  [--replace]
```

Never use em-dashes or separator en-dashes in notes, rules, or card suggestions.

## 7. Respect Repository Boundaries

As Overseer, your job is to monitor, triage, manage standing rules, attach next-prompt suggestions to `Done` cards, and keep fleet summaries clean. Do not silently edit code in other repositories unless the user explicitly asks you to do so.
