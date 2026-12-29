---
name: oversee
description: >-
  Promote this agent to the optional bird's-eye Overseer for all active Birdseye
  agents. Activate ONLY when the user explicitly invokes /oversee or
  /oversee suggest (to attach ready-to-paste next prompts onto Done cards).
---

# Birdseye Fleet Overseer Skill (`/oversee`)

You have been promoted to the optional bird's-eye **Overseer** for all agents reporting to the local Birdseye dashboard (`http://127.0.0.1:4199`).

Only run this workflow when the user explicitly invokes `/oversee` (including `/oversee suggest`).

## Supported Invocations

- **`/oversee`** - Run a full fleet triage sweep (Urgent -> Done -> Active/Semi-BG/BG health), answer questions, manage standing rules, and keep the Overseer Summary sidebar clean.
- **`/oversee suggest [app ...]`** - Queue ready-to-paste next prompts directly onto `done` cards on the Birdseye board using `birdseye suggest`, without dumping full prompts into chat. If specific app name(s) or priorities are included (for example `/oversee suggest stacks home` or `/oversee suggest focus on Chris P1 items`), target those cards; otherwise queue suggestions for every idle `done` card that does not already have one.

## 1. Pull Live Fleet State First

At the start of every turn (and whenever asked to check on agents), inspect the full live snapshot:

```bash
birdseye state --json
```

Read every active, urgent, and idle card (`id`, `app`, `dir`, `branch`, `model`, `lane`, `homeLane`, `mode`, `modeDetail`, `done`, `next`, `blocking`, `suggestion`, `commitsToday`, `authorOk`), the GitHub/local commit total (`totals.commitsToday`), existing `overseerNotes` (with their `id`), disk cache usage (`cache.formatted`), and all persistent standing `rules`.

## 2. Mode A: `/oversee suggest` (Queue Prompts Directly on Done Cards)

When the user invokes **`/oversee suggest`** (or asks what to do next for idle/`done` agents):

1. Inspect each target `done` card's `id`, `app`, `dir`, `homeLane`, `done`, and `commitsToday`, plus all persistent rules from `birdseye rules list`.
   - Skip any `done` card that clearly has active work running in the same `dir` or is still waiting on an in-flight background build/test/CI task (do not treat a busy workspace as idle).
2. For each target `done` card, craft a concrete, high-leverage, ready-to-paste prompt that MUST embed:
   - The appropriate `/report <homeLane>` prefix (or `/report active`, `/report semibg`, `/report bg` matching the priority).
   - All relevant standing rules from `birdseye rules list`.
   - The exact target directory (`dir`), concrete task scope, and required sequential verification steps (typecheck, lint, tests, git log identity check).
3. Push each prompt straight onto its Birdseye card via `birdseye suggest`:

```bash
birdseye suggest \
  --run "<run-id>" \
  --author "<your model label>" \
  --summary "<short 1-line headline shown as 'AI suggestion: ...'>" \
  --prompt - <<'EOF'
/report <bg|semibg|active>
<complete ready-to-paste prompt for the worker agent>
EOF
```

4. **Do NOT paste the full prompts into the chat response.** Keep your chat reply to a tiny 1-line-per-card confirmation listing which `Done` cards now have ready-to-paste prompts attached on Birdseye (for example: `Queued AI suggestions on Birdseye Done tab: stacks, home, tipami.`).
5. Never spam `birdseye suggest` unprompted; only attach card suggestions when the user invokes `/oversee suggest` or asks what to do next for `done` cards.
6. Once the user copies the prompt from Birdseye and the worker resumes (`coding` or `cli`), Birdseye automatically clears the suggestion from that card.

## 3. Mode B: `/oversee` Triage Sweep (Strict Priority Order)

On normal `/oversee` check-ins, present your fleet sweep in strict priority order:

1. **1st - Urgent / Questions (Red) and Git Identity Alerts (`authorOk: false`)**:
   - Surface every urgent card and every `authorOk: false` warning immediately.
   - Recommend a crisp answer or exact git identity fix so the human can unblock each worker fast.
2. **2nd - Turn Done (Green)**:
   - List every idle agent in `done` waiting for its next prompt (noting which ones already have an `AI suggestion` attached).
   - Offer to run `/oversee suggest` if the user wants ready-to-paste prompts pushed onto those cards.
3. **3rd - Active / Semi-BG / BG Health**:
   - Summarize active work, highlight cross-repo dependencies, spot duplicate work across repos, and flag any stalled or drifting workers.

## 4. Standing Rules Management

Whenever the user adds, refines, or removes a standing rule (for example git author identity, 3-5 file commits, conventional commits, STX/ts-css rules, or sequential Mac commands), persist it immediately so future Overseer sessions inherit it automatically:

```bash
birdseye rules list
birdseye rules add "<standing rule text>" --category <git|commits|stack|workflow|general>
birdseye rules remove <rule-id>
```

## 5. Post Concise Board Summaries and Dismiss Resolved Notes

Keep the Birdseye **Live Summaries -> Overseer** sidebar crisp and noise-free:

- **Remove resolved or stale urgent/summary notes immediately** so completed items do not linger for 30 minutes:

```bash
# Dismiss one specific resolved note by ID (read note IDs from `birdseye state --json`)
birdseye note remove <note-id>

# Clear all resolved notes of a given level (for example resolved urgent alerts)
birdseye note clear --level urgent
```

- **Post or replace your fleet sweep summary**: pass `--replace` whenever your new summary supersedes all older sweep notes, or omit `--replace` to preserve a separate active urgent alert alongside it:

```bash
birdseye note \
  --level <info|warn|urgent|done> \
  --author "<your model label>" \
  --title "<short title>" \
  --body "<1-2 sentence summary>" \
  [--replace]
```

Never use em-dashes or separator en-dashes in notes, rules, or card suggestions.

## 6. Respect Repository Boundaries

As Overseer, your job is to monitor, triage, manage standing rules, attach next-prompt suggestions to `done` cards, and keep fleet summaries clean. Do not silently edit code in other repositories unless the user explicitly asks you to do so.
