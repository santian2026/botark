/**
 * Doubao (豆包) web protocol — pure helpers, no Electron imports.
 *
 * Ported from the user's own diehao-dispatch `protocol_xiaodou.rs`
 * (request body, SSE accumulator, media extraction, session-cookie
 * recognition). Keep this file free of Electron so it stays unit-testable
 * and upstream merges stay confined to `src/main/doubao/`.
 *
 * Deliberate non-goals / assumptions:
 * - No fabricated `fp`, `a_bogus`, `msToken` or device ids: `msToken`
 *   stays empty and `device_id` / `web_id` are only sent when they come
 *   from the user's own cookies (forged values trip risk control, and
 *   signing requests to evade platform checks is out of scope).
 * - The web completion endpoint is `www.doubao.com/chat/completion`
 *   with `aid=497858&samantha_web=1`, matching a web login session.
 *   The Android aid (1068172) is only used for the account-info and
 *   recent-conversation probes, exactly as in the Rust reference.
 * - Media kinds collapse to BotArk's `image | file`: video/audio URLs
 *   are surfaced as `file` parts carrying the original URL + mime type.
 */

export const DOUBAO_WEB_ORIGIN = 'https://www.doubao.com'
export const DOUBAO_API_ORIGIN = 'https://api-normal.doubao.com'
export const DOUBAO_CHAT_URL = `${DOUBAO_WEB_ORIGIN}/chat/`
export const DOUBAO_LOGIN_URL = DOUBAO_CHAT_URL
/** Web aid for chat completion (matches a web login session). */
export const DOUBAO_WEB_AID = '497858'
/** App aid used by account-info / recent-conversation probes. */
export const DOUBAO_APP_AID = '1068172'
export const DOUBAO_VERSION_CODE = '16000040'
export const DOUBAO_DEFAULT_BOT_ID = '7234781073513644036'
export const DOUBAO_LOCAL_CONV_ID = 'gateway_source_conversation:xiaodou_chat'
export const DOUBAO_ANDROID_UA = 'com.larus.doubaom/16000040 (Linux; U; Android 14; zh_CN)'
export const DOUBAO_CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

/**
 * Session cookie names, in priority order. `sessionid` is HttpOnly, so
 * exports that only carry non-HttpOnly cookies may only have
 * `sid_guard` / `sid_ucp_v1` / `multi_sids`; recognizing them avoids a
 * false "missing login cookie" — the server still verifies liveness.
 */
export const DOUBAO_SESSION_KEYS = [
  'sessionid',
  'sid_tt',
  'sessionid_ss',
  'sid_ucp_v1',
  'ssid_ucp_v1',
  'sid_guard',
  'multi_sids',
  'session_id'
] as const

/**
 * Web login ticket markers. Presence means "probably signed in" only;
 * the value is not a session token and must never be substituted for
 * `sessionid`.
 */
export const DOUBAO_TICKET_KEYS = ['d_ticket', 'd_session_id'] as const

export interface DoubaoMediaPart {
  kind: 'image' | 'file'
  /** Original media URL (video/audio included, mapped to `file`). */
  path: string
  name?: string
  mimeType?: string
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): JsonRecord | undefined {
  return isRecord(value) ? value : undefined
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function trimmedString(value: unknown): string | undefined {
  const text = asString(value)?.trim()
  return text ? text : undefined
}

/** Clean a raw session-cookie value (`multi_sids` / `sid_guard` shapes). */
export function cleanDoubaoSessionValue(raw: string): string | undefined {
  const decoded = raw
    .trim()
    .replace(/^"+|"+$/g, '')
    .trim()
    .replace(/%7c/gi, '|')
    .replace(/%3a/gi, ':')
  // multi_sids: uid:token|uid2:token2 -> token; sid_guard: token|ts|.. -> token
  const first = (decoded.split('|')[0] ?? '').trim()
  const colon = first.lastIndexOf(':')
  let token = first
  if (colon > 0) {
    const uid = first.slice(0, colon)
    const rest = first.slice(colon + 1).trim()
    if (/^\d+$/.test(uid) && rest) token = rest
  }
  if (!token || /^null$/i.test(token) || /^undefined$/i.test(token)) return undefined
  return token
}

export interface DoubaoCookiePair {
  name: string
  value: string
  domain?: string
  path?: string
}

/**
 * Parse pasted credentials into cookie pairs. Accepts a `Cookie:` header,
 * a bare `a=b; c=d` string, a JSON cookie array/object (Cookie-Editor
 * style), or a cURL command containing a cookie header. Values are never
 * logged by callers.
 */
export function parseDoubaoCookieInput(rawInput: string): DoubaoCookiePair[] {
  let text = rawInput.trim()
  if (!text) return []

  // cURL: pull the cookie header / -b argument out, then parse as header.
  if (/^curl\b/i.test(text)) {
    const headerMatch =
      text.match(/-H\s+['"]cookie:\s*([^'"]+)['"]/i) ??
      text.match(/(?:-b|--cookie)\s+['"]([^'"]+)['"]/i)
    if (headerMatch?.[1]) text = headerMatch[1].trim()
  }

  if (text.startsWith('[') || text.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(text)
      const list = Array.isArray(parsed) ? parsed : [parsed]
      const pairs: DoubaoCookiePair[] = []
      for (const item of list) {
        const rec = asRecord(item)
        if (!rec) continue
        const name = trimmedString(rec['name'])
        const value = asString(rec['value'])
        if (name && value) {
          pairs.push({
            name,
            value,
            domain: trimmedString(rec['domain']),
            path: trimmedString(rec['path'])
          })
        } else {
          // Plain { sessionid: "...", d_ticket: "..." } maps.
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
  const pairs: DoubaoCookiePair[] = []
  for (const segment of text.split(/[;\n\r]+/)) {
    const idx = segment.indexOf('=')
    if (idx <= 0) continue
    const name = segment.slice(0, idx).trim().replace(/^cookie:\s*/i, '')
    const value = segment.slice(idx + 1).trim()
    if (name && value) pairs.push({ name, value })
  }
  return pairs
}

function sessionFromPairs(
  pairs: readonly DoubaoCookiePair[],
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    for (const pair of pairs) {
      if (pair.name.toLowerCase() === key) {
        const cleaned = cleanDoubaoSessionValue(pair.value)
        if (cleaned) return cleaned
      }
    }
  }
  return undefined
}

/** True session token (may backfill sessionid/sid_tt/sessionid_ss). */
export function extractDoubaoCanonicalSession(
  pairs: readonly DoubaoCookiePair[]
): string | undefined {
  return sessionFromPairs(pairs, DOUBAO_SESSION_KEYS)
}

/** Any sign of a login: true session first, then ticket markers. */
export function extractDoubaoSession(pairs: readonly DoubaoCookiePair[]): string | undefined {
  return (
    extractDoubaoCanonicalSession(pairs) ?? sessionFromPairs(pairs, DOUBAO_TICKET_KEYS)
  )
}

export function doubaoCookieNames(pairs: readonly DoubaoCookiePair[]): string[] {
  const names: string[] = []
  for (const pair of pairs) {
    if (pair.name && !names.includes(pair.name)) names.push(pair.name)
  }
  return names.slice(0, 40)
}

export function missingDoubaoSessionMessage(pairs: readonly DoubaoCookiePair[]): string {
  const names = doubaoCookieNames(pairs)
  if (names.length === 0) return '缺少豆包登录 Cookie（未读到任何 Cookie）'
  return (
    `缺少豆包登录 Cookie（已读到 ${names.length} 个 Cookie 名：${names.join(',')}；` +
    '导出里需含 sessionid 或 d_ticket，请确认浏览器已登录豆包后重新复制全部 Cookie）'
  )
}

export function cookieValue(
  pairs: readonly DoubaoCookiePair[],
  name: string
): string | undefined {
  for (const pair of pairs) {
    if (pair.name === name && pair.value.trim()) return pair.value.trim()
  }
  return undefined
}

/**
 * Web chat completion URL. `device_id` / `web_id` come from the user's
 * own cookies when present and are omitted otherwise — never invented.
 */
export function doubaoWebChatUrl(pairs: readonly DoubaoCookiePair[]): string {
  const url = new URL(`${DOUBAO_WEB_ORIGIN}/chat/completion`)
  url.searchParams.set('aid', DOUBAO_WEB_AID)
  url.searchParams.set('samantha_web', '1')
  url.searchParams.set('doubao_pc_version', '3.41.4')
  url.searchParams.set('msToken', '')
  const deviceId = cookieValue(pairs, 'device_id')
  if (deviceId) url.searchParams.set('device_id', deviceId)
  const webId = cookieValue(pairs, 's_v_web_id') ?? cookieValue(pairs, 'web_id')
  if (webId) { url.searchParams.set('web_id', webId); url.searchParams.set('tea_uuid', webId) }
  return url.toString()
}

export interface DoubaoChatBodyOptions {
  prompt: string
  botId: string
  conversationId?: string
  sectionId?: string
  clearContext?: boolean
  nowMs: number
  localMessageId: string
  blockId: string
}

/** Chat completion request body, mirroring the Rust reference 1:1. */
export function buildDoubaoChatBody(opts: DoubaoChatBodyOptions): JsonRecord {
  const clientMeta: JsonRecord = {
    local_conversation_id: DOUBAO_LOCAL_CONV_ID,
    bot_id: opts.botId
  }
  if (opts.conversationId) clientMeta['conversation_id'] = opts.conversationId
  if (opts.sectionId) {
    clientMeta['last_section_id'] = opts.sectionId
    clientMeta['section_id'] = opts.sectionId
  }
  return {
    client_meta: clientMeta,
    messages: [
      {
        local_message_id: opts.localMessageId,
        content_block: [
          {
            block_type: 10000,
            content: { text_block: { text: opts.prompt } },
            block_id: opts.blockId,
            parent_id: '',
            meta_info: [],
            append_fields: []
          }
        ],
        message_status: 0
      }
    ],
    option: {
      send_message_scene: 'keyboard',
      create_time_ms: opts.nowMs,
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: 1,
      tts_switch: false,
      need_deep_think: 0,
      click_clear_context: opts.clearContext ?? false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      disable_sse_cache: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: opts.localMessageId,
      need_create_conversation: !opts.conversationId,
      conversation_init_option: {}
    },
    ext: { client_report_scene: 'gui' }
  }
}

export function buildDoubaoRecentConvBody(sequenceId: string, limit: number): JsonRecord {
  return {
    cmd: 3200,
    sequence_id: sequenceId,
    version: '1',
    channel: 1,
    uplink_body: { pull_recent_conv_chain_uplink_body: { limit } }
  }
}

export interface DoubaoRecentConv {
  conversationId: string
  sectionId: string
  botId: string
  messages: unknown[]
}

/** Extract conversation/section/bot ids from a recent-conv payload. */
export function parseDoubaoRecentConv(payload: unknown): DoubaoRecentConv {
  const root = asRecord(payload)
  const messages =
    asArray(
      asRecord(asRecord(root?.['downlink_body'])?.['pull_recent_conv_chain_downlink_body'])?.[
        'messages'
      ]
    ) ?? []
  let conversationId = ''
  let sectionId = ''
  let botId = ''
  for (const raw of messages) {
    const msg = asRecord(raw)
    if (!msg) continue
    if (!conversationId) {
      const value = trimmedString(msg['conversation_id'])
      if (value && value !== '0') conversationId = value
    }
    if (!sectionId) {
      const value = trimmedString(msg['section_id'])
      if (value && value !== '0') sectionId = value
    }
    if (!botId && msg['user_type'] === 2) {
      const value = trimmedString(msg['sender_id'])
      if (value && value !== '0') botId = value
    }
  }
  return { conversationId, sectionId, botId, messages }
}

/** Text from `content_block[]` (text/code blocks, JSON-string content). */
export function extractTextFromBlocks(blocks: readonly unknown[]): string {
  const parts: string[] = []
  for (const raw of blocks) {
    const block = asRecord(raw)
    if (!block) continue
    const blockType = typeof block['block_type'] === 'number' ? block['block_type'] : 0
    const content = block['content']
    const contentRec = asRecord(content)
    const text = asString(asRecord(contentRec?.['text_block'])?.['text'])
    if (text) {
      parts.push(text)
      continue
    }
    const codeBlock = asRecord(contentRec?.['code_block'])
    const code = asString(codeBlock?.['code'])
    if (code) {
      const lang = asString(codeBlock?.['language']) ?? ''
      parts.push(`\n\`\`\`${lang}\n${code}\n\`\`\`\n`)
      continue
    }
    if (blockType === 10000) {
      const direct = asString(block['text'])
      if (direct) {
        parts.push(direct)
        continue
      }
    }
    const contentText = asString(content)
    if (contentText) {
      const trimmed = contentText.trim()
      if (trimmed.startsWith('{')) {
        try {
          const inner = asRecord(JSON.parse(trimmed) as unknown)
          const innerCode = asString(inner?.['code'])
          if (innerCode) {
            const lang = asString(inner?.['language']) ?? ''
            parts.push(`\n\`\`\`${lang}\n${innerCode}\n\`\`\`\n`)
          } else {
            const innerText = asString(inner?.['text'])
            if (innerText) parts.push(innerText)
          }
        } catch {
          /* not JSON content */
        }
      } else if (contentText) {
        parts.push(contentText)
      }
    }
  }
  return parts.join('')
}

export function extractTextFromMessageObj(msg: unknown): string {
  const rec = asRecord(msg)
  if (!rec) return ''
  const blocks = asArray(rec['content_block'])
  if (blocks) {
    const text = extractTextFromBlocks(blocks)
    if (text.trim()) return text
  }
  const content = rec['content']
  const contentText = asString(content)
  if (contentText) {
    const trimmed = contentText.trim()
    if (trimmed.startsWith('{')) {
      try {
        const inner = asRecord(JSON.parse(trimmed) as unknown)
        const code = asString(inner?.['code'])
        if (code) {
          const lang = asString(inner?.['language']) ?? ''
          return `\n\`\`\`${lang}\n${code}\n\`\`\`\n`
        }
        const text = asString(inner?.['text'])
        if (text) return text
      } catch {
        /* not JSON content */
      }
    } else if (trimmed) {
      return trimmed
    }
  } else {
    const text = asString(asRecord(content)?.['text'])
    if (text) return text
  }
  return ''
}

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.avif']
const VIDEO_EXTS = ['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']
const AUDIO_EXTS = ['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac']
const DOC_EXTS = [
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md',
  '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.log', '.html', '.htm'
]
const ARCHIVE_EXTS = ['.zip', '.tar', '.gz', '.tgz', '.7z', '.rar', '.dmg', '.exe', '.apk', '.ipa']

function urlPathLower(url: string): string {
  try {
    return new URL(url).pathname.toLowerCase()
  } catch {
    return url.split(/[?#]/)[0]?.toLowerCase() ?? ''
  }
}

function hasAnyExt(candidate: string, exts: readonly string[]): boolean {
  return exts.some((ext) => candidate.endsWith(ext))
}

export type DoubaoMediaKind = 'image' | 'video' | 'audio' | 'document' | 'file'

export function classifyDoubaoMediaKind(
  url: string,
  mime?: string,
  name?: string
): DoubaoMediaKind {
  const mimeLow = mime?.trim().toLowerCase()
  if (mimeLow) {
    if (mimeLow.startsWith('image/')) return 'image'
    if (mimeLow.startsWith('video/')) return 'video'
    if (mimeLow.startsWith('audio/')) return 'audio'
    if (
      mimeLow.startsWith('text/') ||
      /pdf|json|xml|yaml|csv|word|document|spreadsheet|excel|presentation|powerpoint|msword/.test(
        mimeLow
      )
    ) {
      return 'document'
    }
  }
  const urlLow = url.trim().toLowerCase()
  if (urlLow.startsWith('data:image/')) return 'image'
  if (urlLow.startsWith('data:video/')) return 'video'
  if (urlLow.startsWith('data:audio/')) return 'audio'
  if (urlLow.startsWith('data:text/') || urlLow.startsWith('data:application/pdf')) {
    return 'document'
  }
  const nameLow = name?.trim().toLowerCase() ?? ''
  const pathLow = urlPathLower(url)
  for (const candidate of [nameLow, pathLow]) {
    if (!candidate) continue
    if (hasAnyExt(candidate, IMAGE_EXTS)) return 'image'
    if (hasAnyExt(candidate, VIDEO_EXTS)) return 'video'
    if (hasAnyExt(candidate, AUDIO_EXTS)) return 'audio'
    if (hasAnyExt(candidate, DOC_EXTS)) return 'document'
    if (hasAnyExt(candidate, ARCHIVE_EXTS)) return 'file'
  }
  return 'file'
}

const MAX_MEDIA = 16

function pushUniqueMedia(
  out: DoubaoMediaPart[],
  url: string,
  kind: DoubaoMediaKind,
  mimeType?: string,
  name?: string
): void {
  const cleanUrl = url.trim()
  const low = cleanUrl.toLowerCase()
  const safeData =
    low.startsWith('data:image/') ||
    low.startsWith('data:video/') ||
    low.startsWith('data:audio/') ||
    low.startsWith('data:application/pdf')
  if (!(low.startsWith('https://') || low.startsWith('http://') || safeData)) return
  // BotArk media parts are image|file only; video/audio ride as file+URL.
  const mappedKind: DoubaoMediaPart['kind'] = kind === 'image' ? 'image' : 'file'
  const existing = out.find((item) => item.path === cleanUrl)
  if (existing) {
    if (!existing.name && name) existing.name = name
    if (!existing.mimeType && mimeType) existing.mimeType = mimeType
    if (existing.kind === 'file' && mappedKind === 'image') existing.kind = 'image'
    return
  }
  if (out.length >= MAX_MEDIA) return
  // Signed CDN URLs often carry no extension; a mime hint lets the
  // renderer pick its video/audio player for `file` parts.
  const effectiveMime =
    mimeType ??
    (kind === 'video' ? 'video/mp4' : kind === 'audio' ? 'audio/mpeg' : undefined)
  out.push({
    kind: mappedKind,
    path: cleanUrl,
    ...(name ? { name } : {}),
    ...(effectiveMime ? { mimeType: effectiveMime } : {})
  })
}

function firstNonemptyStr(rec: JsonRecord, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = trimmedString(rec[key])
    if (value) return value
  }
  return undefined
}

/**
 * Recursively collect media URLs from an arbitrary Doubao JSON payload:
 * video keys first, original image over preview, `url_list`, generic file
 * keys, and contextual `url` on explicit media containers (avatars and
 * citation links are skipped).
 */
export function collectDoubaoMedia(value: unknown, out: DoubaoMediaPart[] = [], depth = 0): DoubaoMediaPart[] {
  if (depth > 10 || out.length >= MAX_MEDIA) return out
  if (typeof value === 'string') {
    const text = value.trim()
    if ((text.startsWith('{') || text.startsWith('[')) && text.length <= 200_000) {
      try {
        collectDoubaoMedia(JSON.parse(text) as unknown, out, depth + 1)
      } catch {
        /* not embedded JSON */
      }
    }
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDoubaoMedia(item, out, depth + 1)
    return out
  }
  const rec = asRecord(value)
  if (!rec) return out

  const label = firstNonemptyStr(rec, ['file_name', 'filename', 'title', 'name'])
  const mime = firstNonemptyStr(rec, ['mime_type', 'mimeType', 'content_type'])

  for (const key of [
    'main_url', 'video_url', 'play_url', 'backup_url',
    'videoUrl', 'playUrl', 'download_url', 'downloadUrl'
  ]) {
    const url = asString(rec[key])
    if (url) pushUniqueMedia(out, url, 'video', mime, label)
  }

  const rawImageUrl = firstNonemptyStr(rec, [
    'origin_image_url', 'origin_url', 'raw_url', 'image_url'
  ])
  let pickedOriginalImage = false
  if (rawImageUrl) {
    pushUniqueMedia(out, rawImageUrl, 'image', mime, label)
    pickedOriginalImage = true
  } else {
    for (const subKey of ['image_ori', 'image_raw', 'image_preview']) {
      const subUrl = asString(asRecord(rec[subKey])?.['url'])
      if (subUrl) {
        pushUniqueMedia(out, subUrl, 'image', mime, label)
        pickedOriginalImage = subKey !== 'image_preview'
        break
      }
    }
  }

  const urlList = asArray(rec['url_list'])
  if (urlList) {
    const first = urlList.find((item): item is string => typeof item === 'string')
    if (first) {
      pushUniqueMedia(out, first, classifyDoubaoMediaKind(first, mime, label), mime, label)
    }
  }

  for (const key of ['file_url', 'fileUrl', 'publicUrl', 'signed_url']) {
    const url = asString(rec[key])
    if (url) pushUniqueMedia(out, url, classifyDoubaoMediaKind(url, mime, label), mime, label)
  }

  const genericUrl = asString(rec['url'])
  if (genericUrl) {
    const lowerUrl = genericUrl.trim().toLowerCase()
    const hasFileMeta =
      firstNonemptyStr(rec, ['file_name', 'filename']) !== undefined ||
      mime !== undefined ||
      'file_size' in rec ||
      'size' in rec
    const kind = classifyDoubaoMediaKind(genericUrl, mime, label)
    if (
      (hasFileMeta || kind !== 'file') &&
      !lowerUrl.includes('avatar') &&
      !lowerUrl.includes('headimg')
    ) {
      pushUniqueMedia(out, genericUrl, kind, mime, label)
    }
  }

  for (const [key, child] of Object.entries(rec)) {
    const keyLow = key.toLowerCase()
    if (keyLow.includes('avatar') || keyLow.includes('icon') || keyLow.includes('logo')) continue
    if (
      pickedOriginalImage &&
      ['image_preview', 'image_thumb', 'thumb_url', 'preview_url'].includes(keyLow)
    ) {
      continue
    }
    collectDoubaoMedia(child, out, depth + 1)
  }
  return out
}

function looksLikeLinkMediaUrl(url: string, name: string): boolean {
  const pathLow = urlPathLower(url)
  const nameLow = name.trim().toLowerCase()
  const urlLow = url.trim().toLowerCase()
  const exts = [...IMAGE_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS, ...DOC_EXTS, ...ARCHIVE_EXTS]
  if (hasAnyExt(pathLow, exts) || hasAnyExt(nameLow, exts)) return true
  return (
    urlLow.includes('/download') ||
    urlLow.includes('response-content-disposition=attachment') ||
    urlLow.includes('content-disposition=attachment') ||
    urlLow.includes('download=1') ||
    urlLow.includes('download=true')
  )
}

/** Media embedded in reply markdown / bare media URLs. */
export function extractMarkdownMedia(text: string): DoubaoMediaPart[] {
  const out: DoubaoMediaPart[] = []
  const seen = new Set<string>()
  const push = (url: string, kind: DoubaoMediaKind, name?: string) => {
    if (seen.has(url)) return
    seen.add(url)
    pushUniqueMedia(out, url, kind, undefined, name)
  }

  const linkPattern = /(!?)\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  for (const match of text.matchAll(linkPattern)) {
    const isImage = match[1] === '!'
    const label = (match[2] ?? '').trim()
    const url = (match[3] ?? '').trim().replace(/^<|>$/g, '')
    const allowed =
      url.startsWith('https://') ||
      url.startsWith('http://') ||
      url.startsWith('data:image/') ||
      url.startsWith('data:video/') ||
      url.startsWith('data:audio/') ||
      url.startsWith('data:application/pdf')
    if (!allowed) continue
    if (!isImage && !looksLikeLinkMediaUrl(url, label)) continue
    const inferred = classifyDoubaoMediaKind(url, undefined, label || undefined)
    push(url, isImage && inferred === 'file' ? 'image' : inferred, label || undefined)
  }

  for (const token of text.split(/[\s"'<>|`]+/)) {
    const url = token.replace(/^[([{\s]+|[)\]}，。；,;]+$/g, '')
    if (!(url.startsWith('https://') || url.startsWith('http://')) || url.length > 4000) continue
    if (!looksLikeLinkMediaUrl(url, '')) continue
    const name = url.split(/[?#]/)[0]?.split('/').pop()
    push(url, classifyDoubaoMediaKind(url), name || undefined)
  }
  return out
}

interface AccBlock {
  isCode: boolean
  language: string
  content: string
}

/**
 * SSE accumulator for chat completion frames. Feed `(event, data)` pairs;
 * returns true when the combined reply text changed.
 */
export class DoubaoSseAccumulator {
  questionId: string | undefined
  conversationId: string | undefined
  readonly media: DoubaoMediaPart[] = []
  finished = false
  errorCode: number | undefined
  errorMessage: string | undefined

  private readonly blockOrder: string[] = []
  private readonly blocks = new Map<string, AccBlock>()
  private fullText = ''

  private upsertBlockText(blockId: string, text: string, overwrite: boolean): void {
    if (!text) return
    const key = blockId.trim() || '__default__'
    if (!this.blockOrder.includes(key)) this.blockOrder.push(key)
    const entry = this.blocks.get(key) ?? { isCode: false, language: '', content: '' }
    this.blocks.set(key, entry)
    if (overwrite || !entry.content) entry.content = text
    else if (text.startsWith(entry.content) && text.length >= entry.content.length) {
      entry.content = text
    } else entry.content += text
  }

  private upsertCodeBlock(blockId: string, language: string, code: string): void {
    if (!code && !language.trim()) return
    const key = blockId.trim() || '__default__'
    if (!this.blockOrder.includes(key)) this.blockOrder.push(key)
    const entry = this.blocks.get(key) ?? { isCode: false, language: '', content: '' }
    this.blocks.set(key, entry)
    entry.isCode = true
    if (language.trim()) entry.language = language.trim()
    if (!code) return
    if (!entry.content) entry.content = code
    else if (code.startsWith(entry.content) && code.length >= entry.content.length) {
      entry.content = code
    } else entry.content += code
  }

  combinedText(): string {
    if (this.fullText.trim()) return this.fullText.trim()
    let joined = ''
    for (const id of this.blockOrder) {
      const block = this.blocks.get(id)
      if (!block?.content) continue
      joined += block.isCode
        ? `\n\`\`\`${block.language}\n${block.content}\n\`\`\`\n`
        : block.content
    }
    return joined.trim()
  }

  pushEvent(eventName: string, rawData: string): boolean {
    const event = eventName.trim()
    if (
      event === 'SSE_HEARTBEAT' ||
      event === 'SSE_LOADING_STATE' ||
      event === 'STREAM_TIMEOUT_CONTROL'
    ) {
      return false
    }
    if (event === 'SSE_REPLY_END') {
      this.finished = true
      return false
    }
    const data = rawData.trim()
    if (!data) return false

    let value: unknown
    try {
      value = JSON.parse(data) as unknown
    } catch {
      if (event === 'STREAM_ERROR' || event === 'gateway-error') {
        this.errorMessage = data
        this.finished = true
      }
      return false
    }
    const val = asRecord(value)
    if (!val) return false

    if (event === 'SSE_ACK') {
      const queryList = asArray(val['query_list'])
      const questionId = trimmedString(asRecord(queryList?.[0])?.['question_id'])
      if (questionId) this.questionId = questionId
      const conversationId = trimmedString(
        asRecord(val['ack_client_meta'])?.['conversation_id']
      )
      if (conversationId) this.conversationId = conversationId
      return false
    }

    if (event === 'STREAM_ERROR' || event === 'gateway-error') {
      const code = val['error_code'] ?? val['code']
      if (typeof code === 'number') this.errorCode = code
      this.errorMessage =
        trimmedString(val['error_msg']) ??
        trimmedString(val['message']) ??
        trimmedString(val['error_message']) ??
        '豆包流式回复失败'
      this.finished = true
      return false
    }

    const userType =
      asRecord(val['message'])?.['user_type'] ?? val['user_type']
    if (userType === 1) return false

    const before = this.combinedText()

    if (event === 'FULL_MSG_NOTIFY') {
      const msgObj = asRecord(val['message']) ?? val
      if (msgObj['user_type'] === 2 || userType === undefined) {
        collectDoubaoMedia(msgObj, this.media)
        const text = extractTextFromMessageObj(msgObj)
        if (text.trim()) this.fullText = text
      }
      return this.combinedText() !== before
    }

    collectDoubaoMedia(val, this.media)

    const patches = asArray(val['patch_op'])
    if (patches) {
      for (const rawPatch of patches) {
        const patch = asRecord(rawPatch)
        if (!patch) continue
        const patchValue = asRecord(patch['patch_value'])
        if (!patchValue) continue
        const topBlockId = asString(patch['patch_object']) ?? ''

        const blocks = asArray(patchValue['content_block'])
        if (blocks) {
          blocks.forEach((rawBlock, index) => {
            const block = asRecord(rawBlock)
            if (!block) return
            const blockId = trimmedString(block['block_id']) ?? `block_${index}`
            const contentRec = asRecord(block['content'])
            const codeBlock =
              asRecord(contentRec?.['code_block']) ?? asRecord(block['code_block'])
            if (codeBlock) {
              this.upsertCodeBlock(
                blockId,
                asString(codeBlock['language']) ?? '',
                asString(codeBlock['code']) ?? ''
              )
              return
            }
            const contentText = asString(block['content'])?.trim()
            if (contentText?.startsWith('{')) {
              try {
                const inner = asRecord(JSON.parse(contentText) as unknown)
                const code = asString(inner?.['code'])
                if (code) {
                  this.upsertCodeBlock(blockId, asString(inner?.['language']) ?? '', code)
                  return
                }
              } catch {
                /* fall through to block text */
              }
            }
            const text = extractTextFromBlocks([block])
            if (text) this.upsertBlockText(blockId, text, false)
          })
        }

        const textBlockText = asString(asRecord(patchValue['text_block'])?.['text'])
        if (textBlockText) this.upsertBlockText(topBlockId, textBlockText, false)

        const patchCodeBlock = asRecord(patchValue['code_block'])
        if (patchCodeBlock) {
          this.upsertCodeBlock(
            topBlockId,
            asString(patchCodeBlock['language']) ?? '',
            asString(patchCodeBlock['code']) ?? ''
          )
        }

        const content = patchValue['content']
        const contentText = asString(content)
        if (contentText) {
          if (contentText.trimStart().startsWith('{')) {
            try {
              const inner = asRecord(JSON.parse(contentText) as unknown)
              const code = asString(inner?.['code'])
              if (code) {
                this.upsertCodeBlock(topBlockId, asString(inner?.['language']) ?? '', code)
              } else {
                const text = asString(inner?.['text'])
                if (text) this.upsertBlockText(topBlockId, text, false)
              }
            } catch {
              /* not JSON content */
            }
          } else {
            this.upsertBlockText(topBlockId, contentText, false)
          }
        } else {
          const contentRec = asRecord(content)
          const contentCodeBlock = asRecord(contentRec?.['code_block'])
          if (contentCodeBlock) {
            this.upsertCodeBlock(
              topBlockId,
              asString(contentCodeBlock['language']) ?? '',
              asString(contentCodeBlock['code']) ?? ''
            )
          } else {
            const nestedText =
              asString(asRecord(contentRec?.['text_block'])?.['text']) ??
              asString(contentRec?.['content'])
            if (nestedText) this.upsertBlockText(topBlockId, nestedText, false)
          }
        }
      }
    }

    const message = asRecord(val['message'])
    if (message && message['user_type'] !== 1) {
      const text = extractTextFromMessageObj(message)
      if (text.trim()) this.upsertBlockText('message', text, true)
    }

    const rootBlocks = asArray(val['content_block'])
    if (rootBlocks) {
      const text = extractTextFromBlocks(rootBlocks)
      if (text) this.upsertBlockText('root_blocks', text, true)
    }

    return this.combinedText() !== before
  }
}

/** Find the assistant reply in a recent-conv snapshot (SSE fallback). */
export function findAssistantReplyInRecent(
  messages: readonly unknown[],
  questionId: string | undefined,
  startedSec: number
): { text: string; media: DoubaoMediaPart[] } | undefined {
  for (const raw of messages) {
    const msg = asRecord(raw)
    if (!msg || msg['user_type'] !== 2) continue
    const replyId = asString(msg['reply_id']) ?? ''
    const createTime = typeof msg['create_time'] === 'number' ? msg['create_time'] : 0
    const matchesQuestion = Boolean(questionId) && replyId === questionId
    const matchesTime = createTime >= startedSec - 2
    if (!matchesQuestion && !matchesTime) continue
    const text = extractTextFromMessageObj(msg).trim()
    const media = collectDoubaoMedia(msg)
    if (text || media.length > 0) return { text, media }
  }
  return undefined
}
