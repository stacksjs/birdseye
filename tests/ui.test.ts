import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { applyReport, attachSuggestion, resetPruneMeta } from '../src/cache'
import { createBirdseyeServer, type BirdseyeServerHandle } from '../src/server'

const PROJECT_ROOT = resolve(import.meta.dir, '..')

let tempRoot = ''
let serverHandle: BirdseyeServerHandle | null = null

const origCacheEnv = process.env.BIRDSEYE_CACHE_DIR
const origConfigEnv = process.env.BIRDSEYE_CONFIG_DIR

function listFilesRecursive(dir: string, exts: string[]): string[] {
  const results: string[] = []
  if (!existsSync(dir))
    return results
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory())
      results.push(...listFilesRecursive(full, exts))
    else if (exts.some(ext => full.endsWith(ext)))
      results.push(full)
  }
  return results
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'birdseye-ui-test-'))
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

describe('STX wallboard rendering and ts-css integration', () => {
  it('renders GET / with SSR payload, @appearanceBootstrap, ts-css icons, and zero buttons/borders', async () => {
    applyReport({
      runId: 'ui-smoke-run',
      lane: 'active',
      mode: 'done',
      modeDetail: 'Turn done - idle',
      app: 'birdseye',
      dir: '~/Documents/Projects/birdseye',
      model: 'Antigravity Neon',
      done: 'Wired wallboard view',
      next: 'Waiting for next prompt',
      commitsToday: 5,
      authorOk: true,
    })
    attachSuggestion({
      runId: 'ui-smoke-run',
      author: 'Antigravity Neon',
      summary: 'Run final visual check',
      prompt: '/report active\nInspect the Done tab prompt card.',
    })

    serverHandle = createBirdseyeServer({ port: 0, pruneIntervalMs: 0, keepaliveMs: 0 })

    const pageRes = await fetch(`${serverHandle.url}/`)
    expect(pageRes.status).toBe(200)
    expect(pageRes.headers.get('content-type')).toContain('text/html')
    expect(pageRes.headers.get('cache-control')).toBe('private, no-store')

    const html = await pageRes.text()
    expect(html).toContain('data-stx-client-payload')
    expect(html).toContain('birdseye-appearance')
    expect(html).toContain('data-stx-appearance-bootstrap')
    expect(html).toContain('ui-smoke-run')
    expect(html).toContain('data-filter-lane="urgent"')
    expect(html).toContain('data-filter-lane="active"')
    expect(html).toContain('data-filter-lane="cli"')
    expect(html).toContain('data-filter-lane="done"')
    expect(html).toContain('CLI Mode')
    expect(html).toContain('Persists until /unreport')
    expect(html).toContain('Overseer Summary')
    expect(html).toContain('Live One-Way Ingest')
    expect(html).toContain('Active Standing Rules')
    expect(html).toContain('whitespace-nowrap')
    expect(html).toContain('Commit today')

    // Verify ts-css generated utilities and Iconify i-hugeicons-* rules
    expect(html).toContain('data-css="generated"')
    expect(html).toContain('.i-hugeicons-source-code')
    expect(html).toContain('.i-hugeicons-command-line')
    expect(html).toContain('.i-hugeicons-help-circle')
    expect(html).toContain('.i-hugeicons-checkmark-circle-02')
    expect(html).toContain('.i-hugeicons-tick-02')
    expect(html).toContain('.i-hugeicons-arrow-right-01')
    expect(html).toContain('.i-hugeicons-alert-circle')
    expect(html).toContain('Overseer prompt ready')
    expect(html).toContain('Run final visual check')
    expect(html).toContain('data-view-prompt="true"')
    expect(html).toContain('data-copy-prompt="true"')
    expect(html).toContain('data-close-modal="true"')
    expect(html).toContain('data-toggle-sidebar="true"')
    expect(html).toContain('data-sidebar-tab="overseer"')
    expect(html).toContain('data-clear-urgent-notes="true"')
    expect(html).toContain('data-dismiss-note="true"')
    expect(html).toContain('data-open-workday="true"')
    expect(html).toContain('data-close-workday="true"')
    expect(html).toContain('data-copy-workday="true"')
    expect(html).toContain('data-workday-list="true"')
    expect(html).toContain('data-open-commits="true"')
    expect(html).toContain('data-close-commits="true"')
    expect(html).toContain('data-copy-commits="true"')
    expect(html).toContain('data-commits-list="true"')
    expect(html).toContain('Workday Progress')
    expect(html).toContain('Commits Today')
    expect(html).toContain('<ol')
    expect(html).toContain('<li')
    expect(html).toContain('.i-hugeicons-copy-01')
    expect(html).toContain('.i-hugeicons-sidebar-right-01')
    expect(html).toContain('.i-hugeicons-cancel-01')
    expect(html).toContain('.i-hugeicons-sparkles')
    expect(html).toContain('.i-hugeicons-minus-sign-circle')

    // Verify rendered DOM markup has only read-only status filter buttons, zero inputs/forms/SVGs/em-dashes
    const markupOnly = html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    expect(markupOnly.includes('{{')).toBe(false)
    const buttons = markupOnly.match(/<button\b[^>]*>/gi) ?? []
    expect(buttons.length).toBe(21)
    expect(buttons.every(tag =>
      tag.includes('data-filter-lane=')
      || tag.includes('data-view-prompt=')
      || tag.includes('data-copy-prompt=')
      || tag.includes('data-close-modal=')
      || tag.includes('data-toggle-sidebar=')
      || tag.includes('data-sidebar-tab=')
      || tag.includes('data-dismiss-note=')
      || tag.includes('data-clear-urgent-notes=')
      || tag.includes('data-open-workday=')
      || tag.includes('data-close-workday=')
      || tag.includes('data-copy-workday=')
      || tag.includes('data-open-commits=')
      || tag.includes('data-close-commits=')
      || tag.includes('data-copy-commits='),
    )).toBe(true)
    expect(/<input\b/i.test(markupOnly)).toBe(false)
    expect(/<form\b/i.test(markupOnly)).toBe(false)
    expect(/<svg\b/i.test(markupOnly)).toBe(false)
    expect(/[\u2013\u2014]/.test(markupOnly)).toBe(false)

    // Verify default light mode and optional ?mode=dark / ?mode=system overrides
    expect(html).toContain('data-color-mode="light"')
    const darkRes = await fetch(`${serverHandle.url}/?mode=dark`)
    expect(darkRes.status).toBe(200)
    expect(await darkRes.text()).toContain('data-color-mode="dark"')
    const systemRes = await fetch(`${serverHandle.url}/?mode=system`)
    expect(systemRes.status).toBe(200)
    expect(await systemRes.text()).toContain('data-color-mode=""')

    // Verify theme stylesheet endpoint
    const cssRes = await fetch(`${serverHandle.url}/styles/birdseye.css`)
    expect(cssRes.status).toBe(200)
    expect(cssRes.headers.get('content-type')).toContain('text/css')
    const cssText = await cssRes.text()
    expect(cssText).toContain('color-mix(in srgb')
    expect(cssText).toContain('prefers-reduced-motion: reduce')
    expect(/\bborder(?:-(?:top|right|bottom|left|width|style|color))?\s*:/i.test(cssText)).toBe(false)
  })
})

describe('Strict STX template, borderless, read-only, and typography invariants', () => {
  it('enforces zero vanilla JS, only read-only status filter buttons, zero borders, zero hand-rolled SVGs, and zero space-y-* in .stx files', () => {
    const stxFiles = listFilesRecursive(join(PROJECT_ROOT, 'resources'), ['.stx'])
    expect(stxFiles.length).toBeGreaterThanOrEqual(5)

    for (const filePath of stxFiles) {
      const source = readFileSync(filePath, 'utf8')
      const buttons = source.match(/<button\b[^>]*>/gi) ?? []
      expect(buttons.every(tag =>
        tag.includes('data-filter-lane=')
        || tag.includes('data-view-prompt=')
        || tag.includes('data-copy-prompt=')
        || tag.includes('data-close-modal=')
        || tag.includes('data-toggle-sidebar=')
        || tag.includes('data-sidebar-tab=')
        || tag.includes('data-dismiss-note=')
        || tag.includes('data-clear-urgent-notes=')
        || tag.includes('data-open-workday=')
        || tag.includes('data-close-workday=')
        || tag.includes('data-copy-workday=')
        || tag.includes('data-open-commits=')
        || tag.includes('data-close-commits=')
        || tag.includes('data-copy-commits='),
      )).toBe(true)
      expect(/<svg\b/i.test(source)).toBe(false)
      expect(/\bspace-y-/.test(source)).toBe(false)
      expect(/\bborder(?:-(?:0|2|4|8|t|r|b|l|x|y|solid|dashed|dotted|[a-z]+-\d+))?\b/.test(source)).toBe(false)
      expect(/[\u2013\u2014]/.test(source)).toBe(false)

      const clientScripts = source.matchAll(/<script\b[^>]*\bclient\b[^>]*>([\s\S]*?)<\/script>/gi)
      for (const match of clientScripts) {
        const body = match[1] ?? ''
        expect(/\bvar\b/.test(body)).toBe(false)
        expect(/\bdocument\./.test(body)).toBe(false)
        expect(/\bwindow\./.test(body)).toBe(false)
      }
    }
  })

  it('guarantees zero em-dashes or en-dashes across the entire repository', () => {
    const files = [
      ...listFilesRecursive(join(PROJECT_ROOT, 'src'), ['.ts']),
      ...listFilesRecursive(join(PROJECT_ROOT, 'config'), ['.ts']),
      ...listFilesRecursive(join(PROJECT_ROOT, 'resources'), ['.stx', '.css']),
      ...listFilesRecursive(join(PROJECT_ROOT, 'skills'), ['.md']),
      ...listFilesRecursive(join(PROJECT_ROOT, 'tests'), ['.ts']),
      join(PROJECT_ROOT, 'README.md'),
    ]

    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8')
      expect(/[\u2013\u2014]/.test(content)).toBe(false)
    }
  })
})
