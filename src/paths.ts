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

export function computeRunKey(app: string, dir: string, model: string): string {
  const appSlug = sanitizeSlug(app, 'agent').slice(0, 40)
  const hash = createHash('sha256')
    .update(`${dir}|${model}`)
    .digest('hex')
    .slice(0, 8)
  return `${appSlug}-${hash}`
}
