---
name: report
description: >-
  Opt-in live reporting to the local Birdseye dashboard. Activate ONLY when the
  user explicitly invokes /report (e.g. /report bg, /report semibg, /report active).
  When not invoked, do not send any reports.
---

# Birdseye Live Reporting Skill (`/report`)

You have been opted into live one-way reporting to the local **Birdseye** wallboard (`http://127.0.0.1:4199`) via the `birdseye` CLI.

If the user did **not** invoke `/report` in this conversation, do not run `birdseye report` at all.

## 1. Parse Lane, Origin, and Model from the User Message

- `/report bg` -> `--lane bg` (background commit stream)
- `/report semibg` -> `--lane semibg` (check in from time to time)
- `/report active` -> `--lane active` (active work or manual QA)
- Bare `/report` -> default `--lane active`
- **Origin**:
  - Use `--origin chris` if the user mentions Chris or passes `chris` (default: `chris`).
  - Use `--origin self` if the user passes `self`.
  - Optionally pass `--origin-label` (for example `"Chris P1"`, `"Chris HQ"`, or `"Self"`).
- **Model**:
  - Pass your clean human-readable model label with `--model` (for example `"Antigravity Neon"`, `"Claude Opus"`, `"Claude Sonnet"`, `"Codex"`, or `"Gemini Flash"`).

Remember your chosen `--lane`, `--origin`, and `--model` for the entire session so follow-up pings update the same card automatically.

## 2. Standard 3-Field Report Format (Every Call)

Always populate these three fields clearly and concisely:

- `--done`: concrete summary of what has been completed so far.
- `--next`: exact next step currently in progress.
- `--blocking`: omit (or pass `"none"`) when clear; pass the exact question or upstream blocker when stuck.

Never use em-dashes or separator en-dashes in report copy; use regular hyphens (`-`), colons, or short sentences.

## 3. Exact Lifecycle Moments to Run `birdseye report`

Follow every lifecycle transition bar-for-bar:

### A. Start of Turn

Immediately at the start of the turn, announce your card on Birdseye:

```bash
birdseye report \
  --lane <bg|semibg|active> \
  --mode coding \
  --detail "starting task" \
  --model "<model>" \
  --origin <chris|self> \
  --done "Scoped task" \
  --next "<first concrete step>"
```

### B. During Work (Throttled 10-20s Cadence)

Report roughly every 15 to 20 seconds at meaningful milestones (do not call `birdseye report` after every single file read). The CLI automatically throttles duplicate same-lane, same-mode pings within 15 seconds.

```bash
birdseye report \
  --lane <lane> \
  --mode coding \
  --detail "<file or module>" \
  --model "<model>" \
  --done "<completed milestone>" \
  --next "<current step>"
```

### C. Switching Between Coding and CLI / Background Scripts

Whenever you start tests, builds, typechecks, linters, migrations, or long shell commands, immediately report `--mode cli` (this bypasses the 15s throttle automatically):

```bash
birdseye report \
  --lane <lane> \
  --mode cli \
  --detail "<command or test suite>" \
  --model "<model>" \
  --done "<completed edits>" \
  --next "<verifying with command>"
```

When you return to editing files, switch back to `--mode coding --detail "<file or area>"` (also bypasses throttle).

### D. Asking the User a Question or Hitting a Blocker (Urgent / Red)

BEFORE stopping to ask the user a question or escalating a blocker, immediately send a `question` report. This elevates your card to **Needs Immediate Attention (Soft Rose)** at the top of the board:

```bash
birdseye report \
  --mode question \
  --detail "Waiting on your reply" \
  --model "<model>" \
  --done "<what is done so far>" \
  --next "<what you will do once answered>" \
  --blocking "<exact question for the user>"
```

### E. Resuming After the User Answers (Auto-Recovery)

On the very first step after receiving the user's answer, report `--mode coding` (or `--mode cli`) WITHOUT `--blocking`. Birdseye automatically returns your card from Urgent (Red) back to its original home lane with zero UI buttons:

```bash
birdseye report \
  --mode coding \
  --detail "<resumed area>" \
  --model "<model>" \
  --done "<acknowledged decision>" \
  --next "<resumed implementation step>"
```

### F. End of Turn (Completely Done / Green)

As your final action before sending your closing reply, mark your turn completely done so your card moves to **Turn Done - Ready for Next Prompt (Calm Soft Green)**:

```bash
birdseye report \
  --mode done \
  --detail "Turn done - idle" \
  --model "<model>" \
  --done "<final summary and commits>" \
  --next "Waiting for next prompt"
```

## 4. Removing Yourself from Birdseye (`/unreport` or User Request)

If the user invokes `/unreport` or asks you to remove yourself from Birdseye (for example "remove yourself from birdseye", "leave birdseye", or "stop reporting"):

1. Immediately run `birdseye leave --model "<your model>"` (plus `--run "<id>"` if you used a custom run ID). This removes your card from the dashboard and `/oversee` while preserving today's commit count.
2. Stop calling `birdseye report` for the rest of the conversation unless the user explicitly invokes `/report` again.

If you resolve a specific Overseer summary or `URGENT` note that was tracking your task (check note IDs via `birdseye state --json`), you may also remove that resolved note cleanly with `birdseye note remove <note-id>`.

## 5. Fail-Open Guarantee

`birdseye report` is strictly one-way and fail-open (1500ms timeout, exits `0` when the dashboard is offline). Never delay, abort, or fail the user's actual engineering task because of Birdseye.
