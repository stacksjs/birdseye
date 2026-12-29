import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addOverseerNote,
  applyReport,
  attachSuggestion,
  clearDiskCache,
  clearOverseerNotes,
  clearSuggestion,
  clearWorkdayProgress,
  DirectoryConflictError,
  formatBytes,
  getBirdseyeState,
  getCacheStats,
  measureDiskCache,
  pruneExpiredCache,
  readEvents,
  readOverseerNotes,
  readRuns,
  readWorkdayProgress,
  removeOverseerNote,
  removeRun,
  resetPruneMeta,
  saveWorkdayProgress,
} from '../src/cache'
import { fetchGitHubCommitsToday, parseGitHubCommitsResponse } from '../src/github'
import { getCacheDir, getRulesFile, getRunsDir } from '../src/paths'
import { addRule, DEFAULT_STANDING_RULES, listRules, removeRule } from '../src/rules'

let tempRoot = ''
const origCacheEnv = process.env.BIRDSEYE_CACHE_DIR
const origConfigEnv = process.env.BIRDSEYE_CONFIG_DIR
const origTtlEnv = process.env.BIRDSEYE_TTL_MINUTES

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'birdseye-cache-test-'))
  process.env.BIRDSEYE_CACHE_DIR = join(tempRoot, 'cache')
  process.env.BIRDSEYE_CONFIG_DIR = join(tempRoot, 'config')
  delete process.env.BIRDSEYE_TTL_MINUTES
  resetPruneMeta()
})

afterEach(() => {
  if (origCacheEnv === undefined)
    delete process.env.BIRDSEYE_CACHE_DIR
  else
    process.env.BIRDSEYE_CACHE_DIR = origCacheEnv
  if (origConfigEnv === undefined)
    delete process.env.BIRDSEYE_CONFIG_DIR
  else
    process.env.BIRDSEYE_CONFIG_DIR = origConfigEnv
  if (origTtlEnv === undefined)
    delete process.env.BIRDSEYE_TTL_MINUTES
  else
    process.env.BIRDSEYE_TTL_MINUTES = origTtlEnv
  if (tempRoot && existsSync(tempRoot))
    rmSync(tempRoot, { recursive: true, force: true })
})

describe('Atomic disk cache and exact byte measurement', () => {
  it('writes runs atomically with zero leftover .tmp files and computes exact disk bytes', () => {
    const t0 = 1_700_000_000_000
    applyReport({
      runId: 'postline-neon',
      lane: 'active',
      mode: 'coding',
      modeDetail: 'router/middleware',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Antigravity Neon',
      done: 'Scaffolded routes',
      next: 'Add auth middleware',
      commitsToday: 3,
      authorOk: true,
    }, t0)

    const runsDir = getRunsDir()
    const runFiles = readdirSync(runsDir)
    expect(runFiles).toEqual(['postline-neon.json'])
    expect(runFiles.some(f => f.endsWith('.tmp'))).toBe(false)

    // Verify byte sum matches real filesystem file sizes
    let expectedBytes = 0
    for (const file of [
      join(runsDir, 'postline-neon.json'),
      join(getCacheDir(), 'events.ndjson'),
      join(getCacheDir(), 'commits-today.json'),
    ]) {
      expectedBytes += statSync(file).size
    }

    const measured = measureDiskCache()
    expect(measured.bytes).toBe(expectedBytes)
    expect(measured.fileCount).toBe(3)

    const stats = getCacheStats()
    expect(stats.bytes).toBe(expectedBytes)
    expect(stats.formatted).toBe(formatBytes(expectedBytes))
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(840)).toBe('840 B')
    expect(formatBytes(14_540)).toBe('14.2 KB')
    expect(formatBytes(1_572_864)).toBe('1.50 MB')
  })

  it('deduplicates commitsToday per repository directory across sequential handoffs', () => {
    const t0 = 1_700_000_000_000
    applyReport({
      runId: 'agent-a',
      lane: 'active',
      mode: 'coding',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Claude Opus',
      commitsToday: 5,
    }, t0)

    // Second agent cannot claim ~/Documents/Projects/stacks while agent-a is still there
    expect(() => applyReport({
      runId: 'agent-b',
      lane: 'bg',
      mode: 'cli',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Codex',
      commitsToday: 7,
    }, t0 + 500)).toThrow(DirectoryConflictError)

    // Once agent-a leaves, agent-b can claim ~/Documents/Projects/stacks and ledger deduplicates to max(5, 7) = 7
    removeRun({ runId: 'agent-a' }, t0 + 800)
    applyReport({
      runId: 'agent-b',
      lane: 'bg',
      mode: 'cli',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Codex',
      commitsToday: 7,
    }, t0 + 1000)
    applyReport({
      runId: 'agent-c',
      lane: 'semibg',
      mode: 'coding',
      app: 'mapshq',
      dir: '~/Documents/Projects/mapshq',
      model: 'Antigravity Neon',
      commitsToday: 2,
    }, t0 + 2000)

    const state = getBirdseyeState(listRules(), t0 + 3000)
    expect(state.totals.commitsToday).toBe(9)
    expect(state.totals.active).toBe(2)
    expect(state.totals.urgent).toBe(0)
    expect(state.totals.done).toBe(0)
  })

  it('removes a run from dashboard and overseer state while preserving today commit count', () => {
    const t0 = 1_700_000_000_000
    applyReport({
      runId: 'stacks-leave',
      lane: 'bg',
      mode: 'coding',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Antigravity Neon',
      commitsToday: 6,
    }, t0)
    applyReport({
      runId: 'home-stay',
      lane: 'active',
      mode: 'coding',
      app: 'home',
      dir: '~/Documents/Projects/home',
      model: 'Codex',
      commitsToday: 4,
    }, t0 + 1000)

    expect(getBirdseyeState(listRules(), t0 + 2000).totals.commitsToday).toBe(10)

    const left = removeRun({ runId: 'stacks-leave' }, t0 + 3000)
    expect(left.removed?.id).toBe('stacks-leave')
    expect(readRuns().map(r => r.id)).toEqual(['home-stay'])

    // Removed agent is gone from runs, yet commitsToday keeps all 6 + 4 = 10 commits
    const afterLeave = getBirdseyeState(listRules(), t0 + 4000)
    expect(afterLeave.runs.length).toBe(1)
    expect(afterLeave.totals.commitsToday).toBe(10)

    // Rejoining later today with 8 commits updates cleanly without double counting (8 + 4 = 12)
    applyReport({
      runId: 'stacks-rejoin',
      lane: 'bg',
      mode: 'coding',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Claude Opus',
      commitsToday: 8,
    }, t0 + 5000)
    expect(getBirdseyeState(listRules(), t0 + 6000).totals.commitsToday).toBe(12)

    // Next calendar day resets the daily commit ledger during prune
    const tomorrow = t0 + 25 * 60 * 60 * 1000
    pruneExpiredCache(tomorrow)
    expect(getBirdseyeState(listRules(), tomorrow).totals.commitsToday).toBe(0)
  })

  it('uses GitHub account commit totals and enriches per-repo counts when snapshot is synced', async () => {
    const t0 = Date.now()
    applyReport({
      runId: 'gh-stacks',
      lane: 'bg',
      mode: 'coding',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Antigravity Neon',
      commitsToday: 2,
    }, t0)

    const parsed = parseGitHubCommitsResponse({
      data: {
        user: {
          contributionsCollection: {
            totalCommitContributions: 82,
            restrictedContributionsCount: 3,
            commitContributionsByRepository: [
              { repository: { name: 'stacks', nameWithOwner: 'stacksjs/stacks' }, contributions: { totalCount: 8 } },
              { repository: { name: 'birdseye', nameWithOwner: 'stacksjs/birdseye' }, contributions: { totalCount: 27 } },
            ],
          },
        },
      },
    }, 'glennmichael123', '2026-12-29', t0)
    expect(parsed?.totalCommits).toBe(85)
    expect(parsed?.byRepo.stacks).toBe(8)
    expect(parsed?.byRepoFullName?.stacks).toBe('stacksjs/stacks')
    expect(parsed?.byRepoFullName?.birdseye).toBe('stacksjs/birdseye')

    // Local fallback breakdown before GitHub sync
    const localState = getBirdseyeState(listRules(), t0)
    expect(localState.commitsByRepo).toEqual([{ repo: 'stacks', commits: 2 }])

    const mockFetch = (async () => new Response(JSON.stringify({
      data: {
        user: {
          contributionsCollection: {
            totalCommitContributions: 82,
            restrictedContributionsCount: 0,
            commitContributionsByRepository: [
              { repository: { name: 'stacks', nameWithOwner: 'stacksjs/stacks' }, contributions: { totalCount: 9 } },
              { repository: { name: 'birdseye', nameWithOwner: 'stacksjs/birdseye' }, contributions: { totalCount: 27 } },
            ],
          },
        },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch

    const snapshot = await fetchGitHubCommitsToday({
      login: 'glennmichael123',
      token: 'fake-token',
      now: t0,
      fetchImpl: mockFetch,
    })
    expect(snapshot?.totalCommits).toBe(82)

    const state = getBirdseyeState(listRules(), t0)
    expect(state.totals.commitsToday).toBe(82)
    expect(state.totals.commitsSource).toBe('github')
    expect(state.totals.githubLogin).toBe('glennmichael123')
    expect(state.runs[0]?.commitsToday).toBe(9)
    expect(state.commitsByRepo).toEqual([
      { repo: 'birdseye', fullName: 'stacksjs/birdseye', commits: 27 },
      { repo: 'stacks', fullName: 'stacksjs/stacks', commits: 9 },
    ])
  })
})

describe('Zero-button lane and mode state machine', () => {
  it('transitions homeLane -> urgent question -> auto-recovered homeLane -> done -> new turn', () => {
    const t0 = 1_700_000_000_000

    // 1. Start in semibg coding
    const step1 = applyReport({
      runId: 'mapshq-opus',
      lane: 'semibg',
      mode: 'coding',
      modeDetail: 'tile-cache',
      app: 'mapshq',
      dir: '~/Documents/Projects/mapshq',
      model: 'Claude Opus',
      origin: 'chris',
      originLabel: 'Chris P1',
      done: 'Read tile loader',
      next: 'Implement LRU eviction',
    }, t0)
    expect(step1.run.lane).toBe('semibg')
    expect(step1.run.homeLane).toBe('semibg')
    expect(step1.run.mode).toBe('coding')
    expect(step1.run.blocking).toBeNull()

    // 2. Switch to CLI without repeating lane
    const step2 = applyReport({
      runId: 'mapshq-opus',
      mode: 'cli',
      modeDetail: 'bun test + build',
      done: 'Implemented LRU eviction',
      next: 'Run test suite',
    }, t0 + 5_000)
    expect(step2.run.lane).toBe('semibg')
    expect(step2.run.homeLane).toBe('semibg')
    expect(step2.run.mode).toBe('cli')
    expect(step2.run.originLabel).toBe('Chris P1')

    // 3. Escalate question -> moves to urgent, preserves homeLane = semibg
    const step3 = applyReport({
      runId: 'mapshq-opus',
      mode: 'question',
      blocking: 'Should tile TTL default to 15m or 30m?',
      done: 'Tests passing for core cache',
      next: 'Apply chosen TTL default',
    }, t0 + 10_000)
    expect(step3.run.lane).toBe('urgent')
    expect(step3.run.homeLane).toBe('semibg')
    expect(step3.run.mode).toBe('question')
    expect(step3.run.blocking).toBe('Should tile TTL default to 15m or 30m?')

    // 4. User replies and agent resumes coding -> automatically returns to semibg and clears blocking
    const step4 = applyReport({
      runId: 'mapshq-opus',
      mode: 'coding',
      modeDetail: 'config/ttl.ts',
      done: 'Set 30m TTL per your answer',
      next: 'Commit focused change',
    }, t0 + 20_000)
    expect(step4.run.lane).toBe('semibg')
    expect(step4.run.homeLane).toBe('semibg')
    expect(step4.run.mode).toBe('coding')
    expect(step4.run.blocking).toBeNull()

    // 5. Turn completely done -> moves to green done lane
    const step5 = applyReport({
      runId: 'mapshq-opus',
      mode: 'done',
      done: 'Committed tile TTL and pushed',
      next: 'Waiting for next prompt',
    }, t0 + 30_000)
    expect(step5.run.lane).toBe('done')
    expect(step5.run.homeLane).toBe('semibg')
    expect(step5.run.mode).toBe('done')

    // 6. New turn starts on same agent -> returns smoothly from done to homeLane
    const step6 = applyReport({
      runId: 'mapshq-opus',
      mode: 'coding',
      modeDetail: 'search-index',
      done: 'Scoped search task',
      next: 'Build tokenizer',
    }, t0 + 40_000)
    expect(step6.run.lane).toBe('semibg')
    expect(step6.run.homeLane).toBe('semibg')
    expect(step6.run.mode).toBe('coding')
    expect(step6.run.startedAt).toBe(t0)
  })

  it('attaches Overseer AI suggestion to done cards, floats them first, and auto-clears when agent resumes', () => {
    const t0 = 1_700_000_000_000
    applyReport({
      runId: 'stacks-done',
      lane: 'bg',
      mode: 'done',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Antigravity Neon',
      done: 'Finished core/maps',
      next: 'Waiting for next prompt',
    }, t0)
    applyReport({
      runId: 'home-done',
      lane: 'bg',
      mode: 'done',
      app: 'home',
      dir: '~/Documents/Projects/home',
      model: 'Codex',
      done: 'Finished compat sweep',
      next: 'Waiting for next prompt',
    }, t0 + 5_000)

    const attached = attachSuggestion({
      app: 'stacks',
      author: 'Antigravity Neon',
      summary: 'Tighten core/events union types',
      prompt: '/report bg\nNarrow any types in core/events and run bun test.',
    }, t0 + 6_000)
    expect(attached).not.toBeNull()
    expect(attached!.run.id).toBe('stacks-done')
    expect(attached!.run.suggestion?.summary).toBe('Tighten core/events union types')

    // Even if home-done gets a newer done ping, stacks-done with suggestion floats first in done lane
    applyReport({
      runId: 'home-done',
      mode: 'done',
      done: 'Still idle',
    }, t0 + 10_000)
    const state = getBirdseyeState(listRules(), t0 + 11_000)
    expect(state.totals.suggestionsReady).toBe(1)
    expect(state.runs[0]?.id).toBe('stacks-done')

    // Resuming coding auto-clears the queued suggestion
    const resumed = applyReport({
      runId: 'stacks-done',
      mode: 'coding',
      modeDetail: 'core/events',
      done: 'Started narrowing core/events',
      next: 'Run typecheck',
    }, t0 + 15_000)
    expect(resumed.run.lane).toBe('bg')
    expect(resumed.run.suggestion).toBeNull()

    // Manual clearSuggestion works on an existing run
    attachSuggestion({
      runId: 'home-done',
      summary: 'Check win32 path oracle',
      prompt: '/report bg\nInspect win32 path oracle.',
    }, t0 + 16_000)
    const cleared = clearSuggestion('home-done', t0 + 17_000)
    expect(cleared?.suggestion).toBeNull()
  })

  it('refuses premature done while tasks run and blocks any second agent in the same directory', () => {
    const t0 = 1_700_000_000_000

    // Premature done while detail says running tests -> kept in homeLane as cli
    const premature = applyReport({
      runId: 'agent-061689ce1bd4',
      lane: 'bg',
      mode: 'done',
      modeDetail: 'Running bun-node-wave7.test.ts',
      app: 'home',
      dir: '~/Documents/Projects/home',
      model: 'Antigravity',
      done: 'Updated 6 files',
      next: 'Running tests before rebuilding zig-out/bin/home',
    }, t0)
    expect(premature.run.lane).toBe('bg')
    expect(premature.run.mode).toBe('cli')

    // Agent A finishes and lands in Done
    applyReport({
      runId: 'agent-aaaa11112222',
      lane: 'semibg',
      mode: 'done',
      modeDetail: 'Turn done - idle',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Antigravity Neon',
      commitsToday: 4,
      done: 'Closed #130 LinkedIn OAuth',
      next: 'Waiting for next prompt',
    }, t0 + 1_000)

    // Agent B (different runId) trying to report in the exact same directory is strictly blocked (even though Agent A is Done)
    expect(() => applyReport({
      runId: 'agent-bbbb33334444',
      lane: 'bg',
      mode: 'coding',
      modeDetail: 'Stacks 0.76.26 upgrade',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Antigravity',
      commitsToday: 2,
      done: 'Started upgrade',
      next: 'Bump stacks packages',
    }, t0 + 2_000)).toThrow(DirectoryConflictError)

    // Legacy report without runId is also strictly blocked from entering an occupied directory
    expect(() => applyReport({
      lane: 'active',
      mode: 'coding',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Antigravity Neon',
      done: 'Legacy script ping',
      next: 'Continue work',
    }, t0 + 3_000)).toThrow(DirectoryConflictError)

    // Agent A's Done card remains completely intact and untouched
    const postlineRuns = readRuns().filter(r => r.app === 'postline')
    expect(postlineRuns.map(r => r.id)).toEqual(['agent-aaaa11112222'])
    expect(postlineRuns[0]?.lane).toBe('done')

    // Existing agent in ~/Documents/Projects/home cannot pivot into occupied ~/Documents/Projects/postline
    expect(() => applyReport({
      runId: 'agent-061689ce1bd4',
      lane: 'bg',
      mode: 'coding',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Antigravity',
      done: 'Attempted pivot',
      next: 'Should be blocked',
    }, t0 + 3_500)).toThrow(DirectoryConflictError)
    expect(readRuns().find(r => r.id === 'agent-061689ce1bd4')?.dir).toBe('~/Documents/Projects/home')

    // removeRun with an explicit runId that does not exist must NEVER fall through to deleting Agent A
    const missingLeave = removeRun({
      runId: 'agent-cccc55556666',
      dir: '~/Documents/Projects/postline',
      app: 'postline',
      model: 'Antigravity Neon',
    }, t0 + 4_000)
    expect(missingLeave.removed).toBeNull()
    expect(readRuns().some(r => r.id === 'agent-aaaa11112222')).toBe(true)

    // Once Agent A leaves via /unreport, Agent B is immediately allowed to claim ~/Documents/Projects/postline
    removeRun({ runId: 'agent-aaaa11112222' }, t0 + 4_500)
    const allowedB = applyReport({
      runId: 'agent-bbbb33334444',
      lane: 'bg',
      mode: 'coding',
      modeDetail: 'Stacks 0.76.26 upgrade',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Antigravity',
      commitsToday: 2,
      done: 'Started upgrade',
      next: 'Bump stacks packages',
    }, t0 + 5_000)
    expect(allowedB.run.id).toBe('agent-bbbb33334444')
    expect(allowedB.run.lane).toBe('bg')
  })

  it('pivots a single agent card across directories while preserving prior repo commits and clearing stale branch', () => {
    const t0 = 1_700_000_650_000

    const first = applyReport({
      runId: 'agent-777788889999',
      lane: 'semibg',
      mode: 'coding',
      app: 'zig-video',
      dir: '~/Documents/Projects/zig-video',
      branch: 'feat/x86-ci',
      model: 'Antigravity Neon',
      commitsToday: 5,
      done: 'Fixed x86_64 CI',
      next: 'Switch to postline',
    }, t0)

    // Same agent pivots to a different directory without a branch (e.g. non-git or fresh repo)
    const pivoted = applyReport({
      runId: 'agent-777788889999',
      lane: 'semibg',
      mode: 'coding',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Antigravity Neon',
      commitsToday: 2,
      done: 'Started postline task',
      next: 'Audit OAuth callback',
    }, t0 + 30_000)

    expect(pivoted.run.id).toBe(first.run.id)
    expect(pivoted.run.startedAt).toBe(t0)
    expect(pivoted.run.app).toBe('postline')
    expect(pivoted.run.dir).toBe('~/Documents/Projects/postline')
    expect(pivoted.run.branch).toBeUndefined()
    expect(readRuns().length).toBe(1)
    // Prior zig-video commits (5) are preserved in the daily ledger alongside postline (2) = 7
    expect(getBirdseyeState(listRules(), t0 + 40_000).totals.commitsToday).toBe(7)
  })

  it('keeps legacy card identity stable across model-family variants and allows genuine done turns', () => {
    const t0 = 1_700_000_700_000

    const first = applyReport({
      lane: 'semibg',
      mode: 'done',
      app: 'craft',
      dir: '~/Documents/Projects/craft',
      model: 'Antigravity Neon',
      done: 'Shipped Craft 0.0.616',
      next: 'Waiting for next prompt',
    }, t0)

    // Same repo + shorter family name ("Antigravity") should reuse the exact same card and keep specific model name
    const second = applyReport({
      lane: 'semibg',
      mode: 'done',
      app: 'craft',
      dir: '~/Documents/Projects/craft',
      model: 'Antigravity',
      done: 'Polished tab bar drag',
      next: 'Testing on iOS when you reply',
    }, t0 + 60_000)

    expect(second.run.id).toBe(first.run.id)
    expect(second.run.startedAt).toBe(t0)
    expect(second.run.model).toBe('Antigravity Neon')
    expect(second.run.lane).toBe('done')
    expect(second.run.mode).toBe('done')
    expect(readRuns().filter(r => r.app === 'craft').length).toBe(1)

    // A different provider trying to enter the same occupied directory is blocked until the first leaves
    expect(() => applyReport({
      lane: 'active',
      mode: 'coding',
      app: 'craft',
      dir: '~/Documents/Projects/craft',
      model: 'Claude Opus',
      done: 'Reviewing Swift bridge',
      next: 'Check macOS tray',
    }, t0 + 120_000)).toThrow(DirectoryConflictError)

    expect(readRuns().filter(r => r.app === 'craft').length).toBe(1)

    // Once the first agent leaves, Claude Opus can claim ~/Documents/Projects/craft cleanly
    removeRun({ runId: first.run.id }, t0 + 150_000)
    const claude = applyReport({
      lane: 'active',
      mode: 'done',
      app: 'craft',
      dir: '~/Documents/Projects/craft',
      model: 'Claude Opus',
      done: 'Finished review',
      next: 'Waiting for next prompt',
    }, t0 + 180_000)

    expect(claude.run.id).not.toBe(first.run.id)
    expect(readRuns().filter(r => r.app === 'craft' && r.lane === 'done').length).toBe(1)
  })
})

describe('8-hour cache pruner and persistent standing rules', () => {
  it('persists session cards across 8h prunes until /unreport while trimming expired events and notes', () => {
    const t0 = 1_700_000_000_000
    const nineHours = 9 * 60 * 60 * 1000
    const twoHours = 2 * 60 * 60 * 1000

    // Seed standing rules and add custom rule
    const seeded = listRules()
    expect(seeded.length).toBe(DEFAULT_STANDING_RULES.length)
    const customRule = addRule('Always keep PRs under 5 files', 'commits', t0)

    // Create 1 older session card (>8h) and 1 recent session card (<8h) in separate directories
    applyReport({
      runId: 'older-worker',
      lane: 'bg',
      mode: 'coding',
      app: 'old-app',
      dir: '~/Documents/Projects/old-app',
      model: 'Codex',
      done: 'Old work',
      next: 'Waiting on next turn',
    }, t0)

    applyReport({
      runId: 'fresh-worker',
      lane: 'active',
      mode: 'cli',
      app: 'new-app',
      dir: '~/Documents/Projects/new-app',
      model: 'Antigravity Neon',
      done: 'Recent edit',
      next: 'Running tests',
    }, t0 + nineHours - twoHours)

    addOverseerNote({
      level: 'info',
      author: 'Overseer',
      title: 'Old note',
      body: 'Should expire after 8h.',
    }, t0)

    addOverseerNote({
      level: 'done',
      author: 'Overseer',
      title: 'Fresh note',
      body: 'Should stay visible.',
    }, t0 + nineHours - twoHours)

    const bytesBefore = measureDiskCache().bytes
    const pruned = pruneExpiredCache(t0 + nineHours)
    expect(pruned.changed).toBe(true)
    expect(pruned.prunedRuns).toBe(0)
    expect(pruned.prunedEvents).toBe(1)
    expect(pruned.prunedNotes).toBe(1)

    // Both activated session cards persist until explicit /unreport (birdseye leave)
    const remainingRuns = readRuns()
    expect(remainingRuns.map(r => r.id).sort()).toEqual(['fresh-worker', 'older-worker'])
    expect(existsSync(join(getRunsDir(), 'older-worker.json'))).toBe(true)

    const remainingNotes = readOverseerNotes()
    expect(remainingNotes.map(n => n.title)).toEqual(['Fresh note'])

    const remainingEvents = readEvents()
    expect(remainingEvents.length).toBe(1)
    expect(measureDiskCache().bytes).toBeLessThan(bytesBefore)

    // Persistent standing rules file must remain untouched
    expect(existsSync(getRulesFile())).toBe(true)
    const rulesAfterPrune = listRules()
    expect(rulesAfterPrune.some(r => r.id === customRule.id)).toBe(true)

    // Clearing cache also preserves persistent standing rules
    clearDiskCache()
    expect(readRuns().length).toBe(0)
    expect(readEvents().length).toBe(0)
    expect(readOverseerNotes().length).toBe(0)
    expect(listRules().some(r => r.id === customRule.id)).toBe(true)

    // Removing a rule works and persists
    expect(removeRule(customRule.id)).toBe(true)
    expect(removeRule('nonexistent-id')).toBe(false)
    expect(listRules().some(r => r.id === customRule.id)).toBe(false)
  })

  it('dismisses specific overseer notes, clears by level, and supports --replace summaries', () => {
    const t0 = 1_700_000_000_000
    const urgentNote = addOverseerNote({
      level: 'urgent',
      author: 'Overseer',
      title: 'Postline OAuth',
      body: 'Click connect LinkedIn.',
    }, t0)
    const infoNote = addOverseerNote({
      level: 'info',
      author: 'Overseer',
      title: 'Fleet sweep',
      body: 'All workers running.',
    }, t0 + 1000)

    expect(readOverseerNotes().length).toBe(2)

    // Dismiss resolved urgent note by ID
    const removed = removeOverseerNote(urgentNote.id)
    expect(removed?.id).toBe(urgentNote.id)
    expect(readOverseerNotes().map(n => n.id)).toEqual([infoNote.id])

    // Add another urgent + clear by level
    addOverseerNote({ level: 'urgent', author: 'Overseer', title: 'Temp urgent', body: 'Check build.' }, t0 + 2000)
    expect(clearOverseerNotes('urgent')).toBe(1)
    expect(readOverseerNotes().map(n => n.id)).toEqual([infoNote.id])

    // Replace clears previous stale notes in one step
    const replacement = addOverseerNote({
      level: 'done',
      author: 'Overseer',
      title: 'Fresh sweep',
      body: 'All clear.',
      replace: true,
    }, t0 + 3000)
    expect(readOverseerNotes().map(n => n.id)).toEqual([replacement.id])
  })

  it('auto-clears urgent overseer notes when matching or final urgent runs resolve or leave', () => {
    const t0 = 1_700_000_000_000

    // Two agents in distinct repos enter urgent state
    applyReport({
      runId: 'training-run',
      lane: 'semibg',
      mode: 'question',
      app: 'hq.training',
      dir: '~/Documents/Projects/training',
      model: 'Antigravity Neon',
      done: '2454 tests green',
      next: 'Push to main',
      blocking: 'Approve push?',
    }, t0)

    applyReport({
      runId: 'postline-run',
      lane: 'active',
      mode: 'question',
      app: 'postline',
      dir: '~/Documents/Projects/postline',
      model: 'Claude Opus',
      done: 'OAuth wired',
      next: 'Finish connect',
      blocking: 'Click Connect LinkedIn?',
    }, t0 + 100)

    // Seed tagged urgent note, app-named untagged urgent note, other urgent note, and info summary
    const taggedTraining = addOverseerNote({
      level: 'urgent',
      author: 'Overseer',
      runId: 'training-run',
      app: 'hq.training',
      title: 'Approve hq.training push',
      body: 'Needs approval.',
    }, t0 + 200)
    const untaggedTraining = addOverseerNote({
      level: 'urgent',
      author: 'Overseer',
      title: 'Urgent: Approve hq.training Craft 0.0.616 Push',
      body: 'hq.training needs your OK to push.',
    }, t0 + 250)
    const postlineUrgent = addOverseerNote({
      level: 'urgent',
      author: 'Overseer',
      title: 'Postline OAuth waiting',
      body: 'postline needs LinkedIn click.',
    }, t0 + 300)
    const infoSummary = addOverseerNote({
      level: 'info',
      author: 'Overseer',
      title: 'Fleet status',
      body: 'Other workers healthy.',
    }, t0 + 350)

    expect(taggedTraining.runId).toBe('training-run')
    expect(taggedTraining.app).toBe('hq.training')
    expect(untaggedTraining.level).toBe('urgent')
    expect(readOverseerNotes().length).toBe(4)

    // Unrelated non-urgent worker ping in its own repo must not wipe urgent notes
    applyReport({
      runId: 'stacks-bg',
      lane: 'bg',
      mode: 'coding',
      app: 'stacks',
      dir: '~/Documents/Projects/stacks',
      model: 'Codex',
      done: 'Updated router',
      next: 'Run tests',
    }, t0 + 400)
    expect(readOverseerNotes().length).toBe(4)

    // Resuming hq.training clears both tagged and app-named urgent notes, keeping postline urgent + info
    applyReport({
      runId: 'training-run',
      lane: 'semibg',
      mode: 'coding',
      app: 'hq.training',
      model: 'Antigravity Neon',
      done: 'Approved by user',
      next: 'Pushing to main',
    }, t0 + 500)
    expect(readOverseerNotes().map(n => n.id)).toEqual([infoSummary.id, postlineUrgent.id])

    // Removing the last urgent run via leave clears remaining untagged urgent note while keeping info
    removeRun({ runId: 'postline-run' }, t0 + 600)
    expect(readOverseerNotes().map(n => n.id)).toEqual([infoSummary.id])

    // Tagged urgent note on a done card also auto-clears when that card resumes coding
    addOverseerNote({
      level: 'urgent',
      author: 'Overseer',
      app: 'stacks',
      title: 'Stacks needs attention',
      body: 'Confirm fix.',
    }, t0 + 700)
    expect(readOverseerNotes().length).toBe(2)

    applyReport({
      runId: 'stacks-bg',
      lane: 'bg',
      mode: 'cli',
      app: 'stacks',
      model: 'Codex',
      done: 'Started fix',
      next: 'Running tests',
    }, t0 + 800)
    expect(readOverseerNotes().map(n => n.id)).toEqual([infoSummary.id])
  })

  it('persists combined workday progress all day, supports append, and resets at local midnight', () => {
    const morning = new Date(2026, 11, 29, 9, 0, 0).getTime()
    const evening = new Date(2026, 11, 29, 19, 0, 0).getTime()
    const nextDay = new Date(2026, 11, 30, 8, 0, 0).getTime()

    const initial = saveWorkdayProgress({
      headline: 'Shipped OAuth hardening and session isolation',
      overview: 'Combined work across postline and birdseye.',
      author: 'Antigravity Neon',
      items: [
        { app: 'postline', summary: 'Closed #130 LinkedIn OAuth', status: 'shipped', detail: '6 commits' },
        { app: 'stacks', summary: 'Upgrading core email templates', status: 'in-progress' },
      ],
    }, morning)

    expect(initial.items.length).toBe(2)
    expect(initial.date).toBe('2026-12-29')

    // 10h later on the same calendar day: 8h log pruning must NOT wipe today's workday breakdown
    pruneExpiredCache(evening)
    const afterEveningPrune = readWorkdayProgress(evening)
    expect(afterEveningPrune?.items.length).toBe(2)

    // Append mode adds new milestones onto today's list
    const appended = saveWorkdayProgress({
      append: true,
      author: 'Antigravity Neon',
      items: [
        { app: 'stx', summary: 'Waiting on release publish run', status: 'blocked' },
      ],
    }, evening + 1000)
    expect(appended.items.length).toBe(3)
    expect(appended.headline).toBe('Shipped OAuth hardening and session isolation')
    expect(getBirdseyeState(listRules(), evening + 2000).workday?.items.length).toBe(3)

    // Midnight rollover resets workday breakdown cleanly
    expect(readWorkdayProgress(nextDay)).toBeNull()
    pruneExpiredCache(nextDay)
    expect(clearWorkdayProgress()).toBe(false)
  })
})
