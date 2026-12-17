/**
 * Paste-import Muse cookies (Netscape export / Cookie header / JSON / cURL)
 * into the account's Electron session partition, then verify the session
 * against muse.ai. Mirrors the Doubao import contract: stage, verify,
 * roll back to the previous cookies on failure. Cookie values are never
 * logged or included in error messages.
 */

import { session as electronSession, type Cookie, type Session } from 'electron'
import { partitionForAccount } from '../webContentsViewManager'
import { applyProxyToPartition } from './accountProxy'
import { hasNonEmptyHatchSession } from './museLoginHelpers'

const MUSE_ORIGIN = 'https://muse.ai'
const SESSION_COOKIE = 'hatch_sess'

export interface MuseCookiePair {
  name: string
  value: string
  domain?: string
  path?: string
  secure?: boolean
  httpOnly?: boolean
  expirationDate?: number
}

export interface MuseCookieImportResult {
  signedIn: boolean
  /** Probe could not decide (network / 5xx); import kept, next connect decides. */
  inconclusive?: boolean
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function trimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** Netscape cookies.txt line: domain \t flag \t path \t secure \t expiry \t name \t value */
function parseNetscapeLine(line: string): MuseCookiePair | undefined {
  const httpOnly = line.startsWith('#HttpOnly_')
  const body = httpOnly ? line.slice('#HttpOnly_'.length) : line
  const fields = body.split('\t')
  if (fields.length < 7) return undefined
  const [domain, , path, secure, expiry, name, ...rest] = fields
  const value = rest.join('\t').trim()
  if (!name?.trim() || !value) return undefined
  const expirySec = Number(expiry)
  return {
    name: name.trim(),
    value,
    domain: domain?.trim() || undefined,
    path: path?.trim() || undefined,
    secure: /^true$/i.test(secure?.trim() ?? ''),
    httpOnly,
    expirationDate: Number.isFinite(expirySec) && expirySec > 0 ? expirySec : undefined
  }
}

export function parseMuseCookieInput(rawInput: string): MuseCookiePair[] {
  let text = rawInput.trim()
  if (!text) return []

  if (/^curl\b/i.test(text)) {
    const headerMatch =
      text.match(/-H\s+['"]cookie:\s*([^'"]+)['"]/i) ??
      text.match(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/i)
    if (headerMatch?.[1]) text = headerMatch[1].trim()
  }

  // Netscape cookies.txt (Get cookies.txt LOCALLY export).
  if (text.includes('\t')) {
    const pairs: MuseCookiePair[] = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed || (trimmed.startsWith('#') && !trimmed.startsWith('#HttpOnly_'))) continue
      const pair = parseNetscapeLine(trimmed)
      if (pair) pairs.push(pair)
    }
    if (pairs.length > 0) return pairs
  }

  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const pairs: MuseCookiePair[] = []
      for (const item of list) {
        const rec = asRecord(item)
        if (!rec) continue
        const name = trimmedString(rec['name'])
        const value = typeof rec['value'] === 'string' ? rec['value'] : undefined
        if (name && value) {
          const expiry = rec['expirationDate'] ?? rec['expires']
          pairs.push({
            name,
            value,
            domain: trimmedString(rec['domain']),
            path: trimmedString(rec['path']),
            secure: rec['secure'] === true,
            httpOnly: rec['httpOnly'] === true,
            expirationDate:
              typeof expiry === 'number' && expiry > 0
                ? expiry > 1e12
                  ? Math.floor(expiry / 1000)
                  : expiry
                : undefined
          })
        } else {
          for (const [key, val] of Object.entries(rec)) {
            if (typeof val === 'string' && val.trim()) pairs.push({ name: key, value: val })
          }
        }
      }
      if (pairs.length > 0) return pairs
    } catch {
      /* fall through to header parsing */
    }
  }

  text = text.replace(/^cookie:\s*/i, '')
  const pairs: MuseCookiePair[] = []
  for (const segment of text.split(/[;\n\r]+/)) {
    const idx = segment.indexOf('=')
    if (idx <= 0) continue
    const name = segment.slice(0, idx).trim().replace(/^cookie:\s*/i, '')
    const value = segment.slice(idx + 1).trim()
    if (name && value) pairs.push({ name, value })
  }
  return pairs
}

function isMuseCookieDomain(domain?: string): boolean {
  return /^(?:[\w-]+\.)*muse\.ai$/i.test(domain?.replace(/^\./, '') ?? '')
}

function setCookie(ses: Session, cookie: Cookie, expirationDate = cookie.expirationDate): Promise<void> {
  const host = cookie.domain?.replace(/^\./, '') || 'muse.ai'
  const path = cookie.path || '/'
  const url = new URL(`https://${host}`)
  url.pathname = path
  return ses.cookies.set({
    url: url.href,
    path,
    name: cookie.name,
    value: cookie.value,
    domain: cookie.hostOnly ? undefined : cookie.domain,
    secure: cookie.secure,
    httpOnly: cookie.httpOnly,
    sameSite: cookie.sameSite,
    expirationDate
  })
}

function cookieKey(cookie: Cookie): string {
  return JSON.stringify([cookie.domain, cookie.path, cookie.name])
}

/** 'rejected' only on explicit 401/403 or ok:false; transient errors are inconclusive. */
async function verifySession(ses: Session): Promise<'ok' | 'rejected' | 'inconclusive'> {
  try {
    const res = await ses.fetch(`${MUSE_ORIGIN}/api/auth/check`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Origin: MUSE_ORIGIN,
        Referer: `${MUSE_ORIGIN}/`
      },
      body: '{}',
      signal: AbortSignal.timeout(15_000)
    })
    if (res.status === 401 || res.status === 403) return 'rejected'
    if (res.ok) {
      try {
        const json = (await res.json()) as { ok?: boolean }
        if (json && json.ok === false) return 'rejected'
      } catch {
        /* ignore */
      }
      return 'ok'
    }
    return 'inconclusive'
  } catch {
    return 'inconclusive'
  }
}

export async function importMuseCookies(
  accountId: string,
  rawInput: string
): Promise<MuseCookieImportResult> {
  const pairs = parseMuseCookieInput(rawInput).filter(
    (pair) => !pair.domain || isMuseCookieDomain(pair.domain)
  )
  if (!hasNonEmptyHatchSession(pairs)) {
    throw new Error('未检测到 Muse 会话 Cookie（需含 hatch_sess），请确认复制的是 muse.ai 的 Cookie')
  }

  await applyProxyToPartition(accountId)
  const ses = electronSession.fromPartition(partitionForAccount(accountId))
  const before = (await ses.cookies.get({})).filter((cookie) => isMuseCookieDomain(cookie.domain))
  const fallbackExpiry = Math.floor(Date.now() / 1000) + 86400 * 30
  let verified: MuseCookieImportResult | undefined
  try {
    for (const cookie of before) {
      if (cookie.name === SESSION_COOKIE) await setCookie(ses, cookie, 1).catch(() => undefined)
    }
    let wrote = false
    for (const pair of pairs) {
      const domain = pair.domain?.trim() || '.muse.ai'
      try {
        await setCookie(ses, {
          name: pair.name,
          value: pair.value,
          domain,
          hostOnly: false,
          path: pair.path?.startsWith('/') ? pair.path : '/',
          secure: pair.secure ?? true,
          httpOnly: pair.httpOnly ?? pair.name === SESSION_COOKIE,
          session: false,
          sameSite: 'lax',
          expirationDate: pair.expirationDate ?? fallbackExpiry
        })
        wrote = true
      } catch {
        /* Other entries in a browser export may still be usable. */
      }
    }
    if (wrote) {
      const verdict = await verifySession(ses)
      if (verdict === 'ok') verified = { signedIn: true }
      else if (verdict === 'inconclusive') verified = { signedIn: true, inconclusive: true }
    }
    if (!verified) {
      throw new Error('Muse 登录态无效或已失效，请重新登录后复制 Cookie 再导入')
    }
    return verified
  } finally {
    if (!verified) {
      const after = (await ses.cookies.get({}).catch(() => [] as Cookie[])).filter((cookie) =>
        isMuseCookieDomain(cookie.domain)
      )
      const original = new Map(before.map((cookie) => [cookieKey(cookie), cookie]))
      const current = new Map(after.map((cookie) => [cookieKey(cookie), cookie]))
      for (const [key, cookie] of current) {
        if (!original.has(key)) await setCookie(ses, cookie, 1).catch(() => undefined)
      }
      for (const [key, cookie] of original) {
        if (JSON.stringify(cookie) !== JSON.stringify(current.get(key))) {
          await setCookie(ses, cookie).catch(() => undefined)
        }
      }
    }
    await ses.cookies.flushStore().catch(() => undefined)
  }
}
