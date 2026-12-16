/**
 * Wire protocol for the diehao-dispatch queue (Cloudflare Worker).
 * Pure helpers only — no Electron, no network — so they unit-test directly.
 *
 * Desktop routes (desktop passphrase, distinct from the assistant one):
 *   POST /v1/desktop/heartbeat            account/group inventory + status
 *   POST /v1/desktop/poll                 claim one task / collect cancels
 *   POST /v1/desktop/tasks/<id>/ack       two-phase claim confirmation
 *   POST /v1/desktop/tasks/<id>/result    first-write result, epoch-fenced
 *
 * Auth note: the Worker checks `Authorization: Bearer <desktop token>` on
 * desktop routes; `X-Desktop-Token` is only the registration header. We send
 * both so the desktop passphrase is presented the documented way either way.
 */
import {
  isWhitelistedProvider,
  type DispatchExecuteResult,
  type DispatchMediaEntry
} from '@shared/directDispatch'

export const POLL_INTERVAL_MS = 5_000
export const HEARTBEAT_INTERVAL_MS = 60_000
export const OUTBOX_FLUSH_INTERVAL_MS = 30_000
export const MAX_BACKOFF_MS = 60_000
/** Claimed-but-unfinished tasks held locally; poll uses claim=false at cap. */
export const MAX_CLAIMED_SLOTS = 4
/** Worker caps stored results at 100k chars; stay under it with the media block. */
export const MAX_RESULT_CHARS = 99_000
export const MAX_ERROR_CHARS = 4_000

export interface QueueTask {
  id: string
  status: string
  target_kind: 'account' | 'group'
  provider_id: string | null
  account_uuid: string | null
  group_id: string | null
  prompt: string
  cancel_requested: boolean
  epoch: number
  attempts: number
  lease_expires_at: number | null
}

export interface PollResponse {
  ok: boolean
  task: QueueTask | null
  cancel_ids: string[]
  ack_released_ids: string[]
  server_time?: number
}

export interface ResultResponse {
  ok: boolean
  applied: boolean
  /** applied | requeued | late_accepted | stale | already_terminal | not_running | late_window_expired */
  reason: string
  late?: boolean
}

export interface ResultPayload {
  taskId: string
  epoch: number
  status: 'done' | 'error' | 'cancelled'
  result: string | null
  error: string | null
  error_kind?: 'transient_pre_execution' | 'permanent'
  residual_possible?: boolean
  queuedAtMs: number
}

export interface AckRelease {
  id: string
  epoch: number
  instance_id: string
}

/**
 * Validate + normalize the queue base URL. HTTPS only; plain HTTP is allowed
 * solely for loopback so local Worker tests can run. URLs with embedded
 * credentials are rejected (the passphrase travels in headers, never URLs).
 */
export function normalizeServerUrl(raw: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed) throw new Error('请填写派活服务器地址')
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error('派活服务器地址不是合法 URL')
  }
  if (url.username || url.password) throw new Error('派活服务器地址不能带账号密码')
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('派活服务器地址必须使用 https')
  }
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/+$/, '')
}

export function validateDesktopToken(raw: string): string {
  const token = (raw ?? '').trim()
  if (token.length < 24 || token.length > 512) {
    throw new Error('桌面口令长度须为 24–512 个字符')
  }
  return token
}

/** Parse a claimed task; returns null for anything malformed (never execute it). */
export function parseQueueTask(raw: unknown): QueueTask | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const t = raw as Record<string, unknown>
  if (typeof t.id !== 'string' || !t.id) return null
  if (t.target_kind !== 'account' && t.target_kind !== 'group') return null
  if (typeof t.prompt !== 'string' || !t.prompt) return null
  if (typeof t.epoch !== 'number' || !Number.isInteger(t.epoch)) return null
  if (t.target_kind === 'account' && (typeof t.provider_id !== 'string' || typeof t.account_uuid !== 'string')) {
    return null
  }
  if (t.target_kind === 'group' && typeof t.group_id !== 'string') return null
  return {
    id: t.id,
    status: typeof t.status === 'string' ? t.status : 'running',
    target_kind: t.target_kind,
    provider_id: typeof t.provider_id === 'string' ? t.provider_id : null,
    account_uuid: typeof t.account_uuid === 'string' ? t.account_uuid : null,
    group_id: typeof t.group_id === 'string' ? t.group_id : null,
    prompt: t.prompt,
    cancel_requested: t.cancel_requested === true,
    epoch: t.epoch,
    attempts: typeof t.attempts === 'number' ? t.attempts : 0,
    lease_expires_at: typeof t.lease_expires_at === 'number' ? t.lease_expires_at : null
  }
}

/**
 * Local whitelist gate, checked before ack-execution. Returns a refusal
 * message, or null when the target may run. Group membership is checked by
 * the renderer executor against the live room (inventory can be stale).
 */
export function whitelistRefusal(task: QueueTask): string | null {
  if (task.target_kind === 'account' && !isWhitelistedProvider(task.provider_id ?? '')) {
    return `平台 ${task.provider_id ?? '(空)'} 不在直调白名单内，已拒绝执行`
  }
  return null
}

const MEDIA_KINDS = new Set(['image', 'video', 'audio', 'file'])

/** Sanitize renderer-reported media into DISPATCH-MEDIA entries. */
export function sanitizeMedia(media: DispatchMediaEntry[] | undefined): DispatchMediaEntry[] {
  if (!Array.isArray(media)) return []
  const out: DispatchMediaEntry[] = []
  for (const entry of media.slice(0, 32)) {
    if (!entry || typeof entry !== 'object') continue
    const kind = MEDIA_KINDS.has(entry.kind) ? entry.kind : 'file'
    const url = typeof entry.url === 'string' && /^https?:\/\//i.test(entry.url) ? entry.url : undefined
    out.push({
      kind,
      ...(url ? { url } : { inline: true }),
      ...(typeof entry.mime === 'string' && entry.mime ? { mime: entry.mime.slice(0, 128) } : {}),
      ...(typeof entry.name === 'string' && entry.name ? { name: entry.name.slice(0, 200) } : {}),
      ...(typeof entry.size_bytes === 'number' && Number.isFinite(entry.size_bytes) && entry.size_bytes >= 0
        ? { size_bytes: Math.floor(entry.size_bytes) }
        : {})
    })
  }
  return out
}

/**
 * Result text with the trailing media block the assistant side parses:
 *   <<<DISPATCH-MEDIA>>>
 *   {"kind":"video","url":"https://…","mime":"video/mp4","name":"…","size_bytes":123}
 *   <<<END-DISPATCH-MEDIA>>>
 */
export function buildResultText(text: string, media: DispatchMediaEntry[] | undefined): string {
  const entries = sanitizeMedia(media)
  const block = entries.length
    ? `\n\n<<<DISPATCH-MEDIA>>>\n${entries.map((e) => JSON.stringify(e)).join('\n')}\n<<<END-DISPATCH-MEDIA>>>`
    : ''
  const budget = MAX_RESULT_CHARS - block.length
  const body = text.length > budget ? `${text.slice(0, Math.max(0, budget - 24))}\n…（结果过长已截断）` : text
  return body + block
}

export function toResultPayload(
  task: Pick<QueueTask, 'id' | 'epoch'>,
  outcome: DispatchExecuteResult,
  nowMs: number
): ResultPayload {
  return {
    taskId: task.id,
    epoch: task.epoch,
    status: outcome.status,
    result: outcome.status === 'done' ? buildResultText(outcome.result ?? '', outcome.media) : null,
    error: outcome.error ? outcome.error.slice(0, MAX_ERROR_CHARS) : null,
    ...(outcome.errorKind ? { error_kind: outcome.errorKind } : {}),
    ...(outcome.residualPossible ? { residual_possible: true } : {}),
    queuedAtMs: nowMs
  }
}

/**
 * A result POST is settled (drop from outbox) when the Worker applied it or
 * fenced it out for good. Anything else (network, 5xx, auth) stays queued.
 */
export function isSettledResultReason(reason: string): boolean {
  return [
    'applied',
    'requeued',
    'late_accepted',
    'stale',
    'already_terminal',
    'not_running',
    'late_window_expired',
    'cancel_requested'
  ].includes(reason)
}

/** Strip anything token-shaped before a message reaches logs or the error list. */
export function redactSecrets(message: string, token?: string | null): string {
  let out = message
  if (token && token.length >= 8) out = out.split(token).join('[redacted]')
  return out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [redacted]')
    .replace(/x-desktop-token[:=]\s*\S+/gi, 'x-desktop-token: [redacted]')
    .slice(0, 500)
}
