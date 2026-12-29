import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  atomicWriteFile,
  computeRunKey,
  ensureDir,
  getCacheDir,
  getCommitsLedgerFile,
  getEventsFile,
  getGitHubCommitsFile,
  getOverseerFile,
  getRunsDir,
  getThrottleFile,
  getTtlMinutes,
  getTtlMs,
  getWorkdayFile,
  sanitizeSlug,
  shortenHomePath,
} from './paths'
import { readGitHubCommitsSnapshot } from './github'
import type {
  AgentRun,
  BaseLane,
  BirdseyeState,
  CacheStats,
  DailyCommitsLedger,
  DisplayLane,
  IngestEvent,
  LeavePayload,
  OverseerLevel,
  OverseerNote,
  OverseerNotePayload,
  PruneResult,
  RepoCommitBreakdown,
  ReportPayload,
  StandingRule,
  SuggestPayload,
  TaskOrigin,
  ThrottleMap,
  WorkdayItemStatus,
  WorkdayProgress,
  WorkdayProgressItem,
  WorkdayProgressPayload,
  WorkMode,
} from './types'

const MAX_EVENTS = 100
const MAX_OVERSEER_NOTES = 20
const MAX_WORKDAY_ITEMS = 60

const BASE_LANES = new Set<BaseLane>(['bg', 'semibg', 'active'])
const DISPLAY_LANES = new Set<DisplayLane>(['bg', 'semibg', 'active', 'urgent', 'done'])
const WORK_MODES = new Set<WorkMode>(['coding', 'cli', 'question', 'done'])
const OVERSEER_LEVELS = new Set<OverseerLevel>(['info', 'warn', 'urgent', 'done'])
const WORKDAY_STATUSES = new Set<WorkdayItemStatus>(['shipped', 'in-progress', 'blocked'])

let lastPrunedAt: number | null = null
let prunedTotal = 0

export function resetPruneMeta(): void {
  lastPrunedAt = null
  prunedTotal = 0
}

export function isBaseLane(value: unknown): value is BaseLane {
  return typeof value === 'string' && BASE_LANES.has(value as BaseLane)
}

export function isDisplayLane(value: unknown): value is DisplayLane {
  return typeof value === 'string' && DISPLAY_LANES.has(value as DisplayLane)
}

export function isWorkMode(value: unknown): value is WorkMode {
  return typeof value === 'string' && WORK_MODES.has(value as WorkMode)
}

export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  if (safe < 1024)
    return `${safe} B`
  if (safe < 1024 * 1024)
    return `${(safe / 1024).toFixed(1)} KB`
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`
}

export function measureDiskCache(rootDir = getCacheDir()): { bytes: number, fileCount: number } {
  if (!existsSync(rootDir))
    return { bytes: 0, fileCount: 0 }

  let bytes = 0
  let fileCount = 0

  const walk = (dir: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    }
    catch {
      return
    }
    for (const entry of entries) {
      if (entry.endsWith('.tmp'))
        continue
      const full = join(dir, entry)
      let stat
      try {
        stat = lstatSync(full)
      }
      catch {
        continue
      }
      if (stat.isDirectory()) {
        walk(full)
      }
      else if (stat.isFile()) {
        bytes += stat.size
        fileCount += 1
      }
    }
  }

  walk(rootDir)
  return { bytes, fileCount }
}

export function getCacheStats(): CacheStats {
  const { bytes, fileCount } = measureDiskCache()
  return {
    bytes,
    formatted: formatBytes(bytes),
    fileCount,
    ttlMinutes: getTtlMinutes(),
    lastPrunedAt,
    prunedTotal,
  }
}

function normalizeBlocking(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string')
    return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'null')
    return null
  return trimmed
}

function readRunById(id: string): AgentRun | null {
  const filePath = join(getRunsDir(), `${sanitizeSlug(id)}.json`)
  if (!existsSync(filePath))
    return null
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw) as AgentRun
    if (!parsed || typeof parsed.id !== 'string' || typeof parsed.updatedAt !== 'number')
      return null
    return parsed
  }
  catch {
    return null
  }
}

function makeId(prefix: string, now: number): string {
  return `${prefix}-${now}-${Math.random().toString(36).slice(2, 8)}`
}

export function localDateKey(now = Date.now()): string {
  const date = new Date(now)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function readDailyCommitsLedger(now = Date.now()): DailyCommitsLedger {
  const today = localDateKey(now)
  const filePath = getCommitsLedgerFile()
  if (!existsSync(filePath))
    return { date: today, repos: {} }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<DailyCommitsLedger>
    if (parsed && parsed.date === today && parsed.repos && typeof parsed.repos === 'object') {
      const repos: Record<string, number> = {}
      for (const [key, val] of Object.entries(parsed.repos)) {
        if (typeof val === 'number' && Number.isFinite(val) && val > 0)
          repos[key] = Math.floor(val)
      }
      return { date: today, repos }
    }
  }
  catch {
    // Ignore corrupt ledger
  }
  return { date: today, repos: {} }
}

export function recordRepoCommitsToday(repoKey: string, commitsToday: number, now = Date.now()): void {
  const safeCount = Number.isFinite(commitsToday) && commitsToday > 0 ? Math.floor(commitsToday) : 0
  if (!repoKey || safeCount <= 0)
    return
  const ledger = readDailyCommitsLedger(now)
  const prev = ledger.repos[repoKey] ?? 0
  if (safeCount <= prev && existsSync(getCommitsLedgerFile()))
    return
  ledger.repos[repoKey] = Math.max(prev, safeCount)
  atomicWriteFile(getCommitsLedgerFile(), JSON.stringify(ledger, null, 2))
}

export function readRuns(): AgentRun[] {
  const runsDir = getRunsDir()
  if (!existsSync(runsDir))
    return []

  let files: string[]
  try {
    files = readdirSync(runsDir)
  }
  catch {
    return []
  }

  const runs: AgentRun[] = []
  for (const file of files) {
    if (!file.endsWith('.json'))
      continue
    const full = join(runsDir, file)
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf8')) as AgentRun
      if (parsed && typeof parsed.id === 'string' && typeof parsed.updatedAt === 'number')
        runs.push(parsed)
    }
    catch {
      // Ignore corrupt or partially removed run files
    }
  }

  runs.sort((a, b) => b.updatedAt - a.updatedAt)
  return runs
}

export function readEvents(): IngestEvent[] {
  const eventsFile = getEventsFile()
  if (!existsSync(eventsFile))
    return []
  try {
    const content = readFileSync(eventsFile, 'utf8')
    const events: IngestEvent[] = []
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed)
        continue
      try {
        const parsed = JSON.parse(trimmed) as IngestEvent
        if (parsed && typeof parsed.ts === 'number' && typeof parsed.summary === 'string')
          events.push(parsed)
      }
      catch {
        // Skip malformed NDJSON lines
      }
    }
    events.sort((a, b) => b.ts - a.ts)
    return events.slice(0, MAX_EVENTS)
  }
  catch {
    return []
  }
}

function writeEvents(events: IngestEvent[]): void {
  const trimmed = events
    .slice()
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_EVENTS)
  const payload = trimmed.map(item => JSON.stringify(item)).join('\n')
  atomicWriteFile(getEventsFile(), payload ? `${payload}\n` : '')
}

export function appendEvent(event: IngestEvent): void {
  const existing = readEvents()
  existing.unshift(event)
  writeEvents(existing)
}

export function readOverseerNotes(): OverseerNote[] {
  const filePath = getOverseerFile()
  if (!existsSync(filePath))
    return []
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!Array.isArray(parsed))
      return []
    return (parsed as OverseerNote[])
      .filter(n => n && typeof n.ts === 'number' && typeof n.title === 'string')
      .sort((a, b) => b.ts - a.ts)
      .slice(0, MAX_OVERSEER_NOTES)
  }
  catch {
    return []
  }
}

export function addOverseerNote(input: OverseerNotePayload, now = Date.now()): OverseerNote {
  const title = input.title.trim()
  const body = input.body.trim()
  if (!title)
    throw new Error('Overseer note title is required')
  if (!body)
    throw new Error('Overseer note body is required')

  const level: OverseerLevel = input.level && OVERSEER_LEVELS.has(input.level) ? input.level : 'info'
  const author = input.author?.trim() || 'Overseer'
  const runId = input.runId?.trim() || ''
  const app = input.app?.trim() || ''
  const note: OverseerNote = {
    id: makeId('note', now),
    ts: now,
    level,
    author,
    title,
    body,
    ...(runId ? { runId } : {}),
    ...(app ? { app } : {}),
  }

  const notes = input.replace ? [] : readOverseerNotes()
  notes.unshift(note)
  atomicWriteFile(getOverseerFile(), JSON.stringify(notes.slice(0, MAX_OVERSEER_NOTES), null, 2))
  return note
}

export function removeOverseerNote(id: string): OverseerNote | null {
  const targetId = id.trim()
  if (!targetId)
    return null
  const notes = readOverseerNotes()
  const found = notes.find(n => n.id === targetId) ?? null
  if (!found)
    return null
  const remaining = notes.filter(n => n.id !== targetId)
  atomicWriteFile(getOverseerFile(), JSON.stringify(remaining, null, 2))
  return found
}

export function clearOverseerNotes(level?: OverseerLevel): number {
  const notes = readOverseerNotes()
  if (notes.length === 0)
    return 0
  const remaining = level && OVERSEER_LEVELS.has(level)
    ? notes.filter(n => n.level !== level)
    : []
  const removedCount = notes.length - remaining.length
  if (removedCount > 0)
    atomicWriteFile(getOverseerFile(), JSON.stringify(remaining, null, 2))
  return removedCount
}

export function normalizeWorkdayStatus(raw?: string): WorkdayItemStatus {
  const lowered = (raw ?? '').trim().toLowerCase()
  if (lowered === 'shipped' || lowered === 'done' || lowered === 'completed' || lowered === 'complete')
    return 'shipped'
  if (lowered === 'blocked' || lowered === 'urgent' || lowered === 'stuck')
    return 'blocked'
  if (lowered === 'in-progress' || lowered === 'in_progress' || lowered === 'wip' || lowered === 'active' || lowered === 'cli')
    return 'in-progress'
  return WORKDAY_STATUSES.has(lowered as WorkdayItemStatus) ? (lowered as WorkdayItemStatus) : 'shipped'
}

export function readWorkdayProgress(now = Date.now()): WorkdayProgress | null {
  const filePath = getWorkdayFile()
  if (!existsSync(filePath))
    return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WorkdayProgress>
    const today = localDateKey(now)
    if (!parsed || parsed.date !== today || !Array.isArray(parsed.items))
      return null
    const items: WorkdayProgressItem[] = parsed.items
      .filter((item): item is WorkdayProgressItem =>
        Boolean(item && typeof item.summary === 'string' && item.summary.trim()),
      )
      .slice(0, MAX_WORKDAY_ITEMS)
      .map((item, idx) => ({
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `wd-${idx + 1}`,
        app: typeof item.app === 'string' && item.app.trim() ? item.app.trim() : 'Fleet',
        summary: item.summary.trim(),
        status: normalizeWorkdayStatus(item.status),
        ...(typeof item.detail === 'string' && item.detail.trim() ? { detail: item.detail.trim() } : {}),
        ...(Array.isArray(item.agents) && item.agents.length > 0
          ? { agents: item.agents.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim()) }
          : {}),
      }))
    if (items.length === 0)
      return null
    return {
      date: today,
      headline: typeof parsed.headline === 'string' && parsed.headline.trim()
        ? parsed.headline.trim()
        : `Workday progress (${today})`,
      ...(typeof parsed.overview === 'string' && parsed.overview.trim() ? { overview: parsed.overview.trim() } : {}),
      items,
      author: typeof parsed.author === 'string' && parsed.author.trim() ? parsed.author.trim() : 'Overseer',
      updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : now,
    }
  }
  catch {
    return null
  }
}

export function saveWorkdayProgress(input: WorkdayProgressPayload, now = Date.now()): WorkdayProgress {
  if (!Array.isArray(input.items) || input.items.length === 0)
    throw new Error('At least one workday breakdown item is required')

  const today = localDateKey(now)
  const existing = input.append ? readWorkdayProgress(now) : null
  const normalizedIncoming: WorkdayProgressItem[] = []

  for (let i = 0; i < input.items.length; i += 1) {
    const raw = input.items[i]
    if (!raw || typeof raw.summary !== 'string' || !raw.summary.trim())
      continue
    const app = typeof raw.app === 'string' && raw.app.trim() ? raw.app.trim() : 'Fleet'
    const summary = raw.summary.trim()
    const status = normalizeWorkdayStatus(raw.status)
    const detail = typeof raw.detail === 'string' ? raw.detail.trim() : ''
    const agents = Array.isArray(raw.agents)
      ? raw.agents.filter(a => typeof a === 'string' && a.trim()).map(a => a.trim())
      : []
    normalizedIncoming.push({
      id: raw.id?.trim() || makeId(`wd${i + 1}`, now),
      app,
      summary,
      status,
      ...(detail ? { detail } : {}),
      ...(agents.length > 0 ? { agents } : {}),
    })
  }

  if (normalizedIncoming.length === 0)
    throw new Error('At least one non-empty workday breakdown item is required')

  const combinedItems = existing
    ? [...existing.items, ...normalizedIncoming].slice(0, MAX_WORKDAY_ITEMS)
    : normalizedIncoming.slice(0, MAX_WORKDAY_ITEMS)

  const headline = input.headline?.trim()
    || existing?.headline
    || `Workday progress (${today})`
  const overview = input.overview?.trim() ?? existing?.overview
  const author = input.author?.trim() || existing?.author || 'Overseer'

  const workday: WorkdayProgress = {
    date: today,
    headline,
    ...(overview ? { overview } : {}),
    items: combinedItems,
    author,
    updatedAt: now,
  }

  atomicWriteFile(getWorkdayFile(), JSON.stringify(workday, null, 2))
  appendEvent({
    id: makeId('workday', now),
    ts: now,
    lane: 'done',
    mode: 'done',
    app: 'birdseye',
    model: author,
    summary: `Workday progress updated (${combinedItems.length} item${combinedItems.length === 1 ? '' : 's'}): ${headline}`,
  })
  return workday
}

export function clearWorkdayProgress(): boolean {
  const filePath = getWorkdayFile()
  if (!existsSync(filePath))
    return false
  try {
    unlinkSync(filePath)
    return true
  }
  catch {
    return false
  }
}

function mentionsAppName(text: string, appName: string): boolean {
  const cleanApp = appName.trim()
  if (cleanApp.length < 2)
    return false
  const escaped = cleanApp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i').test(text)
}

function dismissResolvedUrgentNotes(
  resolvedRun: AgentRun,
  wasUrgent: boolean,
  remainingRuns: AgentRun[],
): number {
  const notes = readOverseerNotes()
  if (!notes.some(n => n.level === 'urgent'))
    return 0

  const remainingUrgent = remainingRuns.filter(
    r => r.id !== resolvedRun.id && (r.lane === 'urgent' || r.mode === 'question'),
  )
  const resolvedAppLower = resolvedRun.app.trim().toLowerCase()
  const otherUrgentSameApp = remainingUrgent.some(
    r => r.app.trim().toLowerCase() === resolvedAppLower,
  )

  const remaining = notes.filter((note) => {
    if (note.level !== 'urgent')
      return true
    if (note.runId)
      return note.runId !== resolvedRun.id
    if (note.app) {
      if (note.app.trim().toLowerCase() === resolvedAppLower && !otherUrgentSameApp)
        return false
      return true
    }
    if (!wasUrgent)
      return true
    if (remainingUrgent.length === 0)
      return false
    const haystack = `${note.title}\n${note.body}`
    if (
      mentionsAppName(haystack, resolvedRun.app)
      && !remainingUrgent.some(r => mentionsAppName(haystack, r.app))
    ) {
      return false
    }
    return true
  })

  const removedCount = notes.length - remaining.length
  if (removedCount > 0)
    atomicWriteFile(getOverseerFile(), JSON.stringify(remaining, null, 2))
  return removedCount
}

const GENERIC_MODEL_NAMES = new Set(['', 'ai agent', 'agent', 'unknown'])

function normalizeModelToken(model: string): string {
  return model.trim().toLowerCase().replace(/\s+/g, ' ')
}

function isSameModelFamily(a: string, b: string): boolean {
  const normA = normalizeModelToken(a)
  const normB = normalizeModelToken(b)
  if (normA === normB)
    return true
  if (GENERIC_MODEL_NAMES.has(normA) || GENERIC_MODEL_NAMES.has(normB))
    return true
  if (normA.startsWith(`${normB} `) || normA.startsWith(`${normB}-`) || normA.startsWith(`${normB}/`))
    return true
  if (normB.startsWith(`${normA} `) || normB.startsWith(`${normA}-`) || normB.startsWith(`${normA}/`))
    return true
  return false
}

function pickPreferredModelName(existingModel: string | undefined, incomingModel: string | undefined): string {
  const existing = existingModel?.trim() || ''
  const incoming = incomingModel?.trim() || ''
  const normExisting = normalizeModelToken(existing)
  const normIncoming = normalizeModelToken(incoming)
  if (!incoming || GENERIC_MODEL_NAMES.has(normIncoming))
    return existing || 'AI Agent'
  if (!existing || GENERIC_MODEL_NAMES.has(normExisting))
    return incoming
  // Preserve the more specific name within the same family (e.g. "Antigravity Neon" over "Antigravity")
  if (isSameModelFamily(existing, incoming) && normExisting.length > normIncoming.length && normExisting.startsWith(normIncoming))
    return existing
  return incoming
}

function looksLikeRunningTask(detail: string | undefined, next: string | undefined): boolean {
  const cleanDetail = (detail ?? '').trim()
  const cleanNext = (next ?? '').trim()

  if (
    cleanDetail
    && !/\b(?:done|idle|complete|completed|finished)\b/i.test(cleanDetail)
    && /\b(?:running|building|rebuilding|testing|compiling|verifying|watching|polling|in progress|executing|tasks? running)\b/i.test(cleanDetail)
  ) {
    return true
  }

  if (
    cleanNext
    && !/\b(?:when\s+(?:you|ready)|next\s+prompt|if\s+you\s+want|optional(?:ly)?)\b/i.test(cleanNext)
    && /^(?:running|rebuilding|building|watching|polling|waiting\s+(?:for|on)\s+(?:background|build|test|tests|zig|bun|ci|runner|task|tasks|subagent|command|workflow|releaser))/i.test(cleanNext)
  ) {
    return true
  }

  return false
}

function normalizeDirKey(dir: string): string {
  const trimmed = dir.trim()
  if (trimmed === '/' || trimmed === '~')
    return trimmed
  return trimmed.replace(/\/+$/, '')
}

export class DirectoryConflictError extends Error {
  readonly existing: AgentRun
  readonly dir: string

  constructor(dir: string, existing: AgentRun) {
    super(
      `Directory ${dir} is already claimed by ${existing.id} (${existing.model}, ${existing.lane}/${existing.mode}). Multiple agents in one directory are not allowed; use that existing agent or run /unreport (birdseye leave --run ${existing.id}) first.`,
    )
    this.name = 'DirectoryConflictError'
    this.dir = dir
    this.existing = existing
  }
}

export function findDirectoryConflict(dir: string, excludeRunId: string): AgentRun | null {
  const target = normalizeDirKey(dir)
  if (!target)
    return null
  return readRuns().find(other => other.id !== excludeRunId && normalizeDirKey(other.dir) === target) ?? null
}

export function applyReport(payload: ReportPayload, now = Date.now()): { run: AgentRun, event: IngestEvent } {
  const rawDir = payload.dir?.trim() || process.cwd()
  const dir = shortenHomePath(rawDir)
  const inferredApp = basename(rawDir.replace(/\/+$/, '')) || 'workspace'
  const app = payload.app?.trim() || inferredApp
  const incomingModel = payload.model?.trim() || ''
  const model = incomingModel || 'AI Agent'

  const explicitId = payload.runId?.trim() || payload.id?.trim()
  let id = explicitId ? sanitizeSlug(explicitId) : computeRunKey(app, dir, model)
  let existing = readRunById(id)

  // Strictly for legacy reports with no runId: match an older legacy card in the same dir + model family,
  // never hijacking session-scoped `agent-*` cards.
  if (!existing && !explicitId) {
    const normalizedApp = app.trim().toLowerCase()
    const familyMatch = readRuns().find(
      other =>
        !other.id.startsWith('agent-')
        && other.dir === dir
        && other.app.trim().toLowerCase() === normalizedApp
        && isSameModelFamily(other.model, model),
    )
    if (familyMatch) {
      id = familyMatch.id
      existing = familyMatch
    }
  }

  const nextDir = payload.dir?.trim() ? dir : (existing?.dir || dir)
  const dirConflict = findDirectoryConflict(nextDir, id)
  if (dirConflict)
    throw new DirectoryConflictError(nextDir, dirConflict)

  const homeLane: BaseLane = isBaseLane(payload.lane)
    ? payload.lane
    : (existing?.homeLane ?? 'bg')

  const incomingBlocking = normalizeBlocking(payload.blocking)
  const rawDetail = (payload.modeDetail ?? payload.detail)?.trim()

  let mode: WorkMode
  let lane: DisplayLane
  let blocking: string | null
  let modeDetail: string

  if (payload.mode === 'question' || payload.lane === 'urgent') {
    mode = 'question'
    lane = 'urgent'
    blocking = incomingBlocking || existing?.blocking || 'Waiting on your reply'
    modeDetail = rawDetail || 'Waiting on your reply'
  }
  else if (
    (payload.mode === 'done' || payload.lane === 'done')
    && !looksLikeRunningTask(rawDetail, payload.next)
  ) {
    mode = 'done'
    lane = 'done'
    blocking = incomingBlocking
    modeDetail = rawDetail || 'Turn done - idle'
  }
  else if (payload.mode === 'done' || payload.lane === 'done') {
    // Guardrail: agent reported done while detail/next explicitly shows an active running task
    mode = 'cli'
    lane = homeLane
    blocking = incomingBlocking
    modeDetail = rawDetail || 'Running task'
  }
  else {
    mode = payload.mode === 'cli' ? 'cli' : 'coding'
    lane = homeLane
    blocking = incomingBlocking
    modeDetail = rawDetail || (mode === 'cli' ? 'Running CLI task' : 'Working in editor')
  }

  const origin: TaskOrigin = payload.origin === 'self'
    ? 'self'
    : (payload.origin === 'chris' ? 'chris' : (existing?.origin ?? 'chris'))

  const originLabel = payload.originLabel?.trim()
    || (existing && (!payload.origin || payload.origin === existing.origin) ? existing.originLabel : '')
    || (origin === 'self' ? 'Self' : 'Chris')

  const dirChanged = Boolean(existing && payload.dir?.trim() && existing.dir !== nextDir)
  if (dirChanged && existing && existing.commitsToday > 0)
    recordRepoCommitsToday(existing.dir || existing.app, existing.commitsToday, now)

  const commitsToday = typeof payload.commitsToday === 'number' && Number.isFinite(payload.commitsToday)
    ? Math.max(0, Math.floor(payload.commitsToday))
    : (dirChanged ? 0 : (existing?.commitsToday ?? 0))

  const authorOk = typeof payload.authorOk === 'boolean'
    ? payload.authorOk
    : (existing?.authorOk ?? true)

  const done = payload.done?.trim() || existing?.done || 'Session started'
  const next = payload.next?.trim() || existing?.next || (mode === 'done' ? 'Waiting for next prompt' : 'In progress')
  const branch = payload.branch?.trim() || (dirChanged ? undefined : existing?.branch)
  // Preserve queued Overseer suggestion while staying in done; auto-clear the moment the agent resumes work
  const suggestion = mode === 'done' ? (existing?.suggestion ?? null) : null
  const nextApp = payload.app?.trim() || (dirChanged ? app : (existing?.app || app))

  const run: AgentRun = {
    id,
    lane,
    homeLane,
    mode,
    modeDetail,
    app: nextApp,
    dir: nextDir,
    ...(branch ? { branch } : {}),
    model: pickPreferredModelName(existing?.model, incomingModel),
    origin,
    originLabel,
    done,
    next,
    blocking,
    suggestion,
    commitsToday,
    authorOk,
    startedAt: existing?.startedAt ?? now,
    updatedAt: now,
  }

  ensureDir(getRunsDir())
  atomicWriteFile(join(getRunsDir(), `${id}.json`), JSON.stringify(run, null, 2))
  recordRepoCommitsToday(run.dir || run.app, run.commitsToday, now)

  const wasUrgent = Boolean(existing && (existing.lane === 'urgent' || existing.mode === 'question'))
  if (run.lane !== 'urgent' && (wasUrgent || run.mode === 'coding' || run.mode === 'cli'))
    dismissResolvedUrgentNotes(run, wasUrgent, readRuns())

  let summary: string
  if (mode === 'question') {
    summary = `Needs reply: ${blocking}`
  }
  else if (mode === 'done') {
    summary = `Turn done: ${done}`
  }
  else if (existing && existing.lane === 'urgent') {
    summary = `Resumed ${mode} in ${lane}: ${modeDetail}`
  }
  else if (existing && existing.mode !== mode) {
    summary = `Switched to ${mode.toUpperCase()} (${modeDetail})`
  }
  else {
    summary = `${modeDetail}: ${next}`
  }

  const event: IngestEvent = {
    id: makeId('evt', now),
    ts: now,
    lane: run.lane,
    mode: run.mode,
    app: run.app,
    model: run.model,
    summary,
  }
  appendEvent(event)

  return { run, event }
}

export function attachSuggestion(
  payload: SuggestPayload,
  now = Date.now(),
): { run: AgentRun, event: IngestEvent } | null {
  const summary = payload.summary.trim()
  const prompt = payload.prompt.trim()
  if (!summary)
    throw new Error('Suggestion summary is required')
  if (!prompt)
    throw new Error('Suggestion prompt is required')

  let target: AgentRun | null = null
  if (payload.runId?.trim()) {
    target = readRunById(payload.runId.trim())
  }
  else if (payload.app?.trim()) {
    const wantedApp = payload.app.trim().toLowerCase()
    const matches = readRuns().filter(r => r.app.toLowerCase() === wantedApp)
    target = matches.find(r => r.lane === 'done') ?? matches[0] ?? null
  }

  if (!target)
    return null

  const author = payload.author?.trim() || 'Overseer'
  const updated: AgentRun = {
    ...target,
    suggestion: {
      summary,
      prompt,
      author,
      updatedAt: now,
    },
    updatedAt: now,
  }

  ensureDir(getRunsDir())
  atomicWriteFile(join(getRunsDir(), `${updated.id}.json`), JSON.stringify(updated, null, 2))

  const event: IngestEvent = {
    id: makeId('suggest', now),
    ts: now,
    lane: updated.lane,
    mode: updated.mode,
    app: updated.app,
    model: author,
    summary: `AI suggestion queued: ${summary}`,
  }
  appendEvent(event)

  return { run: updated, event }
}

export function clearSuggestion(runId: string, now = Date.now()): AgentRun | null {
  const existing = readRunById(runId.trim())
  if (!existing)
    return null
  const updated: AgentRun = {
    ...existing,
    suggestion: null,
    updatedAt: now,
  }
  ensureDir(getRunsDir())
  atomicWriteFile(join(getRunsDir(), `${updated.id}.json`), JSON.stringify(updated, null, 2))
  return updated
}

function removeThrottleEntry(runId: string): void {
  const throttleFile = getThrottleFile()
  if (!existsSync(throttleFile))
    return
  try {
    const parsed = JSON.parse(readFileSync(throttleFile, 'utf8')) as ThrottleMap
    if (parsed && runId in parsed) {
      delete parsed[runId]
      atomicWriteFile(throttleFile, JSON.stringify(parsed, null, 2))
    }
  }
  catch {
    // Ignore throttle file cleanup error
  }
}

export function removeRun(
  payload: LeavePayload,
  now = Date.now(),
): { removed: AgentRun | null, event: IngestEvent | null } {
  const runs = readRuns()
  const normalizedDir = payload.dir?.trim() ? shortenHomePath(payload.dir.trim()) : undefined
  const normalizedModel = payload.model?.trim()
  const normalizedApp = payload.app?.trim()

  const explicitRunId = payload.runId?.trim()
  let target: AgentRun | null = null
  if (explicitRunId) {
    // When a specific runId/session ID is supplied, never fall through to dir/app matching
    // so one agent leaving can never delete a sibling agent's card in the same directory.
    target = readRunById(explicitRunId)
  }
  else {
    if (normalizedApp && normalizedDir && normalizedModel) {
      target = readRunById(computeRunKey(normalizedApp, normalizedDir, normalizedModel))
    }
    if (!target && normalizedDir) {
      const dirMatches = runs.filter(r => r.dir === normalizedDir && !r.id.startsWith('agent-'))
      if (normalizedModel)
        target = dirMatches.find(r => r.model.toLowerCase() === normalizedModel.toLowerCase()) ?? dirMatches[0] ?? null
      else
        target = dirMatches[0] ?? null
    }
    if (!target && normalizedApp) {
      const appMatches = runs.filter(r => r.app.toLowerCase() === normalizedApp.toLowerCase() && !r.id.startsWith('agent-'))
      if (normalizedModel)
        target = appMatches.find(r => r.model.toLowerCase() === normalizedModel.toLowerCase()) ?? appMatches[0] ?? null
      else
        target = appMatches[0] ?? null
    }
  }

  // Always preserve today's commit count in the daily ledger before deleting the run card
  const repoKey = target?.dir || target?.app || normalizedDir || normalizedApp || ''
  const commitsToPreserve = Math.max(
    target?.commitsToday ?? 0,
    typeof payload.commitsToday === 'number' && Number.isFinite(payload.commitsToday) ? Math.floor(payload.commitsToday) : 0,
  )
  if (repoKey && commitsToPreserve > 0)
    recordRepoCommitsToday(repoKey, commitsToPreserve, now)

  if (!target)
    return { removed: null, event: null }

  const runFile = join(getRunsDir(), `${sanitizeSlug(target.id)}.json`)
  try {
    if (existsSync(runFile))
      unlinkSync(runFile)
  }
  catch {
    // Already removed
  }
  removeThrottleEntry(target.id)
  dismissResolvedUrgentNotes(
    target,
    target.lane === 'urgent' || target.mode === 'question',
    readRuns(),
  )

  const event: IngestEvent = {
    id: makeId('leave', now),
    ts: now,
    lane: 'bg',
    mode: 'done',
    app: target.app,
    model: target.model,
    summary: commitsToPreserve > 0
      ? `Removed from Birdseye (${commitsToPreserve} commit${commitsToPreserve === 1 ? '' : 's'} preserved)`
      : 'Removed from Birdseye',
  }
  appendEvent(event)

  return { removed: target, event }
}

export function pruneExpiredCache(now = Date.now()): PruneResult {
  const ttlMs = getTtlMs()
  const pruneRunsEnabled = process.env.BIRDSEYE_PRUNE_RUNS === '1'
  let prunedRuns = 0
  let prunedEvents = 0
  let prunedNotes = 0

  // Session cards persist until explicitly removed via /unreport (birdseye leave) or birdseye clean.
  // Opt-in TTL card expiry is only applied when BIRDSEYE_PRUNE_RUNS=1 is explicitly set.
  if (pruneRunsEnabled) {
    const runsDir = getRunsDir()
    if (existsSync(runsDir)) {
      for (const file of readdirSync(runsDir)) {
        if (!file.endsWith('.json'))
          continue
        const full = join(runsDir, file)
        try {
          const parsed = JSON.parse(readFileSync(full, 'utf8')) as AgentRun
          const updatedAt = typeof parsed?.updatedAt === 'number' ? parsed.updatedAt : 0
          if (now - updatedAt > ttlMs) {
            unlinkSync(full)
            prunedRuns += 1
          }
        }
        catch {
          // Delete unparseable corrupt files older than TTL
          try {
            const stat = lstatSync(full)
            if (now - stat.mtimeMs > ttlMs) {
              unlinkSync(full)
              prunedRuns += 1
            }
          }
          catch {
            // Already removed
          }
        }
      }
    }
  }

  const eventsFile = getEventsFile()
  if (existsSync(eventsFile)) {
    const existingEvents = readEvents()
    const freshEvents = existingEvents.filter(e => now - e.ts <= ttlMs)
    if (freshEvents.length !== existingEvents.length) {
      prunedEvents = existingEvents.length - freshEvents.length
      writeEvents(freshEvents)
    }
  }

  const overseerFile = getOverseerFile()
  if (existsSync(overseerFile)) {
    const existingNotes = readOverseerNotes()
    const freshNotes = existingNotes.filter(n => now - n.ts <= ttlMs)
    if (freshNotes.length !== existingNotes.length) {
      prunedNotes = existingNotes.length - freshNotes.length
      atomicWriteFile(overseerFile, JSON.stringify(freshNotes, null, 2))
    }
  }

  const throttleFile = getThrottleFile()
  if (existsSync(throttleFile)) {
    try {
      const parsed = JSON.parse(readFileSync(throttleFile, 'utf8')) as ThrottleMap
      const freshThrottle: ThrottleMap = {}
      let removedThrottle = false
      for (const [key, entry] of Object.entries(parsed)) {
        if (entry && typeof entry.lastSentAt === 'number' && now - entry.lastSentAt <= ttlMs)
          freshThrottle[key] = entry
        else
          removedThrottle = true
      }
      if (removedThrottle)
        atomicWriteFile(throttleFile, JSON.stringify(freshThrottle, null, 2))
    }
    catch {
      // Ignore throttle cleanup error
    }
  }

  // Reset commits-today and github-commits snapshots only when local calendar day rolls over
  const todayKey = localDateKey(now)
  const ledgerFile = getCommitsLedgerFile()
  if (existsSync(ledgerFile)) {
    try {
      const parsed = JSON.parse(readFileSync(ledgerFile, 'utf8')) as Partial<DailyCommitsLedger>
      if (!parsed || parsed.date !== todayKey)
        unlinkSync(ledgerFile)
    }
    catch {
      // Ignore corrupt ledger cleanup
    }
  }

  const githubFile = getGitHubCommitsFile()
  if (existsSync(githubFile)) {
    try {
      const parsed = JSON.parse(readFileSync(githubFile, 'utf8')) as { date?: string }
      if (!parsed || parsed.date !== todayKey)
        unlinkSync(githubFile)
    }
    catch {
      // Ignore corrupt GitHub snapshot cleanup
    }
  }

  // Workday breakdown persists all day and only resets when local calendar date rolls over
  const workdayFile = getWorkdayFile()
  if (existsSync(workdayFile)) {
    try {
      const parsed = JSON.parse(readFileSync(workdayFile, 'utf8')) as { date?: string }
      if (!parsed || parsed.date !== todayKey)
        unlinkSync(workdayFile)
    }
    catch {
      // Ignore corrupt workday file cleanup
    }
  }

  const changed = prunedRuns > 0 || prunedEvents > 0 || prunedNotes > 0
  if (changed) {
    lastPrunedAt = now
    prunedTotal += prunedRuns + prunedEvents + prunedNotes
  }

  if (prunedRuns > 0) {
    appendEvent({
      id: makeId('prune', now),
      ts: now,
      lane: 'bg',
      mode: 'done',
      app: 'birdseye',
      model: 'Cache Pruner',
      summary: `Auto-pruned ${prunedRuns} expired agent card${prunedRuns === 1 ? '' : 's'} (>${getTtlMinutes()}m TTL)`,
    })
  }

  return { prunedRuns, prunedEvents, prunedNotes, changed }
}

export function clearDiskCache(): CacheStats {
  const cacheDir = getCacheDir()
  if (existsSync(cacheDir)) {
    for (const entry of readdirSync(cacheDir)) {
      const full = join(cacheDir, entry)
      try {
        rmSync(full, { recursive: true, force: true })
      }
      catch {
        // Ignore removal errors
      }
    }
  }
  ensureDir(getRunsDir())
  return getCacheStats()
}

export function getBirdseyeState(rules: StandingRule[], now = Date.now()): BirdseyeState {
  const runs = readRuns()
  const events = readEvents()
  const overseerNotes = readOverseerNotes()
  const workday = readWorkdayProgress(now)
  const cache = getCacheStats()

  let active = 0
  let urgent = 0
  let done = 0
  let suggestionsReady = 0
  const commitsByRepo = new Map<string, number>()

  const githubSnapshot = readGitHubCommitsSnapshot(now)
  const todayKey = localDateKey(now)

  // Seed with today's persisted daily commit ledger so leaving never drops today's commit counts
  const dailyLedger = readDailyCommitsLedger(now)
  for (const [repoKey, count] of Object.entries(dailyLedger.repos))
    commitsByRepo.set(repoKey, count)

  for (const run of runs) {
    if (run.lane === 'done')
      done += 1
    else
      active += 1

    if (run.lane === 'urgent')
      urgent += 1

    if (run.suggestion)
      suggestionsReady += 1

    const isSameDay = localDateKey(run.updatedAt) === todayKey
    if (!isSameDay)
      run.commitsToday = 0

    if (githubSnapshot) {
      const ghRepoCount = githubSnapshot.byRepo[run.app.toLowerCase()] ?? 0
      if (ghRepoCount > run.commitsToday)
        run.commitsToday = ghRepoCount
    }

    if (run.commitsToday > 0) {
      const repoKey = run.dir || run.app
      const prev = commitsByRepo.get(repoKey) ?? 0
      if (run.commitsToday > prev)
        commitsByRepo.set(repoKey, run.commitsToday)
    }
  }

  // Float cards that have an Overseer AI suggestion to the top within the same lane
  runs.sort((a, b) => {
    const aHas = a.suggestion ? 1 : 0
    const bHas = b.suggestion ? 1 : 0
    if (a.lane === b.lane && aHas !== bHas)
      return bHas - aHas
    return b.updatedAt - a.updatedAt
  })

  let localCommitsTotal = 0
  for (const count of commitsByRepo.values())
    localCommitsTotal += count

  const commitsToday = githubSnapshot ? githubSnapshot.totalCommits : localCommitsTotal
  const commitsSource: 'github' | 'local' = githubSnapshot ? 'github' : 'local'

  const repoBreakdown: RepoCommitBreakdown[] = []
  if (githubSnapshot) {
    for (const [repoKey, count] of Object.entries(githubSnapshot.byRepo)) {
      if (typeof count === 'number' && count > 0) {
        const fullName = githubSnapshot.byRepoFullName?.[repoKey]
        repoBreakdown.push({
          repo: repoKey,
          ...(fullName ? { fullName } : {}),
          commits: Math.floor(count),
        })
      }
    }
  }
  else {
    const localMerged = new Map<string, number>()
    for (const [repoKey, count] of commitsByRepo.entries()) {
      if (count <= 0)
        continue
      const cleanName = basename(repoKey.replace(/\/+$/, '')) || repoKey
      const key = cleanName.toLowerCase()
      localMerged.set(key, Math.max(localMerged.get(key) ?? 0, Math.floor(count)))
    }
    for (const [repo, commits] of localMerged.entries())
      repoBreakdown.push({ repo, commits })
  }

  repoBreakdown.sort((a, b) => (b.commits - a.commits) || a.repo.localeCompare(b.repo))

  return {
    runs,
    events,
    overseerNotes,
    workday,
    commitsByRepo: repoBreakdown,
    rules,
    cache,
    totals: {
      active,
      urgent,
      done,
      commitsToday,
      commitsSource,
      ...(githubSnapshot ? { githubLogin: githubSnapshot.login } : {}),
      suggestionsReady,
    },
    serverTime: now,
  }
}
