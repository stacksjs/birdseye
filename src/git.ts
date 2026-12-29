import { existsSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { shortenHomePath } from './paths'

export const EXPECTED_GIT_NAME = 'glennmichael123'
export const EXPECTED_GIT_EMAIL = 'gtorregosa@gmail.com'

export interface GitWorkspaceInfo {
  isRepo: boolean
  app: string
  dir: string
  branch?: string
  commitsToday: number
  authorOk: boolean
  authorIssues: string[]
}

function findGitRoot(startDir: string): string | null {
  let current = resolve(startDir)
  while (true) {
    if (existsSync(join(current, '.git')))
      return current
    const parent = dirname(current)
    if (parent === current)
      return null
    current = parent
  }
}

function runGit(args: string[], cwd: string): { ok: boolean, stdout: string } {
  try {
    const proc = Bun.spawnSync(['git', ...args], {
      cwd,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return {
      ok: proc.exitCode === 0,
      stdout: proc.stdout.toString().trim(),
    }
  }
  catch {
    return { ok: false, stdout: '' }
  }
}

export function extractRepoNameFromRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed)
    return null
  const normalized = trimmed.replace(/\/+$/, '').replace(/\.git$/i, '')
  const slashIdx = normalized.lastIndexOf('/')
  const colonIdx = normalized.lastIndexOf(':')
  const splitIdx = Math.max(slashIdx, colonIdx)
  const name = splitIdx >= 0 ? normalized.slice(splitIdx + 1) : normalized
  return name.trim() || null
}

function localMidnightIso(now = new Date()): string {
  const year = now.getFullYear()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${year}-${month}-${day} 00:00:00`
}

interface ParsedCommit {
  hash: string
  authorName: string
  authorEmail: string
  committerName: string
  committerEmail: string
  body: string
}

function parseCommitLog(raw: string): ParsedCommit[] {
  if (!raw.trim())
    return []
  const commits: ParsedCommit[] = []
  for (const record of raw.split('\x1E')) {
    const trimmed = record.trim()
    if (!trimmed)
      continue
    const parts = trimmed.split('\x1F')
    if (parts.length < 5)
      continue
    commits.push({
      hash: parts[0] ?? '',
      authorName: parts[1] ?? '',
      authorEmail: parts[2] ?? '',
      committerName: parts[3] ?? '',
      committerEmail: parts[4] ?? '',
      body: parts.slice(5).join('\x1F'),
    })
  }
  return commits
}

function checkCommitIdentities(commits: ParsedCommit[]): { ok: boolean, issues: string[] } {
  const issues: string[] = []
  for (const commit of commits) {
    if (
      commit.authorName !== EXPECTED_GIT_NAME
      || commit.authorEmail !== EXPECTED_GIT_EMAIL
      || commit.committerName !== EXPECTED_GIT_NAME
      || commit.committerEmail !== EXPECTED_GIT_EMAIL
    ) {
      issues.push(`${commit.hash}: ${commit.authorName} <${commit.authorEmail}> | ${commit.committerName} <${commit.committerEmail}>`)
    }
    if (/co-authored-by:/i.test(commit.body)) {
      issues.push(`${commit.hash}: contains Co-Authored-By trailer`)
    }
  }
  return { ok: issues.length === 0, issues }
}

export function inspectGitWorkspace(cwd = process.cwd(), now = new Date()): GitWorkspaceInfo {
  const gitRoot = findGitRoot(cwd)
  const effectiveDir = gitRoot ?? cwd
  const dir = shortenHomePath(effectiveDir)
  const fallbackApp = basename(effectiveDir.replace(/\/+$/, '')) || 'workspace'

  if (!gitRoot) {
    return {
      isRepo: false,
      app: fallbackApp,
      dir,
      commitsToday: 0,
      authorOk: true,
      authorIssues: [],
    }
  }

  const branchRes = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], effectiveDir)
  if (!branchRes.ok) {
    return {
      isRepo: false,
      app: fallbackApp,
      dir,
      commitsToday: 0,
      authorOk: true,
      authorIssues: [],
    }
  }

  const remote = runGit(['remote', 'get-url', 'origin'], effectiveDir)
  const app = (remote.ok && extractRepoNameFromRemote(remote.stdout)) || fallbackApp
  const branch = branchRes.stdout && branchRes.stdout !== 'HEAD' ? branchRes.stdout : undefined

  const since = localMidnightIso(now)
  const todayRes = runGit(
    ['log', `--since=${since}`, '--format=%h%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'],
    effectiveDir,
  )
  const todayCommits = todayRes.ok ? parseCommitLog(todayRes.stdout) : []
  const glennToday = todayCommits.filter(commit =>
    /glenn/i.test(commit.authorName) || /gtorregosa/i.test(commit.authorEmail),
  )
  const commitsToday = glennToday.length

  // Check unpushed commits against origin/main if present; otherwise verify today's commits
  const hasOriginMain = runGit(['rev-parse', '--verify', 'origin/main'], effectiveDir).ok
  let commitsToVerify: ParsedCommit[] = []
  if (hasOriginMain) {
    const unpushed = runGit(
      ['log', 'origin/main..HEAD', '--format=%h%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e'],
      effectiveDir,
    )
    commitsToVerify = unpushed.ok ? parseCommitLog(unpushed.stdout) : []
  }
  else {
    commitsToVerify = todayCommits
  }

  const verified = checkCommitIdentities(commitsToVerify)

  return {
    isRepo: true,
    app,
    dir,
    ...(branch ? { branch } : {}),
    commitsToday,
    authorOk: verified.ok,
    authorIssues: verified.issues,
  }
}
