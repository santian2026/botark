import { createWriteStream, existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { join } from 'node:path'
import { app, BrowserWindow, ipcMain, shell } from 'electron'
import { autoUpdater, type UpdateInfo } from 'electron-updater'
import { UPDATE_CHANNELS, type UpdateStatusEvent } from '@shared/ipc'
import { checkFailedMessage, interpretLatestRelease } from './updateCheck'
import { inspectMacCodeSignature } from './securityVault'

const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const GITHUB_OWNER = 'santian2026'
const GITHUB_REPO = 'botark'
const RELEASES_LATEST = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`
const GITHUB_API_LATEST = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`

let started = false
let lastInfo: UpdateInfo | null = null
let latestVersionTag: string | null = null
let downloaded = false

interface UpdateCheck {
  manual: boolean
  done: Promise<void>
}

let activeCheck: UpdateCheck | undefined
const SIGNING_ERROR = /ShipIt|code signature|代码不含资源|did not pass validation/i

/**
 * ShipIt (Squirrel.Mac) requires a valid Developer ID Application signature on macOS.
 * Unsigned/ad-hoc builds fall back to opening the GitHub Release download page;
 * Developer ID signed + notarized builds support native Squirrel auto-install.
 */
function isPortable(): boolean {
  return Boolean(process.env.PORTABLE_EXECUTABLE_DIR)
}

async function canAutoInstall(): Promise<boolean> {
  if (!app.isPackaged) return false
  // Portable builds must never auto-install the Setup package: it installs
  // to a different location with empty data and looks like data loss.
  if (isPortable()) return false
  if (process.platform === 'darwin') {
    return (await inspectMacCodeSignature()).codeSigned
  }
  return true
}

function hasAppUpdateConfig(): boolean {
  try {
    return existsSync(join(process.resourcesPath, 'app-update.yml'))
  } catch {
    return false
  }
}

function normalizeSemver(v: string): number[] {
  return v
    .trim()
    .replace(/^v/i, '')
    .split('-')[0]!
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0)
}

function isNewerVersion(remote: string, current: string): boolean {
  const r = normalizeSemver(remote)
  const c = normalizeSemver(current)
  const len = Math.max(r.length, c.length, 3)
  for (let i = 0; i < len; i++) {
    const rv = r[i] ?? 0
    const cv = c[i] ?? 0
    if (rv > cv) return true
    if (rv < cv) return false
  }
  return false
}

function releaseUrl(version?: string): string {
  const clean = version?.replace(/^v/i, '')
  return clean
    ? `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${clean}`
    : RELEASES_LATEST
}

function broadcast(event: UpdateStatusEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(UPDATE_CHANNELS.event, event)
  }
}

function openReleasePage(version?: string): void {
  const clean = (version ?? latestVersionTag ?? lastInfo?.version)?.replace(/^v/i, '')
  if (isPortable() && clean) {
    void shell.openExternal(
      `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/download/v${clean}/BotArk-Portable-${clean}-x64.exe`
    )
    return
  }
  void shell.openExternal(releaseUrl(clean))
}

async function checkViaGitHubApi(attempt: UpdateCheck): Promise<void> {
  const currentVersion = app.getVersion()
  try {
    const res = await fetch(GITHUB_API_LATEST, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `BotArk/${currentVersion}`
      },
      signal: AbortSignal.timeout(12_000)
    })
    const data: unknown = res.ok ? await res.json().catch(() => null) : null
    const outcome = interpretLatestRelease(res, data, currentVersion, isNewerVersion)
    if (outcome.type === 'available') {
      latestVersionTag = outcome.version
      broadcast({ type: 'available', version: outcome.version, releaseNotes: outcome.releaseNotes, manualInstall: true, portableInstall: isPortable() })
    } else if (attempt.manual) {
      broadcast(outcome.type === 'error' ? { type: 'error', message: outcome.message } : { type: 'not-available', version: currentVersion })
    }
  } catch (error) {
    if (attempt.manual) broadcast({ type: 'error', message: checkFailedMessage(error) })
  }
}

async function configure(): Promise<void> {
  const auto = (await canAutoInstall()) && hasAppUpdateConfig()
  autoUpdater.autoDownload = auto
  autoUpdater.autoInstallOnAppQuit = auto
  autoUpdater.allowPrerelease = false
  autoUpdater.logger = null

  autoUpdater.on('update-available', (info) => {
    lastInfo = info
    latestVersionTag = info.version
    downloaded = false
    broadcast({
      type: 'available',
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined,
      manualInstall: !auto
    })
  })

  autoUpdater.on('download-progress', (progress) => {
    broadcast({
      type: 'downloading',
      percent: progress.percent,
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total
    })
  })

  autoUpdater.on('update-downloaded', (info) => {
    lastInfo = info
    latestVersionTag = info.version
    downloaded = true
    broadcast({
      type: 'downloaded',
      version: info.version,
      releaseNotes: typeof info.releaseNotes === 'string' ? info.releaseNotes : undefined
    })
  })

  autoUpdater.on('error', (error) => {
    const raw = error?.message || String(error)
    if (SIGNING_ERROR.test(raw)) {
      downloaded = false
      broadcast({
        type: 'available',
        version: latestVersionTag ?? lastInfo?.version ?? app.getVersion(),
        manualInstall: true
      })
    }
  })
}

async function runCheck(attempt: UpdateCheck): Promise<void> {
  if ((await canAutoInstall()) && hasAppUpdateConfig()) {
    try {
      const result = await autoUpdater.checkForUpdates()
      if (result) {
        if (!result.isUpdateAvailable && attempt.manual) {
          broadcast({ type: 'not-available', version: result.updateInfo.version || app.getVersion() })
        }
        void result.downloadPromise?.catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          if (attempt.manual && !SIGNING_ERROR.test(message)) broadcast({ type: 'error', message })
        })
        return
      }
    } catch {
      // A missing or unreadable native update manifest falls back to GitHub.
    }
  }
  await checkViaGitHubApi(attempt)
}

function check(manual = false): Promise<void> {
  if (activeCheck) {
    if (manual && !activeCheck.manual) {
      activeCheck.manual = true
      broadcast({ type: 'checking' })
    }
    return activeCheck.done
  }
  const attempt: UpdateCheck = {
    manual,
    done: Promise.resolve().then(() => runCheck(attempt)).finally(() => { activeCheck = undefined })
  }
  activeCheck = attempt
  if (manual) broadcast({ type: 'checking' })
  return attempt.done
}

async function installPortableUpdate(version: string): Promise<void> {
  const dir = process.env.PORTABLE_EXECUTABLE_DIR!.trim()
  const fileName = `BotArk-Portable-${version}-x64.exe`
  const dest = join(dir, fileName)
  // A leftover partial file must never be launched as if it were complete:
  // download to .part, verify the byte count, then rename into place.
  const usable = existsSync(dest) && statSync(dest).size > 10 * 1024 * 1024
  if (!usable) {
    const part = `${dest}.part`
    rmSync(part, { force: true })
    rmSync(dest, { force: true })
    const url = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/download/v${version}/${fileName}`
    const res = await fetch(url, { redirect: 'follow' })
    if (!res.ok || !res.body) throw new Error(`download failed: ${res.status}`)
    const total = Number(res.headers.get('content-length') ?? 0)
    let transferred = 0
    const body = Readable.fromWeb(res.body as never)
    body.on('data', (chunk: Buffer) => {
      transferred += chunk.length
      broadcast({
        type: 'downloading',
        percent: total ? (transferred / total) * 100 : 0,
        bytesPerSecond: 0,
        transferred,
        total
      })
    })
    try {
      await pipeline(body, createWriteStream(part))
      if (total > 0 && transferred !== total) {
        throw new Error(`download incomplete: ${transferred}/${total}`)
      }
      renameSync(part, dest)
    } catch (error) {
      rmSync(part, { force: true })
      throw error
    }
  }
  broadcast({ type: 'downloaded', version })
  // Relaunch after this instance quits: spawning immediately loses the
  // single-instance lock race and the new version exits silently.
  // Same folder = same BotArkData, logins preserved.
  if (process.platform === 'win32') {
    spawn('cmd.exe', ['/c', `timeout /t 2 /nobreak >nul & start "" "${dest}"`], {
      detached: true,
      stdio: 'ignore',
      cwd: dir,
      windowsHide: true
    }).unref()
  } else {
    spawn(dest, [], { detached: true, stdio: 'ignore', cwd: dir }).unref()
  }
  setTimeout(() => app.quit(), 300)
}

async function installOrOpenRelease(): Promise<void> {
  if ((await canAutoInstall()) && downloaded) {
    autoUpdater.quitAndInstall(false, true)
    return
  }
  const version = (latestVersionTag ?? lastInfo?.version)?.replace(/^v/i, '')
  if (isPortable() && version) {
    try {
      await installPortableUpdate(version)
      return
    } catch {
      // Fall back to opening the portable asset link.
    }
  }
  openReleasePage(version)
}

export function registerUpdaterIpc(): void {
  ipcMain.handle(UPDATE_CHANNELS.check, async () => {
    await check(true)
    return { ok: true as const }
  })
  ipcMain.handle(UPDATE_CHANNELS.install, async () => {
    await installOrOpenRelease()
    return { ok: true as const }
  })
  ipcMain.handle(UPDATE_CHANNELS.version, () => app.getVersion())
}

export function startAutoUpdater(): void {
  if (started) return
  started = true
  void configure()

  // Delay first background check so the window can load.
  setTimeout(() => {
    void check(false)
  }, 8_000)

  setInterval(() => {
    void check(false)
  }, CHECK_INTERVAL_MS)
}
