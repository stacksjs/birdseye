import { createHash } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const DEFAULT_PORT = 4199
export const DEFAULT_TTL_MINUTES = 480

export function getCacheDir(): string {
  const override = process.env.BIRDSEYE_CACHE_DIR?.trim()
  if (override)
    return resolve(override)
  return join(homedir(), '.cache', 'birdseye')
}

export function getRunsDir(): string {
  return join(getCacheDir(), 'runs')
}

export function getEventsFile(): string {
  return join(getCacheDir(), 'events.ndjson')
}

export function getOverseerFile(): string {
  return join(getCacheDir(), 'overseer.json')
}

export function getWorkdayFile(): string {
  return join(getCacheDir(), 'workday.json')
}

export function getThrottleFile(): string {
  return join(getCacheDir(), 'throttle.json')
}

export function getCommitsLedgerFile(): string {
  return join(getCacheDir(), 'commits-today.json')
}

export function getGitHubCommitsFile(): string {
  return join(getCacheDir(), 'github-commits.json')
}

export function getGitHubLogin(): string {
  return process.env.BIRDSEYE_GITHUB_USER?.trim() || 'glennmichael123'
}

export function getServerLogFile(): string {
  return join(getCacheDir(), 'server.log')
}

export function getConfigDir(): string {
  const override = process.env.BIRDSEYE_CONFIG_DIR?.trim()
  if (override)
    return resolve(override)
  return join(homedir(), '.config', 'birdseye')
}

export function getRulesFile(): string {
  return join(getConfigDir(), 'rules.json')
}

export function getPort(explicitPort?: number): number {
  if (typeof explicitPort === 'number' && Number.isInteger(explicitPort) && explicitPort >= 0 && explicitPort <= 65535)
    return explicitPort
  const raw = process.env.BIRDSEYE_PORT?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535)
      return parsed
  }
  return DEFAULT_PORT
}

export function getTtlMinutes(): number {
  const raw = process.env.BIRDSEYE_TTL_MINUTES?.trim()
  if (raw) {
    const parsed = Number.parseFloat(raw)
    if (Number.isFinite(parsed) && parsed > 0)
      return parsed
  }
  return DEFAULT_TTL_MINUTES
}

export function getTtlMs(): number {
  return Math.max(1, Math.round(getTtlMinutes() * 60 * 1000))
}

export function shortenHomePath(rawPath: string): string {
  const home = homedir()
  if (!rawPath)
    return '~'
  if (rawPath === home)
    return '~'
  if (rawPath.startsWith(`${home}/`))
    return `~/${rawPath.slice(home.length + 1)}`
  return rawPath
}

export function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true })
}

export function atomicWriteFile(targetPath: string, content: string): void {
  ensureDir(dirname(targetPath))
  const suffix = `${process.pid}.${Math.random().toString(36).slice(2, 10)}`
  const tmpPath = `${targetPath}.${suffix}.tmp`
  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, targetPath)
}

export function sanitizeSlug(raw: string, fallback = 'run'): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 80)
  return cleaned || fallback
}

export type AgentSessionSource = 'explicit' | 'antigravity' | 'agent-env' | 'terminal'

export interface DetectedAgentSession {
  source: AgentSessionSource
  sessionId: string
  envKey?: string
}

export const AGENT_RUNTIME_ENV_KEYS = [
  'BIRDSEYE_AGENT_ID',
  'BIRDSEYE_SESSION_ID',
  'CLAUDE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ID',
  'ANTHROPIC_SESSION_ID',
  'CODEX_THREAD_ID',
  'CODEX_SESSION_ID',
  'CURSOR_SESSION_ID',
  'OPENCODE_SESSION_ID',
  'WINDSURF_SESSION_ID',
  'ZED_SESSION_ID',
] as const

export const TERMINAL_SESSION_ENV_KEYS = [
  'TERM_SESSION_ID',
  'ITERM_SESSION_ID',
  'TMUX_PANE',
  'KITTY_WINDOW_ID',
  'WEZTERM_PANE',
  'WT_SESSION',
] as const

export const ALL_SESSION_ENV_KEYS = [
  'BIRDSEYE_RUN_ID',
  'ANTIGRAVITY_SOURCE_METADATA',
  ...AGENT_RUNTIME_ENV_KEYS,
  ...TERMINAL_SESSION_ENV_KEYS,
] as const

function extractAntigravityConversationId(rawMetadata: string): string | null {
  try {
    const parsed = JSON.parse(rawMetadata) as {
      tool?: { conversationId?: unknown }
      conversationId?: unknown
      rootConversationId?: unknown
    }
    const candidates = [
      parsed?.tool?.conversationId,
      parsed?.conversationId,
      parsed?.rootConversationId,
    ]
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim())
        return candidate.trim()
    }
  }
  catch {
    // Ignore malformed metadata JSON
  }
  return null
}

export function detectAgentSessionId(env: NodeJS.ProcessEnv = process.env): DetectedAgentSession | null {
  const explicitEnv = env.BIRDSEYE_RUN_ID?.trim()
  if (explicitEnv)
    return { source: 'explicit', sessionId: explicitEnv, envKey: 'BIRDSEYE_RUN_ID' }

  const antigravityMeta = env.ANTIGRAVITY_SOURCE_METADATA?.trim()
  if (antigravityMeta) {
    const conversationId = extractAntigravityConversationId(antigravityMeta)
    if (conversationId)
      return { source: 'antigravity', sessionId: conversationId, envKey: 'ANTIGRAVITY_SOURCE_METADATA' }
  }

  for (const key of AGENT_RUNTIME_ENV_KEYS) {
    const val = env[key]?.trim()
    if (val)
      return { source: 'agent-env', sessionId: val, envKey: key }
  }

  for (const key of TERMINAL_SESSION_ENV_KEYS) {
    const val = env[key]?.trim()
    if (val)
      return { source: 'terminal', sessionId: val, envKey: key }
  }

  return null
}

export function computeAgentRunKey(detected: DetectedAgentSession): string {
  if (detected.source === 'explicit')
    return sanitizeSlug(detected.sessionId)

  if (detected.source === 'antigravity') {
    const trimmed = detected.sessionId.trim()
    if (/^[0-9a-f-]+$/i.test(trimmed)) {
      const hexOnly = trimmed.replace(/-/g, '').toLowerCase()
      if (hexOnly.length >= 12)
        return `agent-${hexOnly.slice(0, 12)}`
    }
  }

  const hash = createHash('sha256')
    .update(`${detected.source}|${detected.sessionId}`)
    .digest('hex')
    .slice(0, 12)
  return `agent-${hash}`
}

export function computeRunKey(app: string, dir: string, model: string): string {
  const appSlug = sanitizeSlug(app, 'agent').slice(0, 40)
  const hash = createHash('sha256')
    .update(`${dir}|${model}`)
    .digest('hex')
    .slice(0, 8)
  return `${appSlug}-${hash}`
}
