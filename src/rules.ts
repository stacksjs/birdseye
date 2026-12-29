import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteFile, getRulesFile } from './paths'
import type { RuleCategory, StandingRule } from './types'

const VALID_CATEGORIES = new Set<RuleCategory>(['git', 'commits', 'stack', 'workflow', 'general'])

export const DEFAULT_STANDING_RULES: Array<{ id: string, category: RuleCategory, text: string }> = [
  {
    id: 'rule-git-identity',
    category: 'git',
    text: 'Always commit and rebase with both author and committer set to glennmichael123 <gtorregosa@gmail.com>, with no Co-Authored-By trailers. Verify with git log --format="%h %an <%ae> | %cn <%ce> | %s" origin/main..HEAD before pushing.',
  },
  {
    id: 'rule-commit-discipline',
    category: 'commits',
    text: 'Use conventional commit messages (feat:, fix:, chore:, test:, docs:) with agent discretion on commit frequency and file count per commit. Fast-forward push to origin/main; never force-push.',
  },
  {
    id: 'rule-stack-tooling',
    category: 'stack',
    text: 'Use stx templates with callable signals (no vanilla JS var/document.*/window.*) and ts-css utility classes with Iconify i-hugeicons-* icons. Lint with pickier, never eslint directly.',
  },
  {
    id: 'rule-typography-sequential',
    category: 'workflow',
    text: 'Never emit em-dashes or separator en-dashes in user-visible copy, comments, docs, or commits. Run builds, typechecks, and test suites sequentially on this 16 GB Mac.',
  },
  {
    id: 'rule-upward-abstraction',
    category: 'workflow',
    text: 'Abstract framework bugs or missing capabilities upward into stacks, stx, or craft instead of adding local app workarounds.',
  },
  {
    id: 'rule-one-agent-per-dir',
    category: 'workflow',
    text: 'Never run multiple agents in the same directory; Birdseye enforces one agent per directory (even if Done) and blocks any second agent (HTTP 409 / exit 2) until the existing agent runs /unreport (birdseye leave) or moves to another directory.',
  },
]

export function normalizeRuleCategory(value: unknown): RuleCategory {
  if (typeof value === 'string' && VALID_CATEGORIES.has(value as RuleCategory))
    return value as RuleCategory
  return 'general'
}

export function ensureRulesSeeded(now = Date.now()): StandingRule[] {
  const rulesFile = getRulesFile()
  if (existsSync(rulesFile)) {
    try {
      const parsed = JSON.parse(readFileSync(rulesFile, 'utf8')) as unknown
      if (Array.isArray(parsed)) {
        return (parsed as StandingRule[]).filter(
          rule => rule && typeof rule.id === 'string' && typeof rule.text === 'string',
        )
      }
    }
    catch {
      // Fall through to re-seed if file is unreadable
    }
  }

  const seeded: StandingRule[] = DEFAULT_STANDING_RULES.map((item, idx) => ({
    id: item.id,
    category: item.category,
    text: item.text,
    createdAt: now + idx,
  }))
  atomicWriteFile(rulesFile, JSON.stringify(seeded, null, 2))
  return seeded
}

export function listRules(): StandingRule[] {
  return ensureRulesSeeded()
}

export function addRule(text: string, category: RuleCategory = 'general', now = Date.now()): StandingRule {
  const cleaned = text.trim()
  if (!cleaned)
    throw new Error('Rule text is required')

  const rules = ensureRulesSeeded(now)
  const created: StandingRule = {
    id: `rule-${now}-${Math.random().toString(36).slice(2, 7)}`,
    text: cleaned,
    category: normalizeRuleCategory(category),
    createdAt: now,
  }
  rules.push(created)
  atomicWriteFile(getRulesFile(), JSON.stringify(rules, null, 2))
  return created
}

export function removeRule(id: string): boolean {
  const rules = ensureRulesSeeded()
  const next = rules.filter(rule => rule.id !== id)
  if (next.length === rules.length)
    return false
  atomicWriteFile(getRulesFile(), JSON.stringify(next, null, 2))
  return true
}
