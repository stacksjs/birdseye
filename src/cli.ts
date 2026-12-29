#!/usr/bin/env bun
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  applyReport,
  clearDiskCache,
  clearOverseerNotes,
  clearWorkdayProgress,
  DirectoryConflictError,
  isDisplayLane,
  isWorkMode,
  normalizeWorkdayStatus,
  readWorkdayProgress,
  removeOverseerNote,
  removeRun,
  saveWorkdayProgress,
} from './cache'
import { inspectGitWorkspace } from './git'
import {
  atomicWriteFile,
  computeAgentRunKey,
  computeRunKey,
  detectAgentSessionId,
  getCacheDir,
  getPort,
  getRulesFile,
  getThrottleFile,
  getTtlMinutes,
  sanitizeSlug,
  shortenHomePath,
} from './paths'
import { addRule, listRules, normalizeRuleCategory, removeRule } from './rules'
import {
  getDaemonStatus,
  installDaemon,
  installSkillsAndBinary,
  uninstallDaemon,
} from './skills-installer'
import type {
  AgentRun,
  BirdseyeState,
  DisplayLane,
  LeavePayload,
  OverseerLevel,
  ReportPayload,
  TaskOrigin,
  ThrottleEntry,
  ThrottleMap,
  WorkdayItemStatus,
  WorkdayProgress,
  WorkdayProgressPayload,
  WorkMode,
} from './types'

const DEFAULT_THROTTLE_SECONDS = 15
const REPORT_TIMEOUT_MS = 3000
const API_TIMEOUT_MS = 2500

export interface ParsedArgs {
  positionals: string[]
  flags: Record<string, string | boolean>
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags: Record<string, string | boolean> = {}

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (!token)
      continue
    if (token === '--') {
      positionals.push(...argv.slice(i + 1))
      break
    }
    if (token.startsWith('--')) {
      const body = token.slice(2)
      const eqIdx = body.indexOf('=')
      if (eqIdx !== -1) {
        flags[body.slice(0, eqIdx)] = body.slice(eqIdx + 1)
      }
      else {
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags[body] = next
          i += 1
        }
        else {
          flags[body] = true
        }
      }
    }
    else {
      positionals.push(token)
    }
  }

  return { positionals, flags }
}

function stringFlag(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags[name]
    if (typeof val === 'string')
      return val
  }
  return undefined
}

function boolFlag(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  for (const name of names) {
    const val = flags[name]
    if (val === true || val === 'true' || val === '1')
      return true
  }
  return false
}

function portFlag(flags: Record<string, string | boolean>): number {
  const raw = stringFlag(flags, 'port')
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535)
      return parsed
  }
  return getPort()
}

export function readThrottleMap(): ThrottleMap {
  const filePath = getThrottleFile()
  if (!existsSync(filePath))
    return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return {}
    return parsed as ThrottleMap
  }
  catch {
    return {}
  }
}

export function writeThrottleEntry(runKey: string, entry: ThrottleEntry): void {
  const map = readThrottleMap()
  map[runKey] = entry
  atomicWriteFile(getThrottleFile(), JSON.stringify(map, null, 2))
}

export interface ThrottleCheckInput {
  runKey: string
  lane: DisplayLane
  mode: WorkMode
  throttleSec: number
  force: boolean
  now?: number
  previous?: ThrottleEntry | null
}

export function shouldThrottleReport(input: ThrottleCheckInput): boolean {
  if (input.force || input.throttleSec <= 0)
    return false
  if (input.mode === 'question' || input.mode === 'done')
    return false
  if (!input.previous)
    return false
  if (input.previous.lastLane !== input.lane || input.previous.lastMode !== input.mode)
    return false

  const now = input.now ?? Date.now()
  const elapsedMs = now - input.previous.lastSentAt
  return elapsedMs >= 0 && elapsedMs < input.throttleSec * 1000
}

function baseUrl(port: number): string {
  return `http://127.0.0.1:${port}`
}

async function fetchJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ ok: boolean, status: number, data: unknown }> {
  const response = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  })
  let data: unknown = null
  try {
    data = await response.json()
  }
  catch {
    data = null
  }
  return { ok: response.ok, status: response.status, data }
}

function formatRunLine(run: AgentRun): string {
  const authorFlag = run.authorOk ? 'author:ok' : 'AUTHOR:WRONG'
  const branchTag = run.branch ? ` (${run.branch})` : ''
  const blockPart = run.blocking ? ` | blocking: ${run.blocking}` : ''
  const suggestPart = run.suggestion ? `\n    AI suggestion: ${run.suggestion.summary} (by ${run.suggestion.author})` : ''
  return `  - [${run.app}${branchTag}] (${run.id}) ${run.model} | ${run.mode}: ${run.modeDetail} | ${run.commitsToday} commits | ${authorFlag}\n    dir: ${run.dir} | done: ${run.done} | next: ${run.next}${blockPart}${suggestPart}`
}

export function formatStateSummary(state: BirdseyeState): string {
  const lines: string[] = []
  lines.push(
    `Birdseye Fleet | Active: ${state.totals.active} | Urgent: ${state.totals.urgent} | Done: ${state.totals.done} | Commits today: ${state.totals.commitsToday} | Cache: ${state.cache.formatted}`,
  )

  const sections: Array<{ label: string, filter: (run: AgentRun) => boolean }> = [
    { label: 'URGENT (Needs Immediate Attention)', filter: r => r.lane === 'urgent' || r.mode === 'question' },
    { label: 'ACTIVE (Writing Code)', filter: r => r.lane !== 'urgent' && r.lane !== 'done' && r.mode !== 'question' && r.mode !== 'done' && r.mode !== 'cli' },
    { label: 'CLI MODE (Running Background Tasks)', filter: r => r.lane !== 'urgent' && r.lane !== 'done' && r.mode === 'cli' },
    { label: 'DONE (All Tasks Complete)', filter: r => r.lane === 'done' || r.mode === 'done' },
  ]

  let renderedAny = false
  for (const section of sections) {
    const items = state.runs.filter(section.filter)
    if (items.length === 0)
      continue
    renderedAny = true
    lines.push('')
    lines.push(`${section.label} (${items.length}):`)
    for (const run of items)
      lines.push(formatRunLine(run))
  }

  if (!renderedAny) {
    lines.push('')
    lines.push('No agents currently reporting.')
  }

  if (state.overseerNotes.length > 0) {
    lines.push('')
    lines.push(`OVERSEER NOTES (${state.overseerNotes.length}):`)
    for (const note of state.overseerNotes.slice(0, 10))
      lines.push(`  - [${note.level.toUpperCase()}] (${note.id}) ${note.title} (${note.author}): ${note.body}`)
  }

  if (state.workday && state.workday.items.length > 0) {
    lines.push('')
    lines.push(`WORKDAY PROGRESS (${state.workday.date} - ${state.workday.items.length} items by ${state.workday.author}): ${state.workday.headline}`)
    for (let i = 0; i < state.workday.items.length; i += 1) {
      const item = state.workday.items[i]!
      const detailPart = item.detail ? ` (${item.detail})` : ''
      lines.push(`  ${i + 1}. [${item.status}] ${item.app}: ${item.summary}${detailPart}`)
    }
  }

  if (state.rules.length > 0) {
    lines.push('')
    lines.push(`STANDING RULES (${state.rules.length}):`)
    for (const rule of state.rules)
      lines.push(`  - [${rule.category}] (${rule.id}) ${rule.text}`)
  }

  return lines.join('\n')
}

function writeOut(line: string): void {
  process.stdout.write(`${line}\n`)
}

function printHelp(): void {
  const help = `Birdseye - Lightweight realtime wallboard & CLI for parallel AI coding agents

Usage:
  birdseye serve [--port 4199]
  birdseye report [--lane bg|semibg|active|urgent|done] [--mode coding|cli|question|done]
                  [--detail "<status>"] [--done "<done>"] [--next "<next>"]
                  [--blocking "<question>"] [--model "<model>"] [--origin chris|self]
                  [--origin-label "<label>"] [--app "<name>"] [--dir "<path>"]
                  [--run "<id>"] [--throttle 15] [--force]
  birdseye leave [--run "<id>"] [--app "<name>"] [--dir "<path>"] [--model "<model>"] [--port 4199]
  birdseye state [--json] [--port 4199]
  birdseye note --title "<title>" --body "<body>" [--level info|warn|urgent|done] [--author "<name>"] [--run "<id>"] [--app "<name>"] [--replace]
  birdseye note remove <note-id> | clear [--level info|warn|urgent|done]
  birdseye workday --headline "<title>" [--overview "<text>"] [--author "<name>"] [--append] (--items "<lines|json|->" | --file "<path>")
  birdseye workday show [--json] | clear
  birdseye suggest [--run "<id>" | --app "<name>"] --summary "<short summary>" --prompt "<prompt or ->" [--prompt-file "<path>"] [--author "<name>"]
  birdseye rules list | add "<text>" [--category git|commits|stack|workflow|general] | remove <id>
  birdseye clean [--port 4199]
  birdseye install-skills
  birdseye daemon install | uninstall | status [--port 4199]`
  writeOut(help)
}

async function handleServe(flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  const { createBirdseyeServer } = await import('./server')
  const handle = createBirdseyeServer({ port })

  writeOut(`Birdseye wallboard listening on ${handle.url}`)
  writeOut(`  Cache dir : ${getCacheDir()} (TTL ${getTtlMinutes()}m)`)
  writeOut(`  Rules file: ${getRulesFile()}`)

  await new Promise<void>((resolvePromise) => {
    const shutdown = (): void => {
      handle.stop()
      resolvePromise()
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
  })
  return 0
}

async function handleReport(flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  const rawDir = stringFlag(flags, 'dir')
  const inspectDir = rawDir ? resolve(rawDir.replace(/^~(?=\/|$)/, process.env.HOME || '')) : process.cwd()
  const gitInfo = inspectGitWorkspace(inspectDir)

  const app = stringFlag(flags, 'app') || gitInfo.app
  const dir = gitInfo.isRepo ? gitInfo.dir : (rawDir ? shortenHomePath(inspectDir) : gitInfo.dir)
  const model = stringFlag(flags, 'model') || 'AI Agent'

  const rawLane = stringFlag(flags, 'lane')
  const laneArg = rawLane && isDisplayLane(rawLane) ? rawLane : undefined

  const rawMode = stringFlag(flags, 'mode')
  const mode: WorkMode = rawMode && isWorkMode(rawMode)
    ? rawMode
    : (laneArg === 'urgent' ? 'question' : laneArg === 'done' ? 'done' : 'coding')

  const rawOrigin = stringFlag(flags, 'origin')
  const origin: TaskOrigin | undefined = rawOrigin === 'self'
    ? 'self'
    : (rawOrigin === 'chris' ? 'chris' : undefined)

  const explicitRun = stringFlag(flags, 'run', 'id')?.trim()
  const detectedSession = explicitRun ? null : detectAgentSessionId()
  const resolvedRunId = explicitRun
    ? sanitizeSlug(explicitRun)
    : (detectedSession ? computeAgentRunKey(detectedSession) : undefined)
  const runKey = resolvedRunId ?? computeRunKey(app, dir, model)

  const rawThrottle = stringFlag(flags, 'throttle')
  let throttleSec = DEFAULT_THROTTLE_SECONDS
  if (rawThrottle !== undefined) {
    const parsed = Number.parseFloat(rawThrottle)
    if (Number.isFinite(parsed) && parsed >= 0)
      throttleSec = parsed
  }
  const force = boolFlag(flags, 'force')

  const throttleMap = readThrottleMap()
  const previous = throttleMap[runKey] ?? null
  const effectiveLane: DisplayLane = mode === 'question'
    ? 'urgent'
    : mode === 'done'
      ? 'done'
      : (laneArg ?? previous?.lastLane ?? 'bg')

  if (shouldThrottleReport({
    runKey,
    lane: effectiveLane,
    mode,
    throttleSec,
    force,
    previous,
  })) {
    return 0
  }

  const payload: ReportPayload = {
    ...(resolvedRunId ? { runId: resolvedRunId } : {}),
    ...(laneArg ? { lane: laneArg } : {}),
    mode,
    modeDetail: stringFlag(flags, 'detail', 'mode-detail'),
    app,
    dir,
    ...(gitInfo.branch ? { branch: gitInfo.branch } : {}),
    model,
    ...(origin ? { origin } : {}),
    originLabel: stringFlag(flags, 'origin-label'),
    done: stringFlag(flags, 'done'),
    next: stringFlag(flags, 'next'),
    blocking: stringFlag(flags, 'blocking'),
    commitsToday: gitInfo.commitsToday,
    authorOk: gitInfo.authorOk,
  }

  try {
    const res = await fetchJson(
      `${baseUrl(port)}/api/report`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      REPORT_TIMEOUT_MS,
    )
    if (res.status === 409) {
      const errMsg = res.data && typeof res.data === 'object' && 'error' in res.data
        ? String((res.data as { error: unknown }).error)
        : `Directory ${dir} is already claimed by another agent. Multiple agents in one directory are not allowed.`
      process.stderr.write(`birdseye: BLOCKED - ${errMsg}\n`)
      return 2
    }
    if (res.ok) {
      const responseData = res.data as { run?: AgentRun } | null
      const storedKey = responseData?.run?.id ?? runKey
      const entry = {
        lastSentAt: Date.now(),
        lastLane: responseData?.run?.lane ?? effectiveLane,
        lastMode: responseData?.run?.mode ?? mode,
      }
      writeThrottleEntry(runKey, entry)
      if (storedKey !== runKey)
        writeThrottleEntry(storedKey, entry)
      return 0
    }
  }
  catch {
    // Fall through to local disk persistence so reports are never lost during restarts or brief timeouts
  }

  try {
    const saved = applyReport(payload)
    const entry = {
      lastSentAt: Date.now(),
      lastLane: saved.run.lane,
      lastMode: saved.run.mode,
    }
    writeThrottleEntry(runKey, entry)
    if (saved.run.id !== runKey)
      writeThrottleEntry(saved.run.id, entry)
    process.stderr.write(`birdseye: server not running on 127.0.0.1:${port} (saved locally)\n`)
  }
  catch (err) {
    if (err instanceof DirectoryConflictError) {
      process.stderr.write(`birdseye: BLOCKED - ${err.message}\n`)
      return 2
    }
    process.stderr.write(`birdseye: server not running on 127.0.0.1:${port} (skipped)\n`)
  }
  return 0
}

async function handleLeave(flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  const rawDir = stringFlag(flags, 'dir')
  const inspectDir = rawDir ? resolve(rawDir.replace(/^~(?=\/|$)/, process.env.HOME || '')) : process.cwd()
  const gitInfo = inspectGitWorkspace(inspectDir)

  const explicitRun = stringFlag(flags, 'run', 'id')?.trim()
  const detectedSession = explicitRun ? null : detectAgentSessionId()
  const resolvedRunId = explicitRun
    ? sanitizeSlug(explicitRun)
    : (detectedSession ? computeAgentRunKey(detectedSession) : undefined)
  const app = stringFlag(flags, 'app')?.trim() || gitInfo.app
  const dir = gitInfo.isRepo ? gitInfo.dir : (rawDir ? shortenHomePath(inspectDir) : gitInfo.dir)
  const model = stringFlag(flags, 'model')?.trim()

  const payload: LeavePayload = {
    ...(resolvedRunId ? { runId: resolvedRunId } : {}),
    app,
    dir,
    ...(model ? { model } : {}),
    commitsToday: gitInfo.commitsToday,
  }

  try {
    const res = await fetchJson(
      `${baseUrl(port)}/api/leave`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      REPORT_TIMEOUT_MS,
    )
    if (res.ok && res.data && typeof res.data === 'object') {
      const data = res.data as { removed?: AgentRun | null, totals?: { commitsToday: number } }
      if (data.removed)
        writeOut(`Removed ${data.removed.app} (${data.removed.id}) from Birdseye (commits today preserved: ${data.totals?.commitsToday ?? gitInfo.commitsToday}).`)
      else
        writeOut(`No active Birdseye card found for ${app} (commits today preserved: ${data.totals?.commitsToday ?? gitInfo.commitsToday}).`)
      return 0
    }
  }
  catch {
    // Fall back to local removal so the card is still removed and commits are preserved even if server is offline
  }

  const local = removeRun(payload)
  if (local.removed)
    writeOut(`Removed ${local.removed.app} (${local.removed.id}) from Birdseye locally (commits preserved).`)
  else
    writeOut(`No active Birdseye card found for ${app} (commits preserved).`)
  return 0
}

async function handleState(flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  const asJson = boolFlag(flags, 'json')

  try {
    const res = await fetchJson(`${baseUrl(port)}/api/state`, { method: 'GET' }, API_TIMEOUT_MS)
    if (!res.ok || !res.data) {
      process.stderr.write(`birdseye: failed to fetch state (HTTP ${res.status})\n`)
      return 1
    }
    const state = res.data as BirdseyeState
    if (asJson)
      writeOut(JSON.stringify(state))
    else
      writeOut(formatStateSummary(state))
    return 0
  }
  catch {
    process.stderr.write(`birdseye: server not running on 127.0.0.1:${port}\n`)
    return 1
  }
}

async function handleNote(positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  const subcommand = positionals[0]?.trim()

  if (subcommand === 'remove' || subcommand === 'rm' || subcommand === 'delete' || subcommand === 'done' || subcommand === 'resolve') {
    const noteId = positionals[1]?.trim() || stringFlag(flags, 'id')?.trim()
    if (!noteId) {
      process.stderr.write('birdseye note remove requires a note ID\n')
      return 1
    }
    try {
      const res = await fetchJson(
        `${baseUrl(port)}/api/overseer/${encodeURIComponent(noteId)}`,
        { method: 'DELETE' },
        API_TIMEOUT_MS,
      )
      if (res.ok) {
        writeOut(`Removed overseer note ${noteId}`)
        return 0
      }
      if (res.status === 404) {
        process.stderr.write(`Overseer note not found: ${noteId}\n`)
        return 1
      }
    }
    catch {
      // Fall back to local cache removal when server is offline
    }
    const removed = removeOverseerNote(noteId)
    if (!removed) {
      process.stderr.write(`Overseer note not found: ${noteId}\n`)
      return 1
    }
    writeOut(`Removed overseer note ${noteId}`)
    return 0
  }

  if (subcommand === 'clear') {
    const rawLevel = stringFlag(flags, 'level')
    const level: OverseerLevel | undefined = rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'urgent' || rawLevel === 'done'
      ? rawLevel
      : undefined
    const query = level ? `?level=${encodeURIComponent(level)}` : ''
    try {
      const res = await fetchJson(`${baseUrl(port)}/api/overseer${query}`, { method: 'DELETE' }, API_TIMEOUT_MS)
      if (res.ok && res.data && typeof res.data === 'object') {
        const count = Number((res.data as { removedCount?: number }).removedCount ?? 0)
        writeOut(`Cleared ${count} overseer note${count === 1 ? '' : 's'}${level ? ` (${level})` : ''}.`)
        return 0
      }
    }
    catch {
      // Fall back to local clear when server is offline
    }
    const count = clearOverseerNotes(level)
    writeOut(`Cleared ${count} overseer note${count === 1 ? '' : 's'}${level ? ` (${level})` : ''}.`)
    return 0
  }

  const title = stringFlag(flags, 'title')?.trim()
  const body = stringFlag(flags, 'body')?.trim()
  const rawLevel = stringFlag(flags, 'level')
  const level: OverseerLevel = rawLevel === 'warn' || rawLevel === 'urgent' || rawLevel === 'done'
    ? rawLevel
    : 'info'
  const author = stringFlag(flags, 'author')?.trim() || 'Overseer'
  const runId = stringFlag(flags, 'run', 'id')?.trim()
  const app = stringFlag(flags, 'app')?.trim()
  const replace = boolFlag(flags, 'replace')

  if (!title || !body) {
    process.stderr.write('birdseye note requires --title "..." and --body "..." (or subcommand: remove <id> | clear)\n')
    return 1
  }

  try {
    const res = await fetchJson(
      `${baseUrl(port)}/api/overseer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          level,
          title,
          body,
          author,
          replace,
          ...(runId ? { runId } : {}),
          ...(app ? { app } : {}),
        }),
      },
      API_TIMEOUT_MS,
    )
    if (!res.ok) {
      process.stderr.write(`birdseye: failed to post overseer note (HTTP ${res.status})\n`)
      return 1
    }
    writeOut(`Posted overseer note [${level}]: ${title}`)
    return 0
  }
  catch {
    process.stderr.write(`birdseye: server not running on 127.0.0.1:${port}\n`)
    return 1
  }
}

export function parseWorkdayItemsInput(raw: string): WorkdayProgressPayload['items'] {
  const trimmed = raw.trim()
  if (!trimmed)
    return []

  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown
    if (!Array.isArray(parsed))
      throw new Error('JSON workday items must be an array')
    const out: WorkdayProgressPayload['items'] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object')
        continue
      const obj = entry as Record<string, unknown>
      const summary = typeof obj.summary === 'string' ? obj.summary.trim() : ''
      if (!summary)
        continue
      const app = typeof obj.app === 'string' && obj.app.trim() ? obj.app.trim() : 'Fleet'
      const status: WorkdayItemStatus = typeof obj.status === 'string'
        ? normalizeWorkdayStatus(obj.status)
        : 'shipped'
      const detail = typeof obj.detail === 'string' && obj.detail.trim() ? obj.detail.trim() : undefined
      const agents = Array.isArray(obj.agents)
        ? obj.agents.filter((a): a is string => typeof a === 'string' && Boolean(a.trim())).map(a => a.trim())
        : undefined
      out.push({
        app,
        summary,
        status,
        ...(detail ? { detail } : {}),
        ...(agents && agents.length > 0 ? { agents } : {}),
      })
    }
    return out
  }

  const items: WorkdayProgressPayload['items'] = []
  for (const rawLine of trimmed.split('\n')) {
    let line = rawLine.trim()
    if (!line || line.startsWith('#'))
      continue
    line = line.replace(/^(?:[-*+]|\d+[.)])\s+/, '').trim()
    if (!line)
      continue

    // Support pipe-delimited format: "app | summary | status | detail"
    if (line.includes(' | ')) {
      const parts = line.split(' | ').map(part => part.trim())
      const app = parts[0] || 'Fleet'
      const summary = parts[1] || ''
      if (!summary)
        continue
      const status = parts[2] ? normalizeWorkdayStatus(parts[2]) : 'shipped'
      const detail = parts[3] || undefined
      items.push({ app, summary, status, ...(detail ? { detail } : {}) })
      continue
    }

    // Support markdown bullet format: "[shipped|in-progress|blocked] app: summary"
    let status: WorkdayItemStatus = 'shipped'
    const tagMatch = line.match(/^\[(shipped|done|completed|in-progress|in_progress|wip|active|cli|blocked|urgent)\]\s*/i)
    if (tagMatch) {
      status = normalizeWorkdayStatus(tagMatch[1])
      line = line.slice(tagMatch[0].length).trim()
    }

    let app = 'Fleet'
    let summary = line
    const colonIdx = line.indexOf(': ')
    if (colonIdx > 0 && colonIdx <= 40) {
      const candidateApp = line.slice(0, colonIdx).trim()
      if (candidateApp && !/\s{2,}/.test(candidateApp)) {
        app = candidateApp
        summary = line.slice(colonIdx + 2).trim()
      }
    }

    if (summary)
      items.push({ app, summary, status })
  }
  return items
}

async function handleWorkday(positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  const subcommand = positionals[0]?.trim()

  if (subcommand === 'show' || subcommand === 'get') {
    const asJson = boolFlag(flags, 'json')
    let workday: WorkdayProgress | null = null
    try {
      const res = await fetchJson(`${baseUrl(port)}/api/workday`, { method: 'GET' }, API_TIMEOUT_MS)
      if (res.ok && res.data && typeof res.data === 'object' && 'workday' in res.data)
        workday = (res.data as { workday: WorkdayProgress | null }).workday
    }
    catch {
      workday = readWorkdayProgress()
    }

    if (asJson) {
      writeOut(JSON.stringify(workday))
      return 0
    }
    if (!workday) {
      writeOut('No workday breakdown published yet today.')
      return 0
    }
    writeOut(`Workday Progress (${workday.date}) - ${workday.headline}`)
    if (workday.overview)
      writeOut(workday.overview)
    for (let i = 0; i < workday.items.length; i += 1) {
      const item = workday.items[i]!
      const detailPart = item.detail ? ` (${item.detail})` : ''
      writeOut(`  ${i + 1}. [${item.status}] ${item.app}: ${item.summary}${detailPart}`)
    }
    return 0
  }

  if (subcommand === 'clear' || subcommand === 'reset') {
    try {
      const res = await fetchJson(`${baseUrl(port)}/api/workday`, { method: 'DELETE' }, API_TIMEOUT_MS)
      if (res.ok) {
        writeOut('Cleared today workday progress breakdown.')
        return 0
      }
    }
    catch {
      // Fall back to local clear when server is offline
    }
    clearWorkdayProgress()
    writeOut('Cleared today workday progress breakdown locally.')
    return 0
  }

  const headline = stringFlag(flags, 'headline', 'title')?.trim()
  const overview = stringFlag(flags, 'overview', 'body')?.trim()
  const author = stringFlag(flags, 'author')?.trim() || 'Overseer'
  const append = boolFlag(flags, 'append')
  const itemsFile = stringFlag(flags, 'file', 'items-file')?.trim()
  let rawItems = stringFlag(flags, 'items', 'item')

  if (itemsFile) {
    if (!existsSync(itemsFile)) {
      process.stderr.write(`birdseye workday: file not found: ${itemsFile}\n`)
      return 1
    }
    rawItems = readFileSync(itemsFile, 'utf8')
  }
  else if (rawItems === '-' || boolFlag(flags, 'stdin')) {
    rawItems = readFileSync(0, 'utf8')
  }

  let items: WorkdayProgressPayload['items'] = []
  if (rawItems) {
    try {
      items = parseWorkdayItemsInput(rawItems)
    }
    catch (err) {
      process.stderr.write(`birdseye workday: invalid items input (${err instanceof Error ? err.message : 'parse error'})\n`)
      return 1
    }
  }

  if (items.length === 0) {
    process.stderr.write(
      'birdseye workday requires --items "<lines|json|->" or --file "<path>" (or subcommand: show | clear)\n',
    )
    return 1
  }

  const payload: WorkdayProgressPayload = {
    ...(headline ? { headline } : {}),
    ...(overview ? { overview } : {}),
    items,
    author,
    append,
  }

  try {
    const res = await fetchJson(
      `${baseUrl(port)}/api/workday`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      API_TIMEOUT_MS,
    )
    if (res.ok && res.data && typeof res.data === 'object' && 'workday' in res.data) {
      const saved = (res.data as { workday: WorkdayProgress }).workday
      writeOut(`Updated workday progress (${saved.items.length} item${saved.items.length === 1 ? '' : 's'}): ${saved.headline}`)
      return 0
    }
    const errMsg = res.data && typeof res.data === 'object' && 'error' in res.data
      ? String((res.data as { error: unknown }).error)
      : `HTTP ${res.status}`
    process.stderr.write(`birdseye: failed to save workday progress (${errMsg})\n`)
    return 1
  }
  catch {
    const saved = saveWorkdayProgress(payload)
    writeOut(`Updated workday progress locally (${saved.items.length} item${saved.items.length === 1 ? '' : 's'}): ${saved.headline}`)
    return 0
  }
}

async function handleSuggest(flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  const runId = stringFlag(flags, 'run', 'id')?.trim()
  const app = stringFlag(flags, 'app')?.trim()
  const summary = stringFlag(flags, 'summary')?.trim()
  const promptFile = stringFlag(flags, 'prompt-file')?.trim()
  let prompt = stringFlag(flags, 'prompt')
  const author = stringFlag(flags, 'author')?.trim() || 'Overseer'

  if (promptFile) {
    if (!existsSync(promptFile)) {
      process.stderr.write(`birdseye suggest: prompt file not found: ${promptFile}\n`)
      return 1
    }
    prompt = readFileSync(promptFile, 'utf8')
  }
  else if (prompt === '-') {
    prompt = readFileSync(0, 'utf8')
  }

  const cleanedPrompt = prompt?.trim()
  if ((!runId && !app) || !summary || !cleanedPrompt) {
    process.stderr.write(
      'birdseye suggest requires (--run "<id>" or --app "<name>"), --summary "...", and --prompt "..." (or --prompt - / --prompt-file)\n',
    )
    return 1
  }

  try {
    const res = await fetchJson(
      `${baseUrl(port)}/api/suggest`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(runId ? { runId } : {}),
          ...(app ? { app } : {}),
          summary,
          prompt: cleanedPrompt,
          author,
        }),
      },
      API_TIMEOUT_MS,
    )
    if (!res.ok) {
      const errMsg = res.data && typeof res.data === 'object' && 'error' in res.data
        ? String((res.data as { error: unknown }).error)
        : `HTTP ${res.status}`
      process.stderr.write(`birdseye: failed to attach suggestion (${errMsg})\n`)
      return 1
    }
    const targetRun = res.data && typeof res.data === 'object' && 'run' in res.data
      ? (res.data as { run: AgentRun }).run
      : null
    writeOut(`Attached AI suggestion to ${targetRun ? `${targetRun.app} (${targetRun.id})` : (runId || app)}: ${summary}`)
    return 0
  }
  catch {
    process.stderr.write(`birdseye: server not running on 127.0.0.1:${port}\n`)
    return 1
  }
}

async function handleRules(positionals: string[], flags: Record<string, string | boolean>): Promise<number> {
  const action = positionals[0] || 'list'
  const port = portFlag(flags)
  const asJson = boolFlag(flags, 'json')

  if (action === 'list') {
    let rules = null
    try {
      const res = await fetchJson(`${baseUrl(port)}/api/rules`, { method: 'GET' }, API_TIMEOUT_MS)
      if (res.ok && res.data && typeof res.data === 'object' && 'rules' in res.data)
        rules = (res.data as { rules: ReturnType<typeof listRules> }).rules
    }
    catch {
      rules = null
    }
    const items = rules ?? listRules()
    if (asJson) {
      writeOut(JSON.stringify(items))
    }
    else {
      for (const rule of items)
        writeOut(`[${rule.category}] ${rule.id}: ${rule.text}`)
    }
    return 0
  }

  if (action === 'add') {
    const text = positionals.slice(1).join(' ').trim() || stringFlag(flags, 'text')?.trim()
    if (!text) {
      process.stderr.write('birdseye rules add requires rule text\n')
      return 1
    }
    const category = normalizeRuleCategory(stringFlag(flags, 'category'))
    try {
      const res = await fetchJson(
        `${baseUrl(port)}/api/rules`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, category }),
        },
        API_TIMEOUT_MS,
      )
      if (res.ok && res.data && typeof res.data === 'object' && 'rule' in res.data) {
        const created = (res.data as { rule: { id: string, category: string, text: string } }).rule
        writeOut(`Added rule [${created.category}] ${created.id}: ${created.text}`)
        return 0
      }
    }
    catch {
      // Fall back to direct config file edit when server is offline
    }
    const created = addRule(text, category)
    writeOut(`Added rule [${created.category}] ${created.id}: ${created.text}`)
    return 0
  }

  if (action === 'remove' || action === 'rm' || action === 'delete') {
    const id = positionals[1]?.trim()
    if (!id) {
      process.stderr.write('birdseye rules remove requires a rule ID\n')
      return 1
    }
    try {
      const res = await fetchJson(
        `${baseUrl(port)}/api/rules/${encodeURIComponent(id)}`,
        { method: 'DELETE' },
        API_TIMEOUT_MS,
      )
      if (res.ok) {
        writeOut(`Removed rule ${id}`)
        return 0
      }
      if (res.status === 404) {
        process.stderr.write(`Rule not found: ${id}\n`)
        return 1
      }
    }
    catch {
      // Fall back to direct config edit when server is offline
    }
    const removed = removeRule(id)
    if (!removed) {
      process.stderr.write(`Rule not found: ${id}\n`)
      return 1
    }
    writeOut(`Removed rule ${id}`)
    return 0
  }

  process.stderr.write(`Unknown rules subcommand: ${action}\n`)
  return 1
}

async function handleClean(flags: Record<string, string | boolean>): Promise<number> {
  const port = portFlag(flags)
  try {
    const res = await fetchJson(`${baseUrl(port)}/api/cache`, { method: 'DELETE' }, API_TIMEOUT_MS)
    if (res.ok) {
      writeOut('Cleared Birdseye disk cache (standing rules preserved).')
      return 0
    }
  }
  catch {
    // Fall back to local cache wipe when server is offline
  }
  clearDiskCache()
  writeOut('Cleared Birdseye disk cache locally (standing rules preserved).')
  return 0
}

function handleInstallSkills(): number {
  const result = installSkillsAndBinary()
  writeOut(`CLI binary (${result.binary.action}): ${result.binary.linkPath} -> ${result.binary.targetPath}`)
  for (const item of result.skills)
    writeOut(`Skill (${item.action}): ${item.linkPath} -> ${item.targetPath}`)
  return 0
}

function handleDaemon(positionals: string[], flags: Record<string, string | boolean>): number {
  const action = positionals[0] || 'status'
  const port = portFlag(flags)

  if (action === 'install') {
    const res = installDaemon({ port })
    writeOut(`Installed LaunchAgent: ${res.plistPath} (loaded: ${res.loaded ? 'yes' : 'no'})`)
    return 0
  }

  if (action === 'uninstall') {
    const res = uninstallDaemon()
    writeOut(res.removed ? `Removed LaunchAgent: ${res.plistPath}` : `LaunchAgent was not installed: ${res.plistPath}`)
    return 0
  }

  if (action === 'status') {
    const status = getDaemonStatus({ port })
    writeOut(`LaunchAgent: ${status.installed ? 'installed' : 'not installed'} | loaded: ${status.loaded ? 'yes' : 'no'}`)
    writeOut(`  Plist: ${status.plistPath}`)
    writeOut(`  Log  : ${status.logPath}`)
    writeOut(`  Port : ${status.port}`)
    return 0
  }

  process.stderr.write(`Unknown daemon subcommand: ${action}\n`)
  return 1
}

export async function runCli(argv: string[]): Promise<number> {
  const { positionals, flags } = parseCliArgs(argv)
  const command = positionals[0]

  if (!command || command === 'help' || boolFlag(flags, 'help', 'h')) {
    printHelp()
    return 0
  }

  switch (command) {
    case 'serve':
      return handleServe(flags)
    case 'report':
      return handleReport(flags)
    case 'leave':
    case 'unreport':
    case 'remove':
      return handleLeave(flags)
    case 'state':
      return handleState(flags)
    case 'note':
      return handleNote(positionals.slice(1), flags)
    case 'workday':
    case 'progress':
      return handleWorkday(positionals.slice(1), flags)
    case 'suggest':
      return handleSuggest(flags)
    case 'rules':
      return handleRules(positionals.slice(1), flags)
    case 'clean':
      return handleClean(flags)
    case 'install-skills':
      return handleInstallSkills()
    case 'daemon':
      return handleDaemon(positionals.slice(1), flags)
    default:
      process.stderr.write(`Unknown command: ${command}\n`)
      printHelp()
      return 1
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code)
    })
    .catch((err) => {
      process.stderr.write(`birdseye: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    })
}
