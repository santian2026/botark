/**
 * Doubao protocol client bound to an Electron session partition.
 *
 * The partition is the credential store: the interactive login window
 * and the paste-import both land cookies there, and every request goes
 * through `session.fetch(..., { credentials: 'include' })` so Chromium
 * attaches them (and the per-account proxy applies). Cookie values are
 * only read back to (a) check a session exists and (b) copy the user's
 * own `device_id` / `s_v_web_id` into the completion URL. Never logged.
 */

import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { session as electronSession, type Cookie, type Session } from 'electron'
import { applyProxyToPartition } from '../muse/accountProxy'
import { SseParser } from '../sseParser'
import { partitionForAccount } from '../webContentsViewManager'
import {
  buildDoubaoChatBody,
  buildDoubaoRecentConvBody,
  collectDoubaoMedia,
  DOUBAO_ANDROID_UA,
  DOUBAO_API_ORIGIN,
  DOUBAO_APP_AID,
  DOUBAO_CHROME_UA,
  DOUBAO_DEFAULT_BOT_ID,
  DOUBAO_SESSION_KEYS,
  DOUBAO_TICKET_KEYS,
  DOUBAO_VERSION_CODE,
  DOUBAO_WEB_ORIGIN,
  doubaoWebChatUrl,
  extractDoubaoCanonicalSession,
  extractDoubaoSession,
  extractMarkdownMedia,
  findAssistantReplyInRecent,
  missingDoubaoSessionMessage,
  parseDoubaoCookieInput,
  parseDoubaoRecentConv,
  DoubaoSseAccumulator,
  type DoubaoCookiePair,
  type DoubaoMediaPart,
  type DoubaoRecentConv
} from './doubaoProtocol'

export class DoubaoApiError extends Error {
  readonly status: number
  /** True when the login session is gone and the user must sign in again. */
  readonly needsAuth: boolean

  constructor(status: number, message: string, needsAuth = false) {
    super(message)
    this.name = 'DoubaoApiError'
    this.status = status
    this.needsAuth = needsAuth
  }
}

export interface DoubaoAccountInfo {
  signedIn: boolean
  handle?: string
  displayName?: string
  avatarUrl?: string
  userId?: string
  /** Probe could not decide (rate limit / network); not a sign-out. */
  inconclusive?: boolean
}

export function sessionForAccount(accountId: string): Session {
  return electronSession.fromPartition(partitionForAccount(accountId))
}

/** Enforce per-account proxy rules before touching the network. */
export async function preparedSessionForAccount(accountId: string): Promise<Session> {
  await applyProxyToPartition(accountId, undefined, { forceDirectWhenUnconfigured: true })
  return sessionForAccount(accountId)
}

function isDoubaoCookieDomain(domain?: string): boolean {
  return /^(?:[\w-]+\.)*doubao\.com$/i.test(domain?.replace(/^\./, '') ?? '')
}

export async function listDoubaoCookies(accountId: string): Promise<Cookie[]> {
  const ses = sessionForAccount(accountId)
  const cookies = await ses.cookies.get({})
  return cookies.filter((cookie) => isDoubaoCookieDomain(cookie.domain))
}

export async function listDoubaoCookiePairs(accountId: string): Promise<DoubaoCookiePair[]> {
  const cookies = await listDoubaoCookies(accountId)
  return cookies.map((cookie) => ({
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path
  }))
}

export function looksLikeDoubaoSessionCookie(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    (DOUBAO_SESSION_KEYS as readonly string[]).includes(lower) ||
    (DOUBAO_TICKET_KEYS as readonly string[]).includes(lower)
  )
}

function webHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': DOUBAO_CHROME_UA,
    'agw-js-conv': 'str',
    ...(extra ?? {})
  }
}

function imHeaders(): Record<string, string> {
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json; encoding=utf-8',
    'User-Agent': DOUBAO_ANDROID_UA,
    'agw-js-conv': 'str'
  }
}

async function fetchJson(
  ses: Session,
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: unknown; signal?: AbortSignal; timeoutMs?: number }
): Promise<{ status: number; value: unknown; text: string }> {
  const deadline = AbortSignal.timeout(init.timeoutMs ?? 30_000)
  const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
  const response = await ses.fetch(url, {
    method: init.method ?? (init.body !== undefined ? 'POST' : 'GET'),
    credentials: 'include',
    headers: init.headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    cache: 'no-store',
    signal
  })
  const text = await response.text()
  let value: unknown = null
  if (text) {
    try {
      value = JSON.parse(text) as unknown
    } catch {
      value = null
    }
  }
  return { status: response.status, value, text }
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/**
 * Verify the partition session against the account-info endpoint.
 * 403/429/5xx and network failures are `inconclusive`, never a sign-out
 * (mirrors the Rust reference: risk control must not log the user out).
 */
export async function probeDoubaoAccount(
  accountId: string,
  signal?: AbortSignal
): Promise<DoubaoAccountInfo> {
  const pairs = await listDoubaoCookiePairs(accountId)
  if (!extractDoubaoSession(pairs)) return { signedIn: false }
  const ses = await preparedSessionForAccount(accountId)
  let result: { status: number; value: unknown }
  try {
    result = await fetchJson(
      ses,
      `${DOUBAO_WEB_ORIGIN}/passport/account/info/v2/?aid=${DOUBAO_APP_AID}`,
      { headers: webHeaders(), signal, timeoutMs: 15_000 }
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return { signedIn: false, inconclusive: true }
  }
  if (result.status === 401) return { signedIn: false }
  if (result.status === 403 || result.status === 429 || result.status >= 500) {
    return { signedIn: false, inconclusive: true }
  }
  const root = recordOf(result.value)
  const data = recordOf(root?.['data'])
  const message = stringOf(root?.['message']) ?? ''
  const userId = stringOf(data?.['user_id_str'])
  if (!/^success$/i.test(message) || !userId) return { signedIn: false }
  const displayName = stringOf(data?.['screen_name']) ?? stringOf(data?.['name'])
  const mobile = stringOf(data?.['mobile'])
  const avatarUrl = stringOf(data?.['avatar_url'])
  return {
    signedIn: true,
    userId,
    displayName,
    handle: mobile ?? displayName ?? userId,
    ...(avatarUrl && /^https?:\/\//.test(avatarUrl) ? { avatarUrl } : {})
  }
}

function cookieKey(cookie: Cookie): string {
  return JSON.stringify([cookie.domain, cookie.path, cookie.name])
}

function setDoubaoCookie(
  ses: Session,
  cookie: Cookie,
  expirationDate = cookie.expirationDate
): Promise<void> {
  const host = cookie.domain?.replace(/^\./, '') || 'www.doubao.com'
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

/**
 * Paste-import fallback: stage the pasted cookies into the partition,
 * verify with the account-info probe, and roll back to the previous
 * cookies when verification fails (same contract as Hark import).
 * A canonical session token backfills sessionid/sid_tt/sessionid_ss;
 * ticket markers (`d_ticket`) are stored as-is and never substituted.
 */
export async function importDoubaoCredentials(
  accountId: string,
  rawInput: string
): Promise<DoubaoAccountInfo> {
  const pairs = parseDoubaoCookieInput(rawInput)
  if (!extractDoubaoSession(pairs)) {
    throw new DoubaoApiError(400, missingDoubaoSessionMessage(pairs))
  }
  const canonical = extractDoubaoCanonicalSession(pairs)
  const staged = [...pairs]
  if (canonical) {
    for (const name of ['sessionid', 'sid_tt', 'sessionid_ss']) {
      if (!staged.some((pair) => pair.name.toLowerCase() === name)) {
        staged.push({ name, value: canonical, domain: '.doubao.com', path: '/' })
      }
    }
  }

  const ses = await preparedSessionForAccount(accountId)
  const before = await listDoubaoCookies(accountId)
  const expirationDate = Math.floor(Date.now() / 1000) + 86400 * 30
  let verified: DoubaoAccountInfo | undefined
  try {
    // Verify the staged credentials independently of any prior session.
    for (const cookie of before) {
      if (looksLikeDoubaoSessionCookie(cookie.name)) {
        await setDoubaoCookie(ses, cookie, 1).catch(() => undefined)
      }
    }
    let wrote = false
    for (const pair of staged) {
      const domain = pair.domain?.trim() || '.doubao.com'
      if (!isDoubaoCookieDomain(domain)) continue
      try {
        await setDoubaoCookie(ses, {
          name: pair.name,
          value: pair.value,
          domain,
          hostOnly: false,
          path: pair.path?.startsWith('/') ? pair.path : '/',
          secure: true,
          httpOnly: looksLikeDoubaoSessionCookie(pair.name),
          session: false,
          sameSite: 'lax',
          expirationDate
        })
        wrote = true
      } catch {
        /* Other entries in a browser export may still be usable. */
      }
    }
    if (wrote) {
      const probe = await probeDoubaoAccount(accountId)
      if (probe.signedIn) verified = probe
      else if (probe.inconclusive) {
        // Session cookie present but the probe was rate-limited: keep the
        // import and let the next connect() decide, rather than rolling
        // back a probably-good login.
        verified = { signedIn: true, inconclusive: true }
      }
    }
    if (!verified) {
      throw new DoubaoApiError(401, '豆包登录态无效或已失效，请重新登录或导入 Cookie', true)
    }
    return verified
  } finally {
    if (!verified) {
      const after = await listDoubaoCookies(accountId).catch(() => [] as Cookie[])
      const original = new Map(before.map((cookie) => [cookieKey(cookie), cookie]))
      const current = new Map(after.map((cookie) => [cookieKey(cookie), cookie]))
      for (const [key, cookie] of current) {
        if (!original.has(key)) await setDoubaoCookie(ses, cookie, 1).catch(() => undefined)
      }
      for (const [key, cookie] of original) {
        if (JSON.stringify(cookie) !== JSON.stringify(current.get(key))) {
          await setDoubaoCookie(ses, cookie).catch(() => undefined)
        }
      }
    }
    await ses.cookies.flushStore().catch(() => undefined)
  }
}

export async function clearDoubaoAccount(accountId: string): Promise<void> {
  const ses = sessionForAccount(accountId)
  await ses
    .clearStorageData({
      storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cachestorage']
    })
    .catch(() => undefined)
  await ses.cookies.flushStore().catch(() => undefined)
}

async function fetchLaunchBotId(ses: Session, signal?: AbortSignal): Promise<string> {
  try {
    const { value } = await fetchJson(
      ses,
      `${DOUBAO_API_ORIGIN}/alice/user/launch/core?aid=${DOUBAO_APP_AID}`,
      { headers: webHeaders(), body: {}, signal, timeoutMs: 15_000 }
    )
    const botId = stringOf(recordOf(recordOf(value)?.['data'])?.['assistant_bot_id'])
    return botId ?? DOUBAO_DEFAULT_BOT_ID
  } catch {
    return DOUBAO_DEFAULT_BOT_ID
  }
}

async function pullRecentConv(
  ses: Session,
  limit: number,
  signal?: AbortSignal
): Promise<DoubaoRecentConv> {
  const url =
    `${DOUBAO_API_ORIGIN}/im/chain/recent_conv?aid=${DOUBAO_APP_AID}` +
    `&device_platform=android&version_code=${DOUBAO_VERSION_CODE}`
  const { status, value } = await fetchJson(ses, url, {
    headers: imHeaders(),
    body: buildDoubaoRecentConvBody(randomUUID(), limit),
    signal,
    timeoutMs: 30_000
  })
  if (status === 401 || status === 403) {
    throw new DoubaoApiError(status, `豆包会话已失效 (HTTP ${status})`, true)
  }
  const root = recordOf(value)
  const statusCode =
    typeof root?.['status_code'] === 'number'
      ? root['status_code']
      : typeof root?.['code'] === 'number'
        ? root['code']
        : 0
  if (statusCode === 710012001 || statusCode === 710012002) {
    throw new DoubaoApiError(401, `豆包登录态已失效 (${statusCode})`, true)
  }
  if (statusCode !== 0) {
    const message = stringOf(root?.['status_message']) ?? stringOf(root?.['message']) ?? '拉取会话失败'
    throw new DoubaoApiError(status || 502, `豆包会话接口异常 (${statusCode}): ${message}`)
  }
  const conv = parseDoubaoRecentConv(value)
  if (!conv.botId) conv.botId = await fetchLaunchBotId(ses, signal)
  return conv
}

export interface DoubaoSendOptions {
  prompt: string
  /** Platform conversation id from a previous turn, when known. */
  conversationId?: string
  clearContext?: boolean
  signal?: AbortSignal
  /** Fired once the completion request is accepted (HTTP 2xx streaming). */
  onAccepted?: () => void
  /** Streaming reply snapshot (full text so far + media so far). */
  onDelta?: (text: string, media: DoubaoMediaPart[]) => void
}

export interface DoubaoSendResult {
  text: string
  media: DoubaoMediaPart[]
  conversationId?: string
  questionId?: string
}

const SEND_TIMEOUT_MS = 300_000

/**
 * Send one message and stream the reply. Conversation resolution mirrors
 * the Rust reference (continue the account's most recent conversation)
 * unless BotArk already stored a platform conversation id for this bot,
 * in which case that conversation is continued directly.
 */
export async function sendDoubaoMessage(
  accountId: string,
  opts: DoubaoSendOptions
): Promise<DoubaoSendResult> {
  opts.signal?.throwIfAborted()
  const pairs = await listDoubaoCookiePairs(accountId)
  if (!extractDoubaoSession(pairs)) {
    throw new DoubaoApiError(401, missingDoubaoSessionMessage(pairs), true)
  }
  const ses = await preparedSessionForAccount(accountId)

  let conversationId = opts.conversationId?.trim() || ''
  let sectionId = ''
  let botId = ''
  try {
    const recent = await pullRecentConv(ses, 10, opts.signal)
    botId = recent.botId
    if (!conversationId) {
      conversationId = recent.conversationId
      sectionId = recent.sectionId
    } else if (recent.conversationId === conversationId) {
      sectionId = recent.sectionId
    }
  } catch (error) {
    if (error instanceof DoubaoApiError && error.needsAuth) throw error
    if (opts.signal?.aborted) throw error
    // Non-auth failure pulling recent conv: fall back to the default bot
    // and let the completion call create/continue a conversation. The
    // reply still works; only context continuity may degrade.
    botId = await fetchLaunchBotId(ses, opts.signal)
  }
  if (!botId) botId = DOUBAO_DEFAULT_BOT_ID

  const nowMs = Date.now()
  const startedSec = Math.floor(nowMs / 1000)
  const localMessageId = randomUUID().toUpperCase()
  const body = buildDoubaoChatBody({
    prompt: opts.prompt,
    botId,
    conversationId: conversationId || undefined,
    sectionId: sectionId || undefined,
    clearContext: opts.clearContext,
    nowMs,
    localMessageId,
    blockId: randomUUID()
  })

  const deadline = AbortSignal.timeout(SEND_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline
  let response: Response
  try {
    response = await ses.fetch(doubaoWebChatUrl(pairs), {
      method: 'POST',
      credentials: 'include',
      headers: webHeaders({
        Accept: 'text/event-stream',
        Origin: DOUBAO_WEB_ORIGIN,
        Referer: `${DOUBAO_WEB_ORIGIN}/chat/`
      }),
      body: JSON.stringify(body),
      cache: 'no-store',
      signal
    })
  } catch (error) {
    if (opts.signal?.aborted) throw error
    const detail = error instanceof Error ? error.message : String(error)
    throw new DoubaoApiError(0, `发送豆包消息失败: ${detail}`)
  }

  if (response.status === 401 || response.status === 403) {
    await response.text().catch(() => '')
    throw new DoubaoApiError(
      response.status,
      `豆包登录已过期 (HTTP ${response.status})`,
      true
    )
  }
  if (response.status >= 400) {
    const errBody = await response.text().catch(() => '')
    if (errBody.includes('710012001')) {
      throw new DoubaoApiError(401, '豆包登录态已失效 (710012001)', true)
    }
    throw new DoubaoApiError(
      response.status,
      `豆包对话请求异常 (HTTP ${response.status}): ${errBody.slice(0, 180)}`
    )
  }

  opts.onAccepted?.()

  const acc = new DoubaoSseAccumulator()
  const parser = new SseParser(() => new Error('豆包 SSE 帧过大'))
  const emitDelta = () => {
    const text = acc.combinedText()
    if (text || acc.media.length > 0) opts.onDelta?.(text, [...acc.media])
  }
  const feed = (chunk: string) => {
    for (const frame of parser.feed(chunk)) {
      if (acc.pushEvent(frame.event, frame.data)) emitDelta()
      if (acc.finished) break
    }
  }

  try {
    if (response.body) {
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) feed(decoder.decode(value, { stream: true }))
        if (acc.finished) {
          await reader.cancel().catch(() => undefined)
          break
        }
      }
      const tail = decoder.decode()
      if (tail) feed(tail)
    } else {
      feed(await response.text())
    }
    for (const frame of parser.flush()) {
      if (acc.pushEvent(frame.event, frame.data)) emitDelta()
    }
  } catch (error) {
    if (opts.signal?.aborted) throw error
    if (!acc.combinedText() && acc.media.length === 0) {
      const detail = error instanceof Error ? error.message : String(error)
      throw new DoubaoApiError(0, `读取豆包流式响应失败: ${detail}`)
    }
    // Partial reply already streamed; fall through with what we have.
  }

  if (acc.errorCode === 710012001 || acc.errorCode === 710012002) {
    throw new DoubaoApiError(401, `豆包登录态已失效 (${acc.errorCode})`, true)
  }
  if (acc.errorMessage && !acc.combinedText() && acc.media.length === 0) {
    if (/ineligible/i.test(acc.errorMessage)) {
      throw new DoubaoApiError(
        403,
        `豆包拒绝了该请求（${acc.errorMessage}）：网页登录态与接口不匹配或账号受限，` +
          '请在浏览器豆包网页确认能正常对话后重新登录或导入 Cookie'
      )
    }
    throw new DoubaoApiError(502, acc.errorMessage)
  }

  let finalText = acc.combinedText()
  const media: DoubaoMediaPart[] = [...acc.media]
  if (!finalText) {
    // SSE can end without text (e.g. media-only or cache replay); the
    // finished reply lands in recent-conv shortly after.
    for (let attempt = 0; attempt < 3 && !opts.signal?.aborted; attempt++) {
      await delay(1000, undefined, { signal: opts.signal }).catch(() => undefined)
      try {
        const snap = await pullRecentConv(ses, 6, opts.signal)
        const found = findAssistantReplyInRecent(snap.messages, acc.questionId, startedSec)
        if (found) {
          if (found.text) finalText = found.text
          for (const item of found.media) {
            if (!media.some((existing) => existing.path === item.path)) media.push(item)
          }
          break
        }
      } catch {
        /* retry */
      }
    }
  }
  for (const item of extractMarkdownMedia(finalText)) {
    if (!media.some((existing) => existing.path === item.path)) media.push(item)
  }
  // Final sweep in case media only appeared in the full text payload.
  collectDoubaoMedia(finalText, media)

  if (!finalText && media.length === 0) {
    throw new DoubaoApiError(502, '豆包未返回有效文本内容')
  }

  return {
    text: finalText,
    media,
    conversationId: acc.conversationId || conversationId || undefined,
    questionId: acc.questionId
  }
}
