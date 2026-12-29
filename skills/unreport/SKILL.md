---
name: unreport
description: >-
  Opt out and remove the current agent session from the local Birdseye dashboard
  and Overseer state while preserving today's commit count. Activate when the
  user invokes /unreport or asks to remove this agent from Birdseye.
---

# Birdseye Opt-Out Skill (`/unreport`)

The user wants this agent session removed from the local **Birdseye** dashboard and **Overseer** fleet list, while keeping today's commit count intact.

## 1. Remove This Session Card Immediately

Run `birdseye leave` once from the current workspace, passing the same `--model` label (and `--run` only if you pinned a custom run ID) that you used with `/report`:

```bash
birdseye leave --model "<your model label>"
```

If you pinned a custom `--run` ID earlier, pass it explicitly:

```bash
birdseye leave --run "<run-id>" --model "<your model label>"
```

What this does automatically:

- Uses your detected per-agent runtime session ID (`agent-<12-hex>`) so only THIS agent's card is removed, leaving any sibling agents working in the same repository completely untouched.
- Deletes this session's card from the Birdseye dashboard immediately over SSE.
- Removes this session from `birdseye state` so `/oversee` no longer tracks or triages it.
- Preserves this repository's `commitsToday` count in Birdseye's daily commit ledger (`~/.cache/birdseye/commits-today.json`) so total commits today never decrease.

## 2. Stop Reporting for the Rest of This Conversation

After running `birdseye leave`:

- Do **not** run `birdseye report` again in this conversation unless the user explicitly opts back in with `/report`.
- Confirm concisely to the user that this session has been removed from Birdseye while keeping today's commit count preserved.
