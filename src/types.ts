export type BaseLane = 'bg' | 'semibg' | 'active'
export type DisplayLane = BaseLane | 'urgent' | 'done'
export type WorkMode = 'coding' | 'cli' | 'question' | 'done'
export type TaskOrigin = 'chris' | 'self'
export type OverseerLevel = 'info' | 'warn' | 'urgent' | 'done'
export type WorkdayItemStatus = 'shipped' | 'in-progress' | 'blocked'
export type RuleCategory = 'git' | 'commits' | 'stack' | 'workflow' | 'general'

export interface OverseerSuggestion {
  /** Short 1-line summary shown as "AI suggestion: <summary>" */
  summary: string
  /** Complete ready-to-paste prompt for the user to drop into the agent chat */
  prompt: string
  /** Overseer model/author label */
  author: string
  /** Epoch ms when the suggestion was attached */
  updatedAt: number
}

export interface AgentRun {
  /** Stable per-agent key: explicit runId, session-scoped `agent-<12-hex>`, or legacy `<appSlug>-<shortHash>` */
  id: string
  /** Current visual lane on the board */
  lane: DisplayLane
  /** Original lane assigned by /report bg|semibg|active; restored after a question is answered */
  homeLane: BaseLane
  /** Current busy/idle activity state */
  mode: WorkMode
  /** Short detail beside the mode icon (e.g. "router/middleware", "bun test + build", "Waiting on your reply") */
  modeDetail: string
  /** Repo or app name (e.g. "postline", "mapshq", "stacks") */
  app: string
  /** Shortened directory path (e.g. "~/Documents/Projects/postline") */
  dir: string
  /** Git branch if inside a repo */
  branch?: string
  /** Reporting model label (e.g. "Claude Opus", "Antigravity Neon", "Codex", "Gemini Flash") */
  model: string
  /** Who initiated the priority */
  origin: TaskOrigin
  /** Optional display badge (e.g. "Chris P1", "Chris HQ", "Self") */
  originLabel: string
  /** Standard 3-row turn report */
  done: string
  next: string
  blocking: string | null
  /** Optional ready-to-paste next prompt queued by /oversee (shown on card until agent resumes) */
  suggestion?: OverseerSuggestion | null
  /** Auto-detected or supplied git commit count today for this repo */
  commitsToday: number
  /** Verified git identity (true when commits match glennmichael123 <gtorregosa@gmail.com>) */
  authorOk: boolean
  /** Epoch milliseconds for fast TTL math */
  startedAt: number
  updatedAt: number
}

export interface IngestEvent {
  id: string
  ts: number
  lane: DisplayLane
  mode: WorkMode
  app: string
  model: string
  summary: string
}

export interface OverseerNote {
  id: string
  ts: number
  level: OverseerLevel
  author: string
  title: string
  body: string
  /** Optional linked agent run ID so urgent notes auto-clear when that run resolves */
  runId?: string
  /** Optional linked app/repo name so urgent notes auto-clear when that app resolves */
  app?: string
}

export interface StandingRule {
  id: string
  text: string
  category: RuleCategory
  createdAt: number
}

export interface CacheStats {
  /** Exact disk usage in bytes under ~/.cache/birdseye (NOT RAM) */
  bytes: number
  /** Human-readable label (e.g. "12.4 KB") */
  formatted: string
  fileCount: number
  ttlMinutes: number
  lastPrunedAt: number | null
  prunedTotal: number
}

export interface BirdseyeTotals {
  active: number
  urgent: number
  done: number
  commitsToday: number
  commitsSource: 'github' | 'local'
  githubLogin?: string
  suggestionsReady: number
}

export interface WorkdayProgressItem {
  id: string
  /** Repo or project name (e.g. "postline", "stacks", "birdseye") */
  app: string
  /** Combined accomplishment or progress summary */
  summary: string
  /** Current milestone status */
  status: WorkdayItemStatus
  /** Optional highlight detail (e.g. "6 commits", "PR #130 merged") */
  detail?: string
  /** Optional list of contributing agents/models */
  agents?: string[]
}

export interface WorkdayProgress {
  /** Local calendar date YYYY-MM-DD */
  date: string
  /** Combined headline for the workday */
  headline: string
  /** Optional short overview written by the Overseer */
  overview?: string
  /** Ordered list of combined work breakdown items */
  items: WorkdayProgressItem[]
  /** Overseer author label */
  author: string
  /** Epoch ms when last updated */
  updatedAt: number
}

export interface RepoCommitBreakdown {
  /** Short repository name (e.g. "birdseye") */
  repo: string
  /** Optional owner/repo name from GitHub (e.g. "stacksjs/birdseye") */
  fullName?: string
  /** Number of commits today for this repository */
  commits: number
}

export interface BirdseyeState {
  runs: AgentRun[]
  events: IngestEvent[]
  overseerNotes: OverseerNote[]
  workday: WorkdayProgress | null
  commitsByRepo: RepoCommitBreakdown[]
  rules: StandingRule[]
  cache: CacheStats
  totals: BirdseyeTotals
  serverTime: number
}

export interface ReportPayload {
  id?: string
  runId?: string
  lane?: DisplayLane
  mode?: WorkMode
  modeDetail?: string
  detail?: string
  app?: string
  dir?: string
  branch?: string
  model?: string
  origin?: TaskOrigin
  originLabel?: string
  done?: string
  next?: string
  blocking?: string | null
  commitsToday?: number
  authorOk?: boolean
}

export interface OverseerNotePayload {
  level?: OverseerLevel
  author?: string
  title: string
  body: string
  replace?: boolean
  runId?: string
  app?: string
}

export interface SuggestPayload {
  runId?: string
  app?: string
  summary: string
  prompt: string
  author?: string
}

export interface WorkdayProgressPayload {
  headline?: string
  overview?: string
  items: Array<{
    id?: string
    app: string
    summary: string
    status?: WorkdayItemStatus
    detail?: string
    agents?: string[]
  }>
  author?: string
  append?: boolean
}

export interface LeavePayload {
  runId?: string
  app?: string
  dir?: string
  model?: string
  commitsToday?: number
}

export interface DailyCommitsLedger {
  date: string
  repos: Record<string, number>
}

export interface GitHubCommitsSnapshot {
  login: string
  date: string
  totalCommits: number
  byRepo: Record<string, number>
  byRepoFullName?: Record<string, string>
  fetchedAt: number
}

export interface CreateRulePayload {
  text: string
  category?: RuleCategory
}

export interface ThrottleEntry {
  lastSentAt: number
  lastLane: DisplayLane
  lastMode: WorkMode
}

export type ThrottleMap = Record<string, ThrottleEntry>

export interface PruneResult {
  prunedRuns: number
  prunedEvents: number
  prunedNotes: number
  changed: boolean
}
