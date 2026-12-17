/**
 * Interactive Doubao login via BrowserWindow + account persist partition.
 *
 * Opens the official doubao.com chat page; the user signs in there
 * (QR / SMS / password, including any platform verification — nothing is
 * bypassed). Cookies land in the account partition automatically. Login
 * is confirmed by probing the account-info endpoint; cookie changes and
 * navigation trigger another probe. Never prints cookie values.
 */

import { BrowserWindow, session as electronSession, shell, type WebContents } from 'electron'
import { getAppWindowIcon } from '../appIcon'
import { nativeDisplayCopy } from '../nativeDisplayCopy'
import { applyProxyToPartition } from '../muse/accountProxy'
import { partitionForAccount } from '../webContentsViewManager'
import {
  extractDoubaoSession,
  DOUBAO_LOGIN_URL,
  type DoubaoCookiePair
} from './doubaoProtocol'
import {
  listDoubaoCookiePairs,
  looksLikeDoubaoSessionCookie,
  probeDoubaoAccount,
  type DoubaoAccountInfo
} from './doubaoClient'

/**
 * Hosts the login flow may navigate to inside the window: Doubao itself
 * plus the ByteDance passport / captcha / static-asset domains its
 * official pages redirect through. Anything else opens in the system
 * browser instead.
 */
const ALLOWED_HOST =
  /^(?:[\w-]+\.)*(?:doubao\.com|bytedance\.com|byteimg\.com|douyin\.com|snssdk\.com|bytecdn\.cn|volccdn\.com)$/i

export type DoubaoLoginEvent =
  | {
      accountId: string
      signedIn: true
      handle?: string
      displayName?: string
      avatarUrl?: string
    }
  | { accountId: string; signedIn: false; windowClosed?: boolean }

export type DoubaoLoginListener = (event: DoubaoLoginEvent) => void

let loginListener: DoubaoLoginListener | undefined

export function onDoubaoLoginEvent(listener: DoubaoLoginListener): () => void {
  loginListener = listener
  return () => {
    if (loginListener === listener) loginListener = undefined
  }
}

function emit(event: DoubaoLoginEvent): void {
  try {
    loginListener?.(event)
  } catch (error) {
    console.error('[doubao] login listener failed', error)
  }
}

function hostAllowed(url: string): boolean {
  if (!url || url === 'about:blank') return true
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    return ALLOWED_HOST.test(parsed.hostname)
  } catch {
    return false
  }
}

interface LoginAttempt {
  cleanup?: () => void
  checking?: Promise<void>
  closing?: boolean
  lastProbeAt: number
}

const loginWindows = new Map<string, BrowserWindow>()
const loginAttempts = new Map<string, LoginAttempt>()

async function probeConfirmed(accountId: string): Promise<DoubaoAccountInfo | null> {
  try {
    const probe = await probeDoubaoAccount(accountId)
    return probe.signedIn ? probe : null
  } catch {
    return null
  }
}

function settleLogin(
  accountId: string,
  attempt: LoginAttempt,
  hit: DoubaoAccountInfo | null,
  silent = false
): void {
  if (loginAttempts.get(accountId) !== attempt) return
  loginAttempts.delete(accountId)
  const win = loginWindows.get(accountId)
  if (!silent) {
    if (hit) {
      emit({
        accountId,
        signedIn: true,
        handle: hit.handle,
        displayName: hit.displayName,
        avatarUrl: hit.avatarUrl
      })
    } else {
      emit({ accountId, signedIn: false, windowClosed: true })
    }
  }
  attempt.cleanup?.()
  if (loginWindows.get(accountId) === win) loginWindows.delete(accountId)
  if (win && !win.isDestroyed()) win.destroy()
}

export async function openDoubaoLoginWindow(
  accountId: string,
  parent?: BrowserWindow
): Promise<void> {
  const existing = loginWindows.get(accountId)
  if (existing && !existing.isDestroyed()) {
    existing.show()
    existing.focus()
    return
  }
  const previous = loginAttempts.get(accountId)
  if (previous && !previous.closing) return
  const attempt: LoginAttempt = { lastProbeAt: 0 }
  loginAttempts.set(accountId, attempt)
  const current = () => loginAttempts.get(accountId) === attempt

  // Enforce per-account proxy BEFORE probing or loading doubao.com.
  try {
    await applyProxyToPartition(accountId, undefined, { forceDirectWhenUnconfigured: true })
  } catch (error) {
    settleLogin(accountId, attempt, null, true)
    throw error
  }
  if (!current()) return

  const already = await probeConfirmed(accountId)
  if (!current()) return
  if (already) {
    settleLogin(accountId, attempt, already)
    return
  }

  const partition = partitionForAccount(accountId)
  const ses = electronSession.fromPartition(partition)
  const windowIcon = getAppWindowIcon()
  const win = new BrowserWindow({
    width: 1040,
    height: 780,
    minWidth: 720,
    minHeight: 560,
    title: nativeDisplayCopy('使用豆包登录', 'Sign in to Doubao'),
    backgroundColor: '#f7f7f8',
    autoHideMenuBar: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    parent: parent && !parent.isDestroyed() ? parent : undefined,
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  loginWindows.set(accountId, win)

  const childPopups = new Set<BrowserWindow>()
  const closeChildPopups = () => {
    for (const child of childPopups) {
      try {
        if (!child.isDestroyed()) child.close()
      } catch {
        /* ignore */
      }
    }
    childPopups.clear()
  }

  const attachNavigationGuards = (wc: WebContents, parentForChild: BrowserWindow) => {
    wc.setWindowOpenHandler(({ url }) => {
      if (hostAllowed(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 540,
            height: 700,
            title: nativeDisplayCopy('豆包安全登录', 'Doubao secure sign-in'),
            autoHideMenuBar: true,
            ...(windowIcon ? { icon: windowIcon } : {}),
            parent: parentForChild.isDestroyed() ? undefined : parentForChild,
            webPreferences: {
              partition,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false
            }
          }
        }
      }
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    wc.on('will-navigate', (event, url) => {
      if (!hostAllowed(url) && /^https?:\/\//i.test(url)) {
        event.preventDefault()
        void shell.openExternal(url)
      }
    })
  }

  attachNavigationGuards(win.webContents, win)

  const finish = (force = false): void => {
    if (!current() || attempt.checking) return
    const now = Date.now()
    // The account-info probe is a real request; throttle polling.
    if (!force && now - attempt.lastProbeAt < 2000) return
    attempt.lastProbeAt = now
    attempt.checking = (async () => {
      const hit = await probeConfirmed(accountId)
      if (!current()) return
      if (hit) {
        settleLogin(accountId, attempt, hit)
        return
      }
      if (attempt.closing) {
        // Window closed by the user: if a session cookie landed but the
        // probe could not confirm (rate limit / transient), accept the
        // login and let connect() re-verify instead of discarding it.
        const pairs: DoubaoCookiePair[] = await listDoubaoCookiePairs(accountId).catch(
          () => []
        )
        if (current() && extractDoubaoSession(pairs)) {
          settleLogin(accountId, attempt, { signedIn: true, inconclusive: true })
        } else if (current()) {
          settleLogin(accountId, attempt, null)
        }
      }
    })().finally(() => {
      attempt.checking = undefined
    })
  }

  const onNav = (): void => finish()
  const watchContents = (wc: WebContents) => {
    wc.on('did-finish-load', onNav)
    wc.on('did-navigate', onNav)
    wc.on('did-navigate-in-page', onNav)
    wc.on('did-redirect-navigation', onNav)
  }
  watchContents(win.webContents)

  const trackChildWindow = (childWin: BrowserWindow) => {
    childPopups.add(childWin)
    attachNavigationGuards(childWin.webContents, childWin)
    watchContents(childWin.webContents)
    childWin.webContents.on('did-create-window', trackChildWindow)
    childWin.on('closed', () => {
      childPopups.delete(childWin)
      finish()
    })
  }
  win.webContents.on('did-create-window', trackChildWindow)

  const onCookie = (
    _event: unknown,
    cookie: { name: string },
    _cause: string,
    removed: boolean
  ): void => {
    if (!removed && looksLikeDoubaoSessionCookie(cookie.name)) finish()
  }
  ses.cookies.on('changed', onCookie)

  const poll = setInterval(() => {
    if (win.isDestroyed() || !current()) {
      clearInterval(poll)
      return
    }
    finish()
  }, 1500)

  attempt.cleanup = () => {
    clearInterval(poll)
    ses.cookies.off('changed', onCookie)
    closeChildPopups()
  }
  win.on('closed', () => {
    if (!current()) return
    attempt.closing = true
    if (loginWindows.get(accountId) === win) loginWindows.delete(accountId)
    attempt.cleanup?.()
    attempt.cleanup = undefined
    finish(true)
  })

  try {
    await win.loadURL(DOUBAO_LOGIN_URL)
  } catch (error) {
    if (current() && !attempt.closing) {
      console.error('[doubao] openLogin load failed', error)
    }
  }
}

export async function cancelDoubaoLogin(
  accountId: string,
  opts?: { clearIfEmpty?: boolean }
): Promise<void> {
  const attempt = loginAttempts.get(accountId)
  if (attempt) {
    settleLogin(accountId, attempt, null, true)
  } else {
    const win = loginWindows.get(accountId)
    if (win) {
      loginWindows.delete(accountId)
      if (!win.isDestroyed()) win.destroy()
    }
  }
  if (opts?.clearIfEmpty === false) return
  try {
    const pairs = await listDoubaoCookiePairs(accountId)
    const alreadyValid =
      Boolean(extractDoubaoSession(pairs)) && Boolean(await probeConfirmed(accountId))
    if (!alreadyValid && !loginAttempts.has(accountId)) {
      const ses = electronSession.fromPartition(partitionForAccount(accountId))
      if (typeof ses?.clearStorageData === 'function') {
        await ses.clearStorageData()
      }
    }
  } catch (error) {
    console.error('[doubao] clear partition failed', error)
  }
}

/** Paste-import succeeded: close any login window and broadcast sign-in. */
export function completeDoubaoCredentialImport(
  accountId: string,
  info: DoubaoAccountInfo
): void {
  const attempt = loginAttempts.get(accountId) ?? { lastProbeAt: 0 }
  loginAttempts.set(accountId, attempt)
  settleLogin(accountId, attempt, info)
}

export function hasOpenDoubaoLogin(accountId: string): boolean {
  const win = loginWindows.get(accountId)
  return Boolean(win && !win.isDestroyed())
}
