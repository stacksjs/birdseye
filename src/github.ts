import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteFile, getGitHubCommitsFile, getGitHubLogin } from './paths'
import type { GitHubCommitsSnapshot } from './types'

const GITHUB_GRAPHQL_URL = 'https://api.github.com/graphql'
const GITHUB_FETCH_TIMEOUT_MS = 4500

const DAILY_COMMITS_QUERY = `
query($login: String!, $from: DateTime!, $to: DateTime!) {
  user(login: $login) {
    contributionsCollection(from: $from, to: $to) {
      totalCommitContributions
      restrictedContributionsCount
      commitContributionsByRepository(maxRepositories: 100) {
        repository {
          name
          nameWithOwner
        }
        contributions {
          totalCount
        }
      }
    }
  }
}`

export function formatLocalDateKey(now = Date.now()): string {
  const d = new Date(now)
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function localDayBoundsIso(now = Date.now()): { dateKey: string, from: string, to: string } {
  const d = new Date(now)
  const dateKey = formatLocalDateKey(now)
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMin)
  const hh = String(Math.floor(absMin / 60)).padStart(2, '0')
  const mm = String(absMin % 60).padStart(2, '0')
  const tz = `${sign}${hh}:${mm}`
  return {
    dateKey,
    from: `${dateKey}T00:00:00${tz}`,
    to: `${dateKey}T23:59:59${tz}`,
  }
}

export function resolveGitHubToken(login = getGitHubLogin()): string | null {
  const envToken = process.env.BIRDSEYE_GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim()
  if (envToken)
    return envToken

  const candidates = [
    ['gh', 'auth', 'token', '--user', login],
    ['gh', 'auth', 'token'],
  ]
  for (const cmd of candidates) {
    try {
      const proc = Bun.spawnSync(cmd, {
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (proc.exitCode === 0) {
        const token = proc.stdout.toString().trim()
        if (token)
          return token
      }
    }
    catch {
      // gh CLI unavailable
    }
  }
  return null
}

interface GraphQLCommitsResponse {
  data?: {
    user?: {
      contributionsCollection?: {
        totalCommitContributions?: number
        restrictedContributionsCount?: number
        commitContributionsByRepository?: Array<{
          repository?: {
            name?: string
            nameWithOwner?: string
          }
          contributions?: {
            totalCount?: number
          }
        }>
      }
    }
  }
}

export function parseGitHubCommitsResponse(
  payload: GraphQLCommitsResponse,
  login: string,
  dateKey: string,
  now = Date.now(),
): GitHubCommitsSnapshot | null {
  const collection = payload?.data?.user?.contributionsCollection
  if (!collection || typeof collection.totalCommitContributions !== 'number')
    return null

  const restricted = typeof collection.restrictedContributionsCount === 'number'
    ? Math.max(0, collection.restrictedContributionsCount)
    : 0
  const totalCommits = Math.max(0, Math.floor(collection.totalCommitContributions) + Math.floor(restricted))

  const byRepo: Record<string, number> = {}
  const byRepoFullName: Record<string, string> = {}
  for (const entry of collection.commitContributionsByRepository ?? []) {
    const repoName = entry?.repository?.name?.trim().toLowerCase()
    const fullName = entry?.repository?.nameWithOwner?.trim()
    const count = entry?.contributions?.totalCount
    if (repoName && typeof count === 'number' && count > 0) {
      byRepo[repoName] = Math.max(byRepo[repoName] ?? 0, Math.floor(count))
      if (fullName)
        byRepoFullName[repoName] = fullName
    }
  }

  return {
    login,
    date: dateKey,
    totalCommits,
    byRepo,
    ...(Object.keys(byRepoFullName).length > 0 ? { byRepoFullName } : {}),
    fetchedAt: now,
  }
}

export function readGitHubCommitsSnapshot(now = Date.now()): GitHubCommitsSnapshot | null {
  const filePath = getGitHubCommitsFile()
  if (!existsSync(filePath))
    return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<GitHubCommitsSnapshot>
    if (
      parsed
      && parsed.date === formatLocalDateKey(now)
      && typeof parsed.totalCommits === 'number'
      && typeof parsed.login === 'string'
      && parsed.byRepo
      && typeof parsed.byRepo === 'object'
    ) {
      return parsed as GitHubCommitsSnapshot
    }
  }
  catch {
    // Ignore corrupt snapshot
  }
  return null
}

export function writeGitHubCommitsSnapshot(snapshot: GitHubCommitsSnapshot): void {
  atomicWriteFile(getGitHubCommitsFile(), JSON.stringify(snapshot, null, 2))
}

export async function fetchGitHubCommitsToday(options: {
  login?: string
  token?: string | null
  now?: number
  fetchImpl?: typeof fetch
} = {}): Promise<GitHubCommitsSnapshot | null> {
  if (process.env.BIRDSEYE_DISABLE_GITHUB === '1')
    return null

  const login = options.login?.trim() || getGitHubLogin()
  const token = options.token !== undefined ? options.token : resolveGitHubToken(login)
  if (!token)
    return null

  const now = options.now ?? Date.now()
  const { dateKey, from, to } = localDayBoundsIso(now)
  const doFetch = options.fetchImpl ?? fetch

  try {
    const res = await doFetch(GITHUB_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'stacksjs-birdseye',
      },
      body: JSON.stringify({
        query: DAILY_COMMITS_QUERY,
        variables: { login, from, to },
      }),
      signal: AbortSignal.timeout(GITHUB_FETCH_TIMEOUT_MS),
    })

    if (!res.ok)
      return null

    const body = await res.json() as GraphQLCommitsResponse
    const snapshot = parseGitHubCommitsResponse(body, login, dateKey, now)
    if (!snapshot)
      return null

    writeGitHubCommitsSnapshot(snapshot)
    return snapshot
  }
  catch {
    return null
  }
}
