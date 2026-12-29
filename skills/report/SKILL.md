---
name: report
description: >-
  Opt-in live reporting to the local Birdseye dashboard. Activate ONLY when the
  user explicitly invokes /report (e.g. /report, /report active, /report bg,
  /report semibg). When not invoked, do not send any reports.
---

# Birdseye Live Reporting Skill (`/report`)

You have been opted into live one-way reporting to the local **Birdseye** Focus Whiteboard (`http://127.0.0.1:4199`) via the `birdseye` CLI.

If the user did **not** invoke `/report` in this conversation, do not run `birdseye report` at all.

> **SESSION-LONG ACTIVATION (PERSISTS UNTIL `/unreport`)**: Once the user invokes `/report` ONCE in this conversation (even as a standalone message before their actual task prompt), Birdseye reporting is **permanently ACTIVATED for the ENTIRE conversation** across Turn 2, Turn 3, long idle gaps, and every subsequent prompt, even when the user does NOT type `/report` again. Your card stays on the Birdseye board indefinitely and reporting stays ON until the user explicitly invokes `/unreport` (`birdseye leave`).
>
> **MANDATORY FIRST ACTION ON EVERY USER TURN**: As your **VERY FIRST tool call** on EVERY subsequent user prompt in this activated session (BEFORE reading files, running git commands, or writing a plan), immediately run `birdseye report --mode coding --force --detail "starting turn" ...` so your card moves into **`Active`** within 1 second and clears any old Overseer suggestion!

## 1. How the 4 Live Board Categories Work

Birdseye groups every reporting session into **4 live activity categories** driven strictly by `--mode`:

1. **`Active`** (`--mode coding`) - actively writing or editing code.
2. **`CLI Mode`** (`--mode cli`) - stopped writing code while running background tasks, builds, tests, CI checks, or long shell commands (not done yet!).
3. **`Urgent`** (`--mode question`) - blocked or asking the user a question that needs an immediate reply.
4. **`Done`** (`--mode done`) - ALL coding and background tasks completely finished and idle, waiting for the user's next prompt.

Parse optional modifiers from the user message:

- Bare `/report` or `/report active` -> `--lane active`
- `/report semibg` -> `--lane semibg` (still displayed under `Active` while coding and `CLI Mode` while running commands)
- `/report bg` -> `--lane bg` (still displayed under `Active` while coding and `CLI Mode` while running commands)
- **Origin**:
  - Use `--origin chris` if the user mentions Chris or passes `chris` (default: `chris`).
  - Use `--origin self` if the user passes `self`.
  - Optionally pass `--origin-label` (for example `"Chris P1"`, `"Chris HQ"`, or `"Self"`).
- **Model & Session Identity**:
  - Pass your clean human-readable model label with `--model` (for example `"Antigravity Neon"`, `"Claude Opus"`, `"Claude Sonnet"`, `"Codex"`, or `"Gemini Flash"`).
  - Birdseye automatically detects your unique per-agent runtime session ID (`ANTIGRAVITY_SOURCE_METADATA` `conversationId`, Claude Code / Codex / Cursor session env vars, or terminal pane ID) and assigns one directory-independent `agent-<12-hex>` card ID per session.
  - **Strict One Agent Per Directory**: Birdseye allows at most **one** agent card per directory at any time (even if the existing card is `Done`). If another agent already claims that directory, `birdseye report` exits with code `2` (`BLOCKED - Directory ... is already claimed by ...`). When you see exit code `2`, **STOP immediately** without editing files or running git commands in that directory, report the conflict to the user, and wait until the other session runs `/unreport` (`birdseye leave`) or the user switches you to another repo.
  - If you pivot to a free repository in the same conversation, Birdseye updates your single card in place while preserving the previous repo's commits in today's ledger.
  - Only pass `--run "<id>"` if you explicitly want to pin a custom card ID.

## 2. Standard 3-Field Report Format (Every Call)

Always populate these three fields clearly and concisely:

- `--done`: concrete summary of what has been completed so far.
- `--next`: exact next step currently in progress.
- `--blocking`: omit (or pass `"none"`) when clear; pass the exact question or upstream blocker when stuck.

Never use em-dashes or separator en-dashes in report copy; use regular hyphens (`-`), colons, or short sentences.

## 3. Exact Lifecycle Moments to Run `birdseye report`

Follow every lifecycle transition bar-for-bar:

### A. Activation & Start of Every Turn (`Active` - VERY FIRST Tool Call!)

- **If the user sends `/report` alone (with no task yet)**: immediately register the activated session on Birdseye with `--force` (`birdseye report --lane <lane> --mode done --force --detail "Activated - ready for prompt" --model "<model>" --origin <chris|self> --done "Birdseye reporting activated for this session" --next "Waiting for your prompt"`) and reply in one line confirming reporting is now active for every turn in this chat.
- **On EVERY user task prompt in this session (Turn 1 with task, Turn 2, Turn 3, ...)**, before reading any files, inspecting git, or building a step checklist, immediately run `birdseye report --force` as your very first tool call so your card moves into **Active** right away:

```bash
birdseye report \
  --lane <active|semibg|bg> \
  --mode coding \
  --force \
  --detail "starting task" \
  --model "<model>" \
  --origin <chris|self> \
  --done "Received new prompt" \
  --next "<first concrete step>"
```

### B. While Writing Code (`Active`, Throttled 10-20s Cadence)

Report roughly every 15 to 20 seconds at meaningful milestones (do not call `birdseye report` after every single file read). The CLI automatically throttles duplicate same-mode pings within 15 seconds.

```bash
birdseye report \
  --mode coding \
  --detail "<file or module>" \
  --model "<model>" \
  --done "<completed milestone>" \
  --next "<current step>"
```

### C. Running Builds, Tests, CI, or Background Commands (`CLI Mode`)

Whenever you stop editing code to run tests, builds, typechecks, linters, migrations, CI polls, or async background tasks (including when you yield a turn to wait for a running background task or subagent), immediately switch to **`--mode cli`**. This bypasses the 15s throttle and moves your card straight into the **`CLI Mode`** tab:

```bash
birdseye report \
  --mode cli \
  --detail "<command or test suite>" \
  --model "<model>" \
  --done "<completed edits>" \
  --next "<verifying with command>"
```

The moment you return to writing or editing code, switch right back to **`--mode coding --detail "<file or area>"`** (also bypasses throttle and moves your card back to **`Active`**).

**CRITICAL**: Yielding a turn while a background task (`1 task running`), build, test runner, or subagent is still running is **`CLI Mode`**, **NOT** `Done`! Never send `--mode done` while any background task is still running.

### D. Asking the User a Question or Hitting a Blocker (`Urgent`)

BEFORE stopping to ask the user a question or escalating a blocker, immediately send a `question` report. This pins your card under **`Urgent`** (soft rose):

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

On the very first step after receiving the user's answer, report `--mode coding` (back to `Active`) or `--mode cli` (into `CLI Mode`) WITHOUT `--blocking`. Birdseye automatically clears both your `Urgent` card state and any matching `urgent` Overseer summary notes for your run/app.

```bash
birdseye report \
  --mode coding \
  --detail "<resumed area>" \
  --model "<model>" \
  --done "<acknowledged decision>" \
  --next "<resumed implementation step>"
```

### F. All Coding and Background Tasks Complete (`Done`)

**ONLY** when ALL background tasks, builds, test suites, subagents, and checklist steps are 100% finished and you are completely idle waiting for the user's next prompt, run `--mode done` as your final action before sending your closing reply:

- **NEVER** send `--mode done` if any background command (`1 task running`), subagent, build, test, or pending checklist step (`1/5 steps`) is still in flight. Keep reporting `--mode cli` or `--mode coding` instead.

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

1. Immediately run `birdseye leave --model "<your model>"` (plus `--run "<id>"` only if you pinned a custom run ID). Birdseye uses your detected runtime session ID to remove only this agent's card from the dashboard and `/oversee` without touching sibling agents in the same repo, while preserving today's commit count.
2. Stop calling `birdseye report` for the rest of the conversation unless the user explicitly invokes `/report` again.

If you resolve a specific Overseer summary or `URGENT` note that was tracking your task (check note IDs via `birdseye state --json`), you may also remove that resolved note cleanly with `birdseye note remove <note-id>`.

## 5. Fail-Open Guarantee

`birdseye report` is strictly one-way and fail-open when the dashboard is offline (3000ms timeout, saves locally to `~/.cache/birdseye/` and exits `0`). The only intentional non-zero exit is **exit code `2` (`DIRECTORY_CONFLICT`)** when another agent already owns the same directory, in which case you must stop and inform the user instead of editing files there.
