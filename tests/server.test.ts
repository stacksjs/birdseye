import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applyReport, resetPruneMeta } from '../src/cache'
import { formatLocalDateKey, writeGitHubCommitsSnapshot } from '../src/github'
import { createBirdseyeServer, type BirdseyeServerHandle } from '../src/server'

let tempRoot = ''
let serverHandle: BirdseyeServerHandle | null = null

const origCacheEnv = process.env.BIRDSEYE_CACHE_DIR
const origConfigEnv = process.env.BIRDSEYE_CONFIG_DIR

interface SseEventRecord {
  event: string
  data: string
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (events: SseEventRecord[], raw: string) => boolean,
  timeoutMs = 3000,
): Promise<{ events: SseEventRecord[], raw: string }> {
  const decoder = new TextDecoder()
  let buffer = ''
  let raw = ''
  const events: SseEventRecord[] = []
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now())
    const chunkPromise = reader.read()
    const timeoutPromise = new Promise<{ done: true, value: undefined }>(resolve =>
      setTimeout(() => resolve({ done: true, value: undefined }), remaining),
    )
    const { done, value } = await Promise.race([chunkPromise, timeoutPromise])
    if (done || !value)
      break
    const text = decoder.decode(value, { stream: true })
    raw += text
    buffer += text

    while (buffer.includes('\n\n')) {
      const idx = buffer.indexOf('\n\n')
      const block = buffer.slice(0, idx)
      buffer = buffer.slice(idx + 2)
      if (!block.trim() || block.startsWith(':'))
        continue
      let eventName = 'message'
      const dataLines: string[] = []
      for (const line of block.split('\n')) {
        if (line.startsWith('event:'))
          eventName = line.slice(6).trim()
        else if (line.startsWith('data:'))
          dataLines.push(line.slice(5).trim())
      }
      events.push({ event: eventName, data: dataLines.join('\n') })
    }

    if (predicate(events, raw))
      return { events, raw }
  }

  return { events, raw }
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'birdseye-server-test-'))
  process.env.BIRDSEYE_CACHE_DIR = join(tempRoot, 'cache')
  process.env.BIRDSEYE_CONFIG_DIR = join(tempRoot, 'config')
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
  if (tempRoot && existsSync(tempRoot))
    rmSync(tempRoot, { recursive: true, force: true })
})

describe('Birdseye HTTP API endpoints and Cache-Control headers', () => {
  it('serves health, state, report, overseer, rules, and cache endpoints cleanly', async () => {
    serverHandle = createBirdseyeServer({ port: 0, pruneIntervalMs: 0, keepaliveMs: 0 })

    // Health
    const healthRes = await fetch(`${serverHandle.url}/api/health`)
    expect(healthRes.status).toBe(200)
    expect(healthRes.headers.get('cache-control')).toBe('private, no-store')
    const health = await healthRes.json()
    expect(health.ok).toBe(true)
    expect(health.port).toBe(serverHandle.port)
    expect(health.active).toBe(0)

    // Invalid JSON rejected
    const badReport = await fetch(`${serverHandle.url}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    })
    expect(badReport.status).toBe(400)

    // Valid report
    const reportRes = await fetch(`${serverHandle.url}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'srv-test-run',
        lane: 'active',
        mode: 'coding',
        modeDetail: 'src/server.ts',
        app: 'birdseye',
        dir: '~/Documents/Projects/birdseye',
        model: 'Antigravity Neon',
        done: 'Added API routes',
        next: 'Verify SSE stream',
        commitsToday: 4,
        authorOk: true,
      }),
    })
    expect(reportRes.status).toBe(200)
    const reportData = await reportRes.json()
    expect(reportData.ok).toBe(true)
    expect(reportData.run.lane).toBe('active')

    // Second agent attempting to report in the exact same directory is rejected with HTTP 409 Conflict
    const conflictRes = await fetch(`${serverHandle.url}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'srv-second-agent',
        lane: 'bg',
        mode: 'coding',
        app: 'birdseye',
        dir: '~/Documents/Projects/birdseye',
        model: 'Claude Opus',
        done: 'Attempted second agent',
        next: 'Should be blocked',
      }),
    })
    expect(conflictRes.status).toBe(409)
    const conflictData = await conflictRes.json()
    expect(conflictData.ok).toBe(false)
    expect(conflictData.code).toBe('DIRECTORY_CONFLICT')
    expect(conflictData.conflict.id).toBe('srv-test-run')

    // Overseer note validation + creation
    const badNote = await fetch(`${serverHandle.url}/api/overseer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '' }),
    })
    expect(badNote.status).toBe(400)

    const noteRes = await fetch(`${serverHandle.url}/api/overseer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        level: 'urgent',
        author: 'Antigravity Neon',
        title: 'Resolved alert',
        body: 'To be dismissed.',
      }),
    })
    expect(noteRes.status).toBe(201)
    const urgentNoteId = (await noteRes.json()).note.id

    const delNoteRes = await fetch(`${serverHandle.url}/api/overseer/${encodeURIComponent(urgentNoteId)}`, {
      method: 'DELETE',
    })
    expect(delNoteRes.status).toBe(200)
    expect((await delNoteRes.json()).overseerNotes.length).toBe(0)

    const delMissingNote = await fetch(`${serverHandle.url}/api/overseer/missing-note-id`, {
      method: 'DELETE',
    })
    expect(delMissingNote.status).toBe(404)

    const keepNoteRes = await fetch(`${serverHandle.url}/api/overseer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        level: 'info',
        author: 'Antigravity Neon',
        title: 'Fleet check',
        body: 'All workers green.',
      }),
    })
    expect(keepNoteRes.status).toBe(201)

    // Overseer AI suggestion attachment + clearing
    const badSuggest = await fetch(`${serverHandle.url}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: 'srv-test-run', summary: '' }),
    })
    expect(badSuggest.status).toBe(400)

    const missingSuggest = await fetch(`${serverHandle.url}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: 'does-not-exist', summary: 'Next task', prompt: '/report bg\nDo next.' }),
    })
    expect(missingSuggest.status).toBe(404)

    const suggestRes = await fetch(`${serverHandle.url}/api/suggest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'srv-test-run',
        author: 'Antigravity Neon',
        summary: 'Ship SSE retry tests',
        prompt: '/report active\nAdd reconnect backoff tests.',
      }),
    })
    expect(suggestRes.status).toBe(200)
    const suggested = await suggestRes.json()
    expect(suggested.run.suggestion.summary).toBe('Ship SSE retry tests')

    const clearSuggestRes = await fetch(`${serverHandle.url}/api/suggest/srv-test-run`, { method: 'DELETE' })
    expect(clearSuggestRes.status).toBe(200)
    expect((await clearSuggestRes.json()).run.suggestion).toBeNull()

    // Workday progress endpoints (POST, GET, DELETE)
    const workdayPost = await fetch(`${serverHandle.url}/api/workday`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        headline: 'Combined workday milestones',
        overview: 'Shipped across 2 repos.',
        author: 'Antigravity Neon',
        items: [
          { app: 'postline', summary: 'Verified LinkedIn OAuth', status: 'shipped', detail: '6 commits' },
          { app: 'birdseye', summary: 'Added Workday Progress modal', status: 'shipped' },
        ],
      }),
    })
    expect(workdayPost.status).toBe(201)
    const workdaySaved = await workdayPost.json()
    expect(workdaySaved.workday.items.length).toBe(2)

    const workdayGet = await fetch(`${serverHandle.url}/api/workday`)
    expect(workdayGet.status).toBe(200)
    expect((await workdayGet.json()).workday.headline).toBe('Combined workday milestones')

    const stateWithWorkday = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(stateWithWorkday.workday.items.length).toBe(2)

    const workdayDel = await fetch(`${serverHandle.url}/api/workday`, { method: 'DELETE' })
    expect(workdayDel.status).toBe(200)
    expect((await workdayDel.json()).workday).toBeNull()

    // Leave removes card from runs while keeping commitsToday = 4 intact
    const leaveRes = await fetch(`${serverHandle.url}/api/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: 'srv-test-run' }),
    })
    expect(leaveRes.status).toBe(200)
    const leaveData = await leaveRes.json()
    expect(leaveData.removed.id).toBe('srv-test-run')
    expect(leaveData.totals.commitsToday).toBe(4)

    const stateAfterLeave = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(stateAfterLeave.runs.length).toBe(0)
    expect(stateAfterLeave.totals.commitsToday).toBe(4)

    // Re-report so remaining assertions below have 1 active card as expected
    await fetch(`${serverHandle.url}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'srv-test-run',
        lane: 'active',
        mode: 'coding',
        modeDetail: 'src/server.ts',
        app: 'birdseye',
        dir: '~/Documents/Projects/birdseye',
        model: 'Antigravity Neon',
        done: 'Added API routes',
        next: 'Verify SSE stream',
        commitsToday: 4,
        authorOk: true,
      }),
    })

    // Rules list, create, delete, and 404
    const rulesRes = await fetch(`${serverHandle.url}/api/rules`)
    expect(rulesRes.status).toBe(200)
    expect(rulesRes.headers.get('cache-control')).toBe('private, no-store')
    const initialRules = await rulesRes.json()
    expect(initialRules.rules.length).toBeGreaterThanOrEqual(5)

    const createRuleRes = await fetch(`${serverHandle.url}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Keep commits focused', category: 'commits' }),
    })
    expect(createRuleRes.status).toBe(201)
    const createdRule = (await createRuleRes.json()).rule

    const delRuleRes = await fetch(`${serverHandle.url}/api/rules/${encodeURIComponent(createdRule.id)}`, {
      method: 'DELETE',
    })
    expect(delRuleRes.status).toBe(200)

    const delMissing = await fetch(`${serverHandle.url}/api/rules/missing-rule-id`, {
      method: 'DELETE',
    })
    expect(delMissing.status).toBe(404)

    // State snapshot check
    const stateRes = await fetch(`${serverHandle.url}/api/state`)
    expect(stateRes.status).toBe(200)
    expect(stateRes.headers.get('cache-control')).toBe('private, no-store')
    const state = await stateRes.json()
    expect(state.runs.length).toBe(1)
    expect(state.overseerNotes.length).toBe(1)
    expect(state.cache.bytes).toBeGreaterThan(0)

    // Delete cache wipes runs and notes but preserves standing rules
    const cleanRes = await fetch(`${serverHandle.url}/api/cache`, { method: 'DELETE' })
    expect(cleanRes.status).toBe(200)
    const afterClean = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(afterClean.runs.length).toBe(0)
    expect(afterClean.overseerNotes.length).toBe(0)
    expect(afterClean.rules.length).toBeGreaterThanOrEqual(5)
  })

  it('broadcasts synced GitHub commit totals over SSE when triggerGitHubSync succeeds', async () => {
    serverHandle = createBirdseyeServer({
      port: 0,
      pruneIntervalMs: 0,
      keepaliveMs: 0,
      githubSyncFn: async () => {
        const snapshot = {
          login: 'glennmichael123',
          date: formatLocalDateKey(),
          totalCommits: 85,
          byRepo: { birdseye: 27, stacks: 12 },
          byRepoFullName: { birdseye: 'stacksjs/birdseye', stacks: 'stacksjs/stacks' },
          fetchedAt: Date.now(),
        }
        writeGitHubCommitsSnapshot(snapshot)
        return snapshot
      },
    })

    const synced = await serverHandle.triggerGitHubSync()
    expect(synced).toBe(true)

    const state = await (await fetch(`${serverHandle.url}/api/state`)).json()
    expect(state.totals.commitsToday).toBe(85)
    expect(state.totals.commitsSource).toBe('github')
    expect(state.totals.githubLogin).toBe('glennmichael123')
    expect(state.commitsByRepo).toEqual([
      { repo: 'birdseye', fullName: 'stacksjs/birdseye', commits: 27 },
      { repo: 'stacks', fullName: 'stacksjs/stacks', commits: 12 },
    ])
  })
})

describe('Birdseye realtime SSE stream', () => {
  it('broadcasts live state updates on report, note, rule mutation, prune, and keepalive ping', async () => {
    serverHandle = createBirdseyeServer({ port: 0, pruneIntervalMs: 0, keepaliveMs: 80 })
    const abortController = new AbortController()

    const streamRes = await fetch(`${serverHandle.url}/api/stream`, {
      signal: abortController.signal,
    })
    expect(streamRes.status).toBe(200)
    expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
    expect(streamRes.headers.get('cache-control')).toContain('private, no-store')
    expect(streamRes.body).not.toBeNull()

    const reader = streamRes.body!.getReader()

    // 1. Initial state frame arrives immediately on connect
    const initial = await readSseUntil(reader, events => events.length >= 1)
    expect(initial.events[0]?.event).toBe('state')
    expect(JSON.parse(initial.events[0]!.data).runs.length).toBe(0)

    // 2. Posting a report broadcasts a live state event
    await fetch(`${serverHandle.url}/api/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        runId: 'sse-card-1',
        lane: 'bg',
        mode: 'cli',
        modeDetail: 'bun test',
        app: 'stx',
        model: 'Claude Opus',
        done: 'Built compiler',
        next: 'Verify tests',
      }),
    })

    const afterReport = await readSseUntil(reader, events => events.length >= 1)
    expect(afterReport.events[0]?.event).toBe('state')
    const reportState = JSON.parse(afterReport.events[0]!.data)
    expect(reportState.runs.length).toBe(1)
    expect(reportState.runs[0].id).toBe('sse-card-1')

    // 3. Posting a note and adding a rule both broadcast live state
    await fetch(`${serverHandle.url}/api/overseer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        level: 'urgent',
        author: 'Overseer',
        title: 'Check auth',
        body: 'Needs review soon.',
      }),
    })
    const afterNote = await readSseUntil(reader, events => events.length >= 1)
    expect(JSON.parse(afterNote.events[0]!.data).overseerNotes.length).toBe(1)

    await fetch(`${serverHandle.url}/api/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Broadcast rules live', category: 'workflow' }),
    })
    const afterRule = await readSseUntil(reader, events => events.length >= 1)
    expect(JSON.parse(afterRule.events[0]!.data).rules.some((r: { text: string }) => r.text === 'Broadcast rules live')).toBe(true)

    // 4. Triggering prune past 8h emits prune + state events, trims expired events/notes, and keeps active cards persisted until /unreport
    const futureMs = Date.now() + 9 * 60 * 60 * 1000
    const pruneResult = serverHandle.triggerPrune(futureMs)
    expect(pruneResult.prunedRuns).toBe(0)
    expect(pruneResult.prunedNotes).toBe(1)

    const afterPrune = await readSseUntil(
      reader,
      (events, raw) => events.some(e => e.event === 'prune') && raw.includes(': ping'),
    )
    expect(afterPrune.events.some(e => e.event === 'prune')).toBe(true)
    expect(afterPrune.raw).toContain(': ping')
    const prunedPayload = JSON.parse(afterPrune.events.find(e => e.event === 'prune')!.data)
    expect(prunedPayload.runs.length).toBe(1)
    expect(prunedPayload.overseerNotes.length).toBe(0)

    abortController.abort()
    await reader.cancel().catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(serverHandle.sseHub.clientCount()).toBe(0)
  })

  it('broadcasts SSE state automatically when a card is persisted directly to disk', async () => {
    serverHandle = createBirdseyeServer({
      port: 0,
      pruneIntervalMs: 0,
      keepaliveMs: 0,
      watchDisk: true,
      diskSyncIntervalMs: 80,
    })

    const abortController = new AbortController()
    const streamRes = await fetch(`${serverHandle.url}/api/stream`, {
      signal: abortController.signal,
    })
    expect(streamRes.status).toBe(200)
    const reader = streamRes.body!.getReader()

    const initial = await readSseUntil(reader, events => events.length >= 1)
    expect(JSON.parse(initial.events[0]!.data).runs.length).toBe(0)

    // Simulate CLI local-disk fallback write bypassing HTTP POST
    applyReport({
      lane: 'semibg',
      mode: 'done',
      app: 'craft',
      dir: '~/Documents/Projects/craft',
      model: 'Antigravity Neon',
      done: 'Persisted offline during restart',
      next: 'Waiting for next prompt',
    })

    const afterDiskWrite = await readSseUntil(
      reader,
      events => events.some(e => e.event === 'state' && JSON.parse(e.data).runs.some((r: { app: string }) => r.app === 'craft')),
      3000,
    )
    const statePayload = JSON.parse(afterDiskWrite.events[afterDiskWrite.events.length - 1]!.data)
    expect(statePayload.runs.some((r: { app: string, lane: string }) => r.app === 'craft' && r.lane === 'done')).toBe(true)

    abortController.abort()
    await reader.cancel().catch(() => {})
  })
})
