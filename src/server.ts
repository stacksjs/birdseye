import { existsSync, readFileSync, watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { resolve } from 'node:path'
import type { Server } from 'bun'
import { renderTemplate } from '@stacksjs/stx'
import uiConfig from '../config/ui'
import {
  addOverseerNote,
  applyReport,
  attachSuggestion,
  clearDiskCache,
  clearOverseerNotes,
  clearSuggestion,
  clearWorkdayProgress,
  DirectoryConflictError,
  getBirdseyeState,
  pruneExpiredCache,
  readWorkdayProgress,
  removeOverseerNote,
  removeRun,
  saveWorkdayProgress,
} from './cache'
import { fetchGitHubCommitsToday } from './github'
import { ensureDir, getPort, getRunsDir } from './paths'
import { addRule, ensureRulesSeeded, listRules, normalizeRuleCategory, removeRule } from './rules'
import { SseHub } from './sse'
import type {
  BirdseyeState,
  CreateRulePayload,
  LeavePayload,
  OverseerLevel,
  OverseerNotePayload,
  PruneResult,
  ReportPayload,
  SuggestPayload,
  WorkdayProgressPayload,
} from './types'

const PROJECT_ROOT = resolve(import.meta.dir, '..')
const INDEX_VIEW_PATH = resolve(PROJECT_ROOT, 'resources', 'views', 'index.stx')
const THEME_CSS_PATH = resolve(PROJECT_ROOT, 'resources', 'styles', 'birdseye.css')

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
}

export interface BirdseyeServerOptions {
  port?: number
  pruneIntervalMs?: number
  keepaliveMs?: number
  githubPollIntervalMs?: number
  githubSyncFn?: () => Promise<unknown>
  watchDisk?: boolean
  diskSyncIntervalMs?: number
}

export interface BirdseyeServerHandle {
  server: Server<undefined>
  port: number
  url: string
  sseHub: SseHub
  triggerPrune: (now?: number) => PruneResult
  triggerGitHubSync: () => Promise<boolean>
  stop: () => void
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...NO_STORE_HEADERS,
    },
  })
}

async function parseJsonObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed = await req.json() as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      return null
    return parsed as Record<string, unknown>
  }
  catch {
    return null
  }
}

export function getCurrentState(now = Date.now()): BirdseyeState {
  const rules = listRules()
  return getBirdseyeState(rules, now)
}

export async function renderBoardHtml(
  state = getCurrentState(),
  forcedColorMode: '' | 'light' | 'dark' = 'light',
): Promise<string> {
  if (!existsSync(INDEX_VIEW_PATH))
    throw new Error(`Birdseye view template not found: ${INDEX_VIEW_PATH}`)

  return renderTemplate(INDEX_VIEW_PATH, {
    context: {
      initialState: state,
      forcedColorMode,
    },
    options: uiConfig,
    injectCSS: true,
    processClientScripts: true,
  })
}

function runsStateFingerprint(state: BirdseyeState): string {
  const runsSig = state.runs
    .map(r => `${r.id}:${r.updatedAt}:${r.lane}:${r.mode}:${r.suggestion?.updatedAt ?? 0}`)
    .join('|')
  const notesSig = state.overseerNotes.map(n => n.id).join(',')
  const workdaySig = state.workday ? `${state.workday.updatedAt}:${state.workday.items.length}` : '0'
  return `${runsSig}#${notesSig}#${workdaySig}`
}

export function createBirdseyeServer(options: BirdseyeServerOptions = {}): BirdseyeServerHandle {
  const port = getPort(options.port)
  const pruneIntervalMs = options.pruneIntervalMs ?? 60_000
  const githubPollIntervalMs = options.githubPollIntervalMs ?? (pruneIntervalMs === 0 ? 0 : 60_000)
  const watchDisk = options.watchDisk ?? pruneIntervalMs > 0
  const diskSyncIntervalMs = options.diskSyncIntervalMs ?? (watchDisk ? 2_000 : 0)
  const runGitHubFetch = options.githubSyncFn ?? (() => fetchGitHubCommitsToday())
  const sseHub = new SseHub(options.keepaliveMs ?? 25_000)

  ensureRulesSeeded()
  pruneExpiredCache()

  let lastGitHubSyncAt = 0
  let githubSyncInFlight = false
  let lastRunsSig = runsStateFingerprint(getCurrentState())

  const broadcastState = (nextState: BirdseyeState): void => {
    lastRunsSig = runsStateFingerprint(nextState)
    sseHub.broadcast('state', nextState)
  }

  const syncFromDiskIfChanged = (): void => {
    if (sseHub.clientCount() === 0)
      return
    const nextState = getCurrentState()
    const nextSig = runsStateFingerprint(nextState)
    if (nextSig !== lastRunsSig)
      broadcastState(nextState)
  }

  const triggerGitHubSync = async (): Promise<boolean> => {
    if (githubSyncInFlight)
      return false
    githubSyncInFlight = true
    try {
      const result = await runGitHubFetch()
      lastGitHubSyncAt = Date.now()
      if (result) {
        broadcastState(getCurrentState())
        return true
      }
      return false
    }
    catch {
      return false
    }
    finally {
      githubSyncInFlight = false
    }
  }

  const triggerPrune = (now = Date.now()): PruneResult => {
    const result = pruneExpiredCache(now)
    if (result.changed) {
      const nextState = getCurrentState(now)
      sseHub.broadcast('prune', nextState)
      broadcastState(nextState)
    }
    return result
  }

  let pruneTimer: ReturnType<typeof setInterval> | null = null
  if (pruneIntervalMs > 0) {
    pruneTimer = setInterval(() => {
      triggerPrune()
    }, pruneIntervalMs)
    if (typeof pruneTimer === 'object' && 'unref' in pruneTimer)
      pruneTimer.unref()
  }

  let diskDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let diskPollTimer: ReturnType<typeof setInterval> | null = null
  let runsWatcher: FSWatcher | null = null
  if (watchDisk) {
    try {
      ensureDir(getRunsDir())
      runsWatcher = watch(getRunsDir(), () => {
        if (diskDebounceTimer)
          clearTimeout(diskDebounceTimer)
        diskDebounceTimer = setTimeout(() => {
          diskDebounceTimer = null
          syncFromDiskIfChanged()
        }, 150)
        if (typeof diskDebounceTimer === 'object' && 'unref' in diskDebounceTimer)
          diskDebounceTimer.unref()
      })
      if (typeof runsWatcher.unref === 'function')
        runsWatcher.unref()
    }
    catch {
      runsWatcher = null
    }
  }
  if (diskSyncIntervalMs > 0) {
    diskPollTimer = setInterval(() => {
      syncFromDiskIfChanged()
    }, diskSyncIntervalMs)
    if (typeof diskPollTimer === 'object' && 'unref' in diskPollTimer)
      diskPollTimer.unref()
  }

  let githubTimer: ReturnType<typeof setInterval> | null = null
  if (githubPollIntervalMs > 0) {
    void triggerGitHubSync()
    githubTimer = setInterval(() => {
      void triggerGitHubSync()
    }, githubPollIntervalMs)
    if (typeof githubTimer === 'object' && 'unref' in githubTimer)
      githubTimer.unref()
  }

  const server: Server<undefined> = Bun.serve({
    hostname: '127.0.0.1',
    port,
    idleTimeout: 255,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url)
      const pathname = url.pathname
      const method = req.method.toUpperCase()

      if (method === 'GET' && pathname === '/') {
        try {
          const rawMode = url.searchParams.get('mode')
          const forcedColorMode: '' | 'light' | 'dark' = rawMode === 'dark'
            ? 'dark'
            : rawMode === 'system'
              ? ''
              : 'light'
          const html = await renderBoardHtml(getCurrentState(), forcedColorMode)
          return new Response(html, {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              ...NO_STORE_HEADERS,
            },
          })
        }
        catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to render wallboard'
          return jsonResponse({ ok: false, error: message }, 500)
        }
      }

      if (method === 'GET' && pathname === '/styles/birdseye.css') {
        if (!existsSync(THEME_CSS_PATH))
          return new Response('Not found', { status: 404 })
        return new Response(readFileSync(THEME_CSS_PATH, 'utf8'), {
          status: 200,
          headers: {
            'Content-Type': 'text/css; charset=utf-8',
            'Cache-Control': 'no-cache',
          },
        })
      }

      if (method === 'GET' && pathname === '/api/health') {
        const state = getCurrentState()
        return jsonResponse({
          ok: true,
          port: server.port,
          cacheBytes: state.cache.bytes,
          active: state.totals.active,
          urgent: state.totals.urgent,
          done: state.totals.done,
          suggestionsReady: state.totals.suggestionsReady,
        })
      }

      if (method === 'GET' && pathname === '/api/state') {
        return jsonResponse(getCurrentState())
      }

      if (method === 'GET' && pathname === '/api/stream') {
        return sseHub.createStreamResponse(getCurrentState(), req.signal)
      }

      if (method === 'POST' && pathname === '/api/report') {
        const body = await parseJsonObject(req)
        if (!body)
          return jsonResponse({ ok: false, error: 'Invalid JSON report payload' }, 400)

        try {
          const { run, event } = applyReport(body as ReportPayload)
          const nextState = getCurrentState()
          broadcastState(nextState)
          if (githubPollIntervalMs > 0 && Date.now() - lastGitHubSyncAt > 20_000)
            void triggerGitHubSync()
          return jsonResponse({
            ok: true,
            run,
            event,
            cache: nextState.cache,
            totals: nextState.totals,
          })
        }
        catch (err) {
          if (err instanceof DirectoryConflictError) {
            return jsonResponse({
              ok: false,
              code: 'DIRECTORY_CONFLICT',
              error: err.message,
              conflict: {
                id: err.existing.id,
                app: err.existing.app,
                dir: err.existing.dir,
                model: err.existing.model,
                lane: err.existing.lane,
                mode: err.existing.mode,
              },
            }, 409)
          }
          const message = err instanceof Error ? err.message : 'Failed to apply report'
          return jsonResponse({ ok: false, error: message }, 400)
        }
      }

      if (method === 'POST' && pathname === '/api/overseer') {
        const body = await parseJsonObject(req)
        if (!body)
          return jsonResponse({ ok: false, error: 'Invalid JSON overseer payload' }, 400)

        const payload = body as unknown as OverseerNotePayload
        if (typeof payload.title !== 'string' || !payload.title.trim())
          return jsonResponse({ ok: false, error: 'Title is required' }, 400)
        if (typeof payload.body !== 'string' || !payload.body.trim())
          return jsonResponse({ ok: false, error: 'Body is required' }, 400)

        const note = addOverseerNote(payload)
        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({ ok: true, note, overseerNotes: nextState.overseerNotes }, 201)
      }

      if (method === 'DELETE' && pathname === '/api/overseer') {
        const rawLevel = url.searchParams.get('level')?.trim()
        const level: OverseerLevel | undefined = rawLevel === 'info' || rawLevel === 'warn' || rawLevel === 'urgent' || rawLevel === 'done'
          ? rawLevel
          : undefined
        const removedCount = clearOverseerNotes(level)
        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({ ok: true, removedCount, overseerNotes: nextState.overseerNotes })
      }

      if (method === 'DELETE' && pathname.startsWith('/api/overseer/')) {
        const noteId = decodeURIComponent(pathname.slice('/api/overseer/'.length)).trim()
        if (!noteId)
          return jsonResponse({ ok: false, error: 'Note ID is required' }, 400)

        const removed = removeOverseerNote(noteId)
        if (!removed)
          return jsonResponse({ ok: false, error: `Overseer note not found: ${noteId}` }, 404)

        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({ ok: true, removed, overseerNotes: nextState.overseerNotes })
      }

      if (method === 'GET' && pathname === '/api/workday') {
        return jsonResponse({ workday: readWorkdayProgress() })
      }

      if (method === 'POST' && pathname === '/api/workday') {
        const body = await parseJsonObject(req)
        if (!body)
          return jsonResponse({ ok: false, error: 'Invalid JSON workday payload' }, 400)

        const payload = body as unknown as WorkdayProgressPayload
        if (!Array.isArray(payload.items) || payload.items.length === 0)
          return jsonResponse({ ok: false, error: 'At least one workday item is required' }, 400)

        try {
          const workday = saveWorkdayProgress(payload)
          const nextState = getCurrentState()
          broadcastState(nextState)
          return jsonResponse({ ok: true, workday }, 201)
        }
        catch (err) {
          const message = err instanceof Error ? err.message : 'Failed to save workday progress'
          return jsonResponse({ ok: false, error: message }, 400)
        }
      }

      if (method === 'DELETE' && pathname === '/api/workday') {
        const removed = clearWorkdayProgress()
        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({ ok: true, removed, workday: null })
      }

      if (method === 'POST' && pathname === '/api/suggest') {
        const body = await parseJsonObject(req)
        if (!body)
          return jsonResponse({ ok: false, error: 'Invalid JSON suggest payload' }, 400)

        const payload = body as unknown as SuggestPayload
        if (typeof payload.summary !== 'string' || !payload.summary.trim())
          return jsonResponse({ ok: false, error: 'Suggestion summary is required' }, 400)
        if (typeof payload.prompt !== 'string' || !payload.prompt.trim())
          return jsonResponse({ ok: false, error: 'Suggestion prompt is required' }, 400)
        if (!payload.runId?.trim() && !payload.app?.trim())
          return jsonResponse({ ok: false, error: 'Either runId or app is required' }, 400)

        const attached = attachSuggestion(payload)
        if (!attached)
          return jsonResponse({ ok: false, error: 'Target agent run not found' }, 404)

        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({ ok: true, run: attached.run, event: attached.event })
      }

      if (method === 'DELETE' && pathname.startsWith('/api/suggest/')) {
        const runId = decodeURIComponent(pathname.slice('/api/suggest/'.length)).trim()
        if (!runId)
          return jsonResponse({ ok: false, error: 'Run ID is required' }, 400)

        const cleared = clearSuggestion(runId)
        if (!cleared)
          return jsonResponse({ ok: false, error: `Agent run not found: ${runId}` }, 404)

        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({ ok: true, run: cleared })
      }

      if (method === 'POST' && pathname === '/api/leave') {
        const body = await parseJsonObject(req)
        if (!body)
          return jsonResponse({ ok: false, error: 'Invalid JSON leave payload' }, 400)

        const { removed, event } = removeRun(body as LeavePayload)
        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({
          ok: true,
          removed,
          event,
          totals: nextState.totals,
        })
      }

      if (method === 'DELETE' && pathname.startsWith('/api/run/')) {
        const runId = decodeURIComponent(pathname.slice('/api/run/'.length)).trim()
        if (!runId)
          return jsonResponse({ ok: false, error: 'Run ID is required' }, 400)

        const { removed, event } = removeRun({ runId })
        if (!removed)
          return jsonResponse({ ok: false, error: `Agent run not found: ${runId}` }, 404)

        const nextState = getCurrentState()
        broadcastState(nextState)
        return jsonResponse({
          ok: true,
          removed,
          event,
          totals: nextState.totals,
        })
      }

      if (method === 'GET' && pathname === '/api/rules') {
        return jsonResponse({ rules: listRules() })
      }

      if (method === 'POST' && pathname === '/api/rules') {
        const body = await parseJsonObject(req)
        if (!body)
          return jsonResponse({ ok: false, error: 'Invalid JSON rule payload' }, 400)

        const payload = body as unknown as CreateRulePayload
        if (typeof payload.text !== 'string' || !payload.text.trim())
          return jsonResponse({ ok: false, error: 'Rule text is required' }, 400)

        const rule = addRule(payload.text, normalizeRuleCategory(payload.category))
        const nextState = getCurrentState()
        sseHub.broadcast('state', nextState)
        return jsonResponse({ ok: true, rule, rules: nextState.rules }, 201)
      }

      if (method === 'DELETE' && pathname.startsWith('/api/rules/')) {
        const id = decodeURIComponent(pathname.slice('/api/rules/'.length)).trim()
        if (!id)
          return jsonResponse({ ok: false, error: 'Rule ID is required' }, 400)

        const removed = removeRule(id)
        if (!removed)
          return jsonResponse({ ok: false, error: `Rule not found: ${id}` }, 404)

        const nextState = getCurrentState()
        sseHub.broadcast('state', nextState)
        return jsonResponse({ ok: true, id, rules: nextState.rules })
      }

      if (method === 'DELETE' && pathname === '/api/cache') {
        const cache = clearDiskCache()
        const nextState = getCurrentState()
        broadcastState(nextState)
        if (githubPollIntervalMs > 0)
          void triggerGitHubSync()
        return jsonResponse({ ok: true, cache })
      }

      return jsonResponse({ ok: false, error: 'Not found' }, 404)
    },
  })

  const boundPort = server.port ?? port
  const boundUrl = `http://127.0.0.1:${boundPort}`

  const stop = (): void => {
    if (pruneTimer) {
      clearInterval(pruneTimer)
      pruneTimer = null
    }
    if (githubTimer) {
      clearInterval(githubTimer)
      githubTimer = null
    }
    if (diskDebounceTimer) {
      clearTimeout(diskDebounceTimer)
      diskDebounceTimer = null
    }
    if (diskPollTimer) {
      clearInterval(diskPollTimer)
      diskPollTimer = null
    }
    if (runsWatcher) {
      runsWatcher.close()
      runsWatcher = null
    }
    sseHub.closeAll()
    server.stop(true)
  }

  return {
    server,
    port: boundPort,
    url: boundUrl,
    sseHub,
    triggerPrune,
    triggerGitHubSync,
    stop,
  }
}
