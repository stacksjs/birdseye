import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRuns, resetPruneMeta } from '../src/cache'
import { formatStateSummary, parseCliArgs, runCli, shouldThrottleReport } from '../src/cli'
import { extractRepoNameFromRemote, inspectGitWorkspace } from '../src/git'
import { createBirdseyeServer, type BirdseyeServerHandle } from '../src/server'
import {
  buildLaunchAgentPlist,
  getDaemonStatus,
  installDaemon,
  installSkillsAndBinary,
  uninstallDaemon,
} from '../src/skills-installer'

let tempRoot = ''
let cacheDir = ''
let configDir = ''
let serverHandle: BirdseyeServerHandle | null = null

const origCacheEnv = process.env.BIRDSEYE_CACHE_DIR
const origConfigEnv = process.env.BIRDSEYE_CONFIG_DIR
const origTtlEnv = process.env.BIRDSEYE_TTL_MINUTES

function runGitSync(cwd: string, args: string[], env: Record<string, string> = {}): void {
  const proc = Bun.spawnSync(['git', ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (proc.exitCode !== 0)
    throw new Error(`git ${args.join(' ')} failed: ${proc.stderr.toString()}`)
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'birdseye-cli-test-'))
  cacheDir = join(tempRoot, 'cache')
  configDir = join(tempRoot, 'config')
  process.env.BIRDSEYE_CACHE_DIR = cacheDir
  process.env.BIRDSEYE_CONFIG_DIR = configDir
  delete process.env.BIRDSEYE_TTL_MINUTES
  resetPruneMeta()
})

afterEach(() => {
  if (serverHandle) {
    serverHandle.stop()
    serverHandle = null
  }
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

describe('CLI argument parser and throttle rules', () => {
  it('parses flags, equals syntax, boolean flags, and positionals', () => {
    const parsed = parseCliArgs([
      'report',
      '--lane',
      'active',
      '--mode=cli',
      '--force',
      '--detail',
      'bun test',
    ])
    expect(parsed.positionals).toEqual(['report'])
    expect(parsed.flags.lane).toBe('active')
    expect(parsed.flags.mode).toBe('cli')
    expect(parsed.flags.force).toBe(true)
    expect(parsed.flags.detail).toBe('bun test')
  })

  it('throttles duplicate same-lane same-mode pings within 15s and bypasses on changes', () => {
    const now = 1_700_000_000_000
    const prev = { lastSentAt: now - 5_000, lastLane: 'active' as const, lastMode: 'coding' as const }

    // First report never throttled
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'active',
      mode: 'coding',
      throttleSec: 15,
      force: false,
      now,
      previous: null,
    })).toBe(false)

    // Same lane and mode within 15s -> throttled
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'active',
      mode: 'coding',
      throttleSec: 15,
      force: false,
      now,
      previous: prev,
    })).toBe(true)

    // After 15s -> allowed
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'active',
      mode: 'coding',
      throttleSec: 15,
      force: false,
      now: now + 11_000,
      previous: prev,
    })).toBe(false)

    // Mode switch coding -> cli bypasses throttle immediately
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'active',
      mode: 'cli',
      throttleSec: 15,
      force: false,
      now,
      previous: prev,
    })).toBe(false)

    // Lane change bypasses throttle immediately
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'bg',
      mode: 'coding',
      throttleSec: 15,
      force: false,
      now,
      previous: prev,
    })).toBe(false)

    // Question mode bypasses throttle immediately
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'urgent',
      mode: 'question',
      throttleSec: 15,
      force: false,
      now,
      previous: prev,
    })).toBe(false)

    // Done mode bypasses throttle immediately
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'done',
      mode: 'done',
      throttleSec: 15,
      force: false,
      now,
      previous: prev,
    })).toBe(false)

    // Force bypasses throttle immediately
    expect(shouldThrottleReport({
      runKey: 'app-1',
      lane: 'active',
      mode: 'coding',
      throttleSec: 15,
      force: true,
      now,
      previous: prev,
    })).toBe(false)
  })
})

describe('CLI end-to-end report throttling and fail-open behavior', () => {
  it('fails open with exit code 0 when Birdseye server is offline', async () => {
    const proc = Bun.spawnSync(
      [
        process.execPath,
        'run',
        'src/cli.ts',
        'report',
        '--port',
        '1',
        '--lane',
        'active',
        '--mode',
        'coding',
        '--app',
        'offline-app',
        '--model',
        'Codex',
        '--done',
        'Drafted change',
        '--next',
        'Running tests',
      ],
      {
        env: {
          ...process.env,
          BIRDSEYE_CACHE_DIR: cacheDir,
          BIRDSEYE_CONFIG_DIR: configDir,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )

    expect(proc.exitCode).toBe(0)
    expect(proc.stderr.toString()).toContain('server not running on 127.0.0.1:1 (saved locally)')
    const persisted = readRuns()
    expect(persisted.some(r => r.app === 'offline-app' && r.model === 'Codex')).toBe(true)
  })

  it('throttles duplicate same-mode reports and bypasses immediately on mode switch, question, done, and force', async () => {
    serverHandle = createBirdseyeServer({ port: 0, pruneIntervalMs: 0, keepaliveMs: 0 })
    const portStr = String(serverHandle.port)
    const workDir = join(tempRoot, 'work-postline')
    mkdirSync(workDir, { recursive: true })

    // 1. First report goes through
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      workDir,
      '--run',
      'throttle-run',
      '--lane',
      'active',
      '--mode',
      'coding',
      '--detail',
      'initial pass',
      '--app',
      'postline',
      '--model',
      'Antigravity Neon',
      '--done',
      'Started work',
      '--next',
      'Write handlers',
    ])).toBe(0)

    let stateRes = await fetch(`${serverHandle.url}/api/state`)
    let state = await stateRes.json()
    expect(state.events.length).toBe(1)
    expect(state.runs[0].modeDetail).toBe('initial pass')

    // 2. Immediate duplicate same-mode ping is silently throttled (still 1 event)
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      workDir,
      '--run',
      'throttle-run',
      '--lane',
      'active',
      '--mode',
      'coding',
      '--detail',
      'should be throttled',
      '--app',
      'postline',
      '--model',
      'Antigravity Neon',
      '--done',
      'Minor edit',
      '--next',
      'More edits',
    ])).toBe(0)

    stateRes = await fetch(`${serverHandle.url}/api/state`)
    state = await stateRes.json()
    expect(state.events.length).toBe(1)
    expect(state.runs[0].modeDetail).toBe('initial pass')

    // 3. Switch to CLI mode bypasses throttle immediately
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      workDir,
      '--run',
      'throttle-run',
      '--lane',
      'active',
      '--mode',
      'cli',
      '--detail',
      'bun test',
      '--app',
      'postline',
      '--model',
      'Antigravity Neon',
      '--done',
      'Finished handlers',
      '--next',
      'Run test suite',
    ])).toBe(0)

    stateRes = await fetch(`${serverHandle.url}/api/state`)
    state = await stateRes.json()
    expect(state.events.length).toBe(2)
    expect(state.runs[0].mode).toBe('cli')

    // 4. Question bypasses throttle immediately and escalates to urgent
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      workDir,
      '--run',
      'throttle-run',
      '--mode',
      'question',
      '--blocking',
      'Should we keep backward-compat header?',
      '--app',
      'postline',
      '--model',
      'Antigravity Neon',
    ])).toBe(0)

    stateRes = await fetch(`${serverHandle.url}/api/state`)
    state = await stateRes.json()
    expect(state.events.length).toBe(3)
    expect(state.runs[0].lane).toBe('urgent')

    // 5. Done bypasses throttle immediately
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      workDir,
      '--run',
      'throttle-run',
      '--mode',
      'done',
      '--done',
      'Shipped feature and tests',
      '--next',
      'Waiting for next prompt',
      '--app',
      'postline',
      '--model',
      'Antigravity Neon',
    ])).toBe(0)

    stateRes = await fetch(`${serverHandle.url}/api/state`)
    state = await stateRes.json()
    expect(state.events.length).toBe(4)
    expect(state.runs[0].lane).toBe('done')

    // 6. Force bypasses throttle even for repeated coding pings
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      workDir,
      '--run',
      'throttle-run',
      '--lane',
      'active',
      '--mode',
      'coding',
      '--detail',
      'forced ping 1',
      '--app',
      'postline',
      '--model',
      'Antigravity Neon',
    ])).toBe(0)
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      workDir,
      '--run',
      'throttle-run',
      '--lane',
      'active',
      '--mode',
      'coding',
      '--detail',
      'forced ping 2',
      '--app',
      'postline',
      '--model',
      'Antigravity Neon',
      '--force',
    ])).toBe(0)

    stateRes = await fetch(`${serverHandle.url}/api/state`)
    state = await stateRes.json()
    expect(state.events.length).toBe(6)
    expect(state.runs[0].modeDetail).toBe('forced ping 2')

    const summary = formatStateSummary(state)
    expect(summary).toContain('ACTIVE (Writing Code) (1):')
    expect(summary).toContain('postline')
  })

  it('supports note, rules, and clean subcommands while keeping standing rules intact', async () => {
    serverHandle = createBirdseyeServer({ port: 0, pruneIntervalMs: 0, keepaliveMs: 0 })
    const portStr = String(serverHandle.port)

    expect(await runCli([
      'note',
      '--port',
      portStr,
      '--level',
      'urgent',
      '--author',
      'Antigravity Neon',
      '--title',
      'Temporary alert',
      '--body',
      'Will be cleared once resolved.',
    ])).toBe(0)

    expect(await runCli([
      'note',
      'clear',
      '--level',
      'urgent',
      '--port',
      portStr,
    ])).toBe(0)

    // Tagged urgent note auto-clears when the linked urgent agent resumes
    const urgentDir = join(tempRoot, 'urgent-work')
    mkdirSync(urgentDir, { recursive: true })
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      urgentDir,
      '--run',
      'urgent-auto-clear',
      '--lane',
      'active',
      '--mode',
      'question',
      '--app',
      'tipami',
      '--model',
      'Antigravity Neon',
      '--done',
      'Ready to push',
      '--next',
      'Push commit',
      '--blocking',
      'Approve push?',
    ])).toBe(0)

    expect(await runCli([
      'note',
      '--port',
      portStr,
      '--level',
      'urgent',
      '--run',
      'urgent-auto-clear',
      '--app',
      'tipami',
      '--author',
      'Antigravity Neon',
      '--title',
      'Approve tipami push',
      '--body',
      'tipami is waiting for push approval.',
    ])).toBe(0)

    const withUrgentNote = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(withUrgentNote.overseerNotes.length).toBe(1)
    expect(withUrgentNote.overseerNotes[0].runId).toBe('urgent-auto-clear')
    expect(withUrgentNote.overseerNotes[0].app).toBe('tipami')

    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      urgentDir,
      '--run',
      'urgent-auto-clear',
      '--lane',
      'active',
      '--mode',
      'coding',
      '--app',
      'tipami',
      '--model',
      'Antigravity Neon',
      '--done',
      'Approved by user',
      '--next',
      'Pushing commit',
    ])).toBe(0)

    const afterUrgentResume = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(afterUrgentResume.overseerNotes.length).toBe(0)
    expect(await runCli([
      'leave',
      '--port',
      portStr,
      '--run',
      'urgent-auto-clear',
      '--dir',
      urgentDir,
      '--app',
      'tipami',
      '--model',
      'Antigravity Neon',
    ])).toBe(0)

    expect(await runCli([
      'note',
      '--port',
      portStr,
      '--level',
      'info',
      '--author',
      'Antigravity Neon',
      '--title',
      'Fleet healthy',
      '--body',
      'All parallel workers are progressing cleanly.',
    ])).toBe(0)

    const afterNote = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(afterNote.overseerNotes.length).toBe(1)
    expect(afterNote.overseerNotes[0].title).toBe('Fleet healthy')

    // Report a done card and attach an AI suggestion via birdseye suggest
    const doneDir = join(tempRoot, 'done-work')
    mkdirSync(doneDir, { recursive: true })
    expect(await runCli([
      'report',
      '--port',
      portStr,
      '--dir',
      doneDir,
      '--run',
      'done-suggest-card',
      '--lane',
      'bg',
      '--mode',
      'done',
      '--app',
      'stacks',
      '--model',
      'Antigravity Neon',
      '--done',
      'Completed wave 1',
      '--next',
      'Waiting for next prompt',
    ])).toBe(0)

    const promptPath = join(tempRoot, 'next-prompt.txt')
    writeFileSync(promptPath, '/report bg\nNarrow core/queue types and run bun test.\n')
    expect(await runCli([
      'suggest',
      '--port',
      portStr,
      '--run',
      'done-suggest-card',
      '--author',
      'Overseer Neon',
      '--summary',
      'Narrow core/queue types',
      '--prompt-file',
      promptPath,
    ])).toBe(0)

    const withSuggestion = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(withSuggestion.totals.suggestionsReady).toBe(1)
    expect(withSuggestion.runs[0].suggestion.summary).toBe('Narrow core/queue types')
    expect(formatStateSummary(withSuggestion)).toContain('AI suggestion: Narrow core/queue types')

    // Removing the run via birdseye leave drops the card while preserving commits
    expect(await runCli([
      'leave',
      '--port',
      portStr,
      '--run',
      'done-suggest-card',
      '--dir',
      doneDir,
      '--app',
      'stacks',
      '--model',
      'Antigravity Neon',
    ])).toBe(0)
    const afterLeave = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(afterLeave.runs.length).toBe(0)

    expect(await runCli([
      'rules',
      'add',
      'Always verify SSE stream before pushing',
      '--category',
      'workflow',
      '--port',
      portStr,
    ])).toBe(0)

    let state = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(state.overseerNotes.length).toBe(1)
    expect(state.rules.some((r: { text: string }) => r.text.includes('verify SSE stream'))).toBe(true)

    expect(await runCli(['clean', '--port', portStr])).toBe(0)

    state = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(state.overseerNotes.length).toBe(0)
    expect(state.runs.length).toBe(0)
    expect(state.rules.some((r: { text: string }) => r.text.includes('verify SSE stream'))).toBe(true)
  })
})

describe('Git workspace inspector', () => {
  it('extracts repo names from ssh and https git remotes', () => {
    expect(extractRepoNameFromRemote('git@github.com:stacksjs/birdseye.git')).toBe('birdseye')
    expect(extractRepoNameFromRemote('https://github.com/stacksjs/postline.git')).toBe('postline')
    expect(extractRepoNameFromRemote('https://github.com/stacksjs/stx/')).toBe('stx')
  })

  it('counts today commits and verifies glennmichael123 identity and absence of Co-Authored-By', () => {
    const repoDir = join(tempRoot, 'sample-repo')
    mkdirSync(repoDir, { recursive: true })
    runGitSync(repoDir, ['init', '-b', 'main'])
    runGitSync(repoDir, ['remote', 'add', 'origin', 'https://github.com/stacksjs/sample-app.git'])

    writeFileSync(join(repoDir, 'a.txt'), 'hello\n')
    runGitSync(repoDir, ['add', 'a.txt'])
    runGitSync(repoDir, ['commit', '-m', 'chore: initial file'], {
      GIT_AUTHOR_NAME: 'glennmichael123',
      GIT_AUTHOR_EMAIL: 'gtorregosa@gmail.com',
      GIT_COMMITTER_NAME: 'glennmichael123',
      GIT_COMMITTER_EMAIL: 'gtorregosa@gmail.com',
    })

    // Reporting from a nested subdirectory resolves to the canonical git repo root
    const nestedDir = join(repoDir, 'packages', 'core')
    mkdirSync(nestedDir, { recursive: true })
    const nestedInfo = inspectGitWorkspace(nestedDir)
    const rootInfo = inspectGitWorkspace(repoDir)
    expect(nestedInfo.isRepo).toBe(true)
    expect(nestedInfo.dir).toBe(rootInfo.dir)
    expect(nestedInfo.app).toBe('sample-app')

    const okInfo = inspectGitWorkspace(repoDir)
    expect(okInfo.isRepo).toBe(true)
    expect(okInfo.app).toBe('sample-app')
    expect(okInfo.branch).toBe('main')
    expect(okInfo.commitsToday).toBe(1)
    expect(okInfo.authorOk).toBe(true)

    // Add a commit with a Co-Authored-By trailer -> authorOk must become false
    writeFileSync(join(repoDir, 'b.txt'), 'world\n')
    runGitSync(repoDir, ['add', 'b.txt'])
    runGitSync(repoDir, ['commit', '-m', 'feat: add b\n\nCo-Authored-By: Bot <bot@example.com>'], {
      GIT_AUTHOR_NAME: 'glennmichael123',
      GIT_AUTHOR_EMAIL: 'gtorregosa@gmail.com',
      GIT_COMMITTER_NAME: 'glennmichael123',
      GIT_COMMITTER_EMAIL: 'gtorregosa@gmail.com',
    })

    const badInfo = inspectGitWorkspace(repoDir)
    expect(badInfo.commitsToday).toBe(2)
    expect(badInfo.authorOk).toBe(false)
    expect(badInfo.authorIssues.length).toBeGreaterThan(0)
  }, 15_000)
})

describe('Skills installer and LaunchAgent helper', () => {
  it('symlinks CLI binary and report/oversee skills into all 3 agent directories', () => {
    const fakeHome = join(tempRoot, 'fake-home')
    const fakeProject = join(tempRoot, 'fake-project')
    mkdirSync(join(fakeProject, 'src'), { recursive: true })
    mkdirSync(join(fakeProject, 'skills', 'report'), { recursive: true })
    mkdirSync(join(fakeProject, 'skills', 'oversee'), { recursive: true })
    mkdirSync(join(fakeProject, 'skills', 'unreport'), { recursive: true })
    writeFileSync(join(fakeProject, 'src', 'cli.ts'), '#!/usr/bin/env bun\n')
    writeFileSync(join(fakeProject, 'skills', 'report', 'SKILL.md'), '---\nname: report\n---\n')
    writeFileSync(join(fakeProject, 'skills', 'oversee', 'SKILL.md'), '---\nname: oversee\n---\n')
    writeFileSync(join(fakeProject, 'skills', 'unreport', 'SKILL.md'), '---\nname: unreport\n---\n')

    const result = installSkillsAndBinary({ homeDir: fakeHome, projectRoot: fakeProject })
    expect(result.binary.action).toBe('created')
    expect(lstatSync(result.binary.linkPath).isSymbolicLink()).toBe(true)
    expect(readlinkSync(result.binary.linkPath)).toBe(join(fakeProject, 'src', 'cli.ts'))
    expect(result.skills.length).toBe(9)

    for (const entry of result.skills) {
      expect(lstatSync(entry.linkPath).isSymbolicLink()).toBe(true)
      expect(existsSync(join(entry.linkPath, 'SKILL.md'))).toBe(true)
    }

    // Re-running is idempotent
    const second = installSkillsAndBinary({ homeDir: fakeHome, projectRoot: fakeProject })
    expect(second.binary.action).toBe('unchanged')
    expect(second.skills.every(item => item.action === 'unchanged')).toBe(true)

    // Real repository /oversee and /report skills document the 4 live activity categories
    const overseeSkill = readFileSync(join(process.cwd(), 'skills', 'oversee', 'SKILL.md'), 'utf8')
    expect(overseeSkill).toContain('/oversee suggest')
    expect(overseeSkill).toContain('birdseye suggest')
    expect(overseeSkill).toContain('CLI Mode')

    const reportSkill = readFileSync(join(process.cwd(), 'skills', 'report', 'SKILL.md'), 'utf8')
    expect(reportSkill).toContain('CLI Mode')
    expect(reportSkill).toContain('birdseye leave')
    expect(reportSkill).toContain('MANDATORY FIRST ACTION')
    expect(reportSkill).toContain('SESSION-LONG ACTIVATION')
  })

  it('builds, installs, checks, and removes LaunchAgent plist cleanly', () => {
    const fakeHome = join(tempRoot, 'daemon-home')
    const plistXml = buildLaunchAgentPlist({ homeDir: fakeHome, port: 4211 })
    expect(plistXml).toContain('com.stacksjs.birdseye')
    expect(plistXml).toContain('<string>4211</string>')
    expect(plistXml).toContain('<key>KeepAlive</key>')

    const installed = installDaemon({ homeDir: fakeHome, port: 4211, skipLaunchctl: true })
    expect(existsSync(installed.plistPath)).toBe(true)
    expect(readFileSync(installed.plistPath, 'utf8')).toContain('4211')

    const status = getDaemonStatus({ homeDir: fakeHome, port: 4211, skipLaunchctl: true })
    expect(status.installed).toBe(true)

    const removed = uninstallDaemon({ homeDir: fakeHome, skipLaunchctl: true })
    expect(removed.removed).toBe(true)
    expect(existsSync(installed.plistPath)).toBe(false)
  })
})
