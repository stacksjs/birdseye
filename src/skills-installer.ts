import {
  chmodSync,
  existsSync,
  lstatSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { atomicWriteFile, ensureDir, getPort, getServerLogFile } from './paths'

export const LAUNCH_AGENT_LABEL = 'com.stacksjs.birdseye'

export interface SymlinkResult {
  linkPath: string
  targetPath: string
  action: 'created' | 'updated' | 'unchanged'
}

export interface InstallSkillsResult {
  binary: SymlinkResult
  skills: SymlinkResult[]
}

export interface InstallOptions {
  homeDir?: string
  projectRoot?: string
}

export interface DaemonOptions {
  homeDir?: string
  projectRoot?: string
  port?: number
  skipLaunchctl?: boolean
}

export interface DaemonStatus {
  installed: boolean
  loaded: boolean
  plistPath: string
  logPath: string
  port: number
}

function defaultProjectRoot(): string {
  return resolve(import.meta.dir, '..')
}

function ensureSymlink(targetPath: string, linkPath: string): SymlinkResult {
  ensureDir(dirname(linkPath))

  let existingStat = null
  try {
    existingStat = lstatSync(linkPath)
  }
  catch {
    existingStat = null
  }

  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      const current = readlinkSync(linkPath)
      if (resolve(dirname(linkPath), current) === resolve(targetPath)) {
        return { linkPath, targetPath, action: 'unchanged' }
      }
      unlinkSync(linkPath)
      symlinkSync(targetPath, linkPath)
      return { linkPath, targetPath, action: 'updated' }
    }
    throw new Error(`Refusing to overwrite non-symlink path: ${linkPath}`)
  }

  symlinkSync(targetPath, linkPath)
  return { linkPath, targetPath, action: 'created' }
}

export function installSkillsAndBinary(options: InstallOptions = {}): InstallSkillsResult {
  const home = options.homeDir ?? homedir()
  const projectRoot = options.projectRoot ?? defaultProjectRoot()
  const cliTarget = resolve(projectRoot, 'src', 'cli.ts')

  if (!existsSync(cliTarget))
    throw new Error(`CLI entrypoint not found: ${cliTarget}`)

  chmodSync(cliTarget, 0o755)

  const binLink = join(home, '.local', 'bin', 'birdseye')
  const binary = ensureSymlink(cliTarget, binLink)

  const skillNames = ['report', 'oversee', 'unreport'] as const
  const skillRoots = [
    join(home, '.gemini', 'config', 'skills'),
    join(home, '.claude', 'skills'),
    join(home, '.codex', 'skills'),
  ]

  const skills: SymlinkResult[] = []
  for (const skillName of skillNames) {
    const sourceDir = resolve(projectRoot, 'skills', skillName)
    if (!existsSync(sourceDir))
      throw new Error(`Skill directory not found: ${sourceDir}`)
    for (const root of skillRoots) {
      const linkPath = join(root, skillName)
      skills.push(ensureSymlink(sourceDir, linkPath))
    }
  }

  return { binary, skills }
}

export function getLaunchAgentPlistPath(home = homedir()): string {
  return join(home, 'Library', 'LaunchAgents', `${LAUNCH_AGENT_LABEL}.plist`)
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function buildLaunchAgentPlist(options: DaemonOptions = {}): string {
  const home = options.homeDir ?? homedir()
  const projectRoot = options.projectRoot ?? defaultProjectRoot()
  const port = getPort(options.port)
  const cliPath = resolve(projectRoot, 'src', 'cli.ts')
  const bunBin = process.execPath || 'bun'
  const logPath = getServerLogFile()
  const envPath = `${join(home, '.bun', 'bin')}:${join(home, '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(LAUNCH_AGENT_LABEL)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(bunBin)}</string>
    <string>run</string>
    <string>${escapeXml(cliPath)}</string>
    <string>serve</string>
    <string>--port</string>
    <string>${escapeXml(String(port))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(projectRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(envPath)}</string>
    <key>BIRDSEYE_PORT</key>
    <string>${escapeXml(String(port))}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
</dict>
</plist>
`
}

function runLaunchctl(args: string[]): { ok: boolean, output: string } {
  try {
    const proc = Bun.spawnSync(['launchctl', ...args], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    return {
      ok: proc.exitCode === 0,
      output: `${proc.stdout.toString()}${proc.stderr.toString()}`.trim(),
    }
  }
  catch (err) {
    return {
      ok: false,
      output: err instanceof Error ? err.message : 'launchctl invocation failed',
    }
  }
}

export function installDaemon(options: DaemonOptions = {}): { plistPath: string, loaded: boolean } {
  const home = options.homeDir ?? homedir()
  const plistPath = getLaunchAgentPlistPath(home)
  const plistContent = buildLaunchAgentPlist(options)

  ensureDir(dirname(getServerLogFile()))
  atomicWriteFile(plistPath, plistContent)

  if (options.skipLaunchctl || process.platform !== 'darwin')
    return { plistPath, loaded: false }

  const uid = typeof process.getuid === 'function' ? process.getuid() : 501
  const domain = `gui/${uid}`
  runLaunchctl(['bootout', domain, plistPath])
  const bootstrap = runLaunchctl(['bootstrap', domain, plistPath])
  if (bootstrap.ok)
    return { plistPath, loaded: true }

  const fallback = runLaunchctl(['load', '-w', plistPath])
  return { plistPath, loaded: fallback.ok }
}

export function uninstallDaemon(options: DaemonOptions = {}): { plistPath: string, removed: boolean } {
  const home = options.homeDir ?? homedir()
  const plistPath = getLaunchAgentPlistPath(home)
  const existed = existsSync(plistPath)

  if (!options.skipLaunchctl && process.platform === 'darwin' && existed) {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501
    const bootout = runLaunchctl(['bootout', `gui/${uid}`, plistPath])
    if (!bootout.ok)
      runLaunchctl(['unload', '-w', plistPath])
  }

  if (existed)
    rmSync(plistPath, { force: true })

  return { plistPath, removed: existed }
}

export function getDaemonStatus(options: DaemonOptions = {}): DaemonStatus {
  const home = options.homeDir ?? homedir()
  const plistPath = getLaunchAgentPlistPath(home)
  const installed = existsSync(plistPath)
  let loaded = false

  if (installed && !options.skipLaunchctl && process.platform === 'darwin') {
    const check = runLaunchctl(['list', LAUNCH_AGENT_LABEL])
    loaded = check.ok
  }

  return {
    installed,
    loaded,
    plistPath,
    logPath: getServerLogFile(),
    port: getPort(options.port),
  }
}
