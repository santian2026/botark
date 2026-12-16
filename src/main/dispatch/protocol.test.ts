import { describe, expect, it } from 'vitest'
import {
  buildResultText,
  isSettledResultReason,
  normalizeServerUrl,
  parseQueueTask,
  redactSecrets,
  toResultPayload,
  validateDesktopToken,
  whitelistRefusal
} from './protocol'

describe('normalizeServerUrl', () => {
  it('accepts https and strips trailing slash/query', () => {
    expect(normalizeServerUrl(' https://queue.example.workers.dev/?x=1 ')).toBe(
      'https://queue.example.workers.dev'
    )
  })
  it('rejects plain http for non-loopback and embedded credentials', () => {
    expect(() => normalizeServerUrl('http://queue.example.com')).toThrow(/https/)
    expect(() => normalizeServerUrl('https://user:pass@queue.example.com')).toThrow(/账号密码/)
    expect(normalizeServerUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
  })
})

describe('validateDesktopToken', () => {
  it('enforces the Worker length window', () => {
    expect(() => validateDesktopToken('short')).toThrow(/24/)
    expect(validateDesktopToken('x'.repeat(24))).toHaveLength(24)
  })
})

describe('parseQueueTask / whitelistRefusal', () => {
  const base = {
    id: '11111111-1111-4111-8111-111111111111',
    status: 'running',
    target_kind: 'account',
    provider_id: 'hark',
    account_uuid: 'bot_1',
    group_id: null,
    prompt: 'hi',
    cancel_requested: false,
    epoch: 3,
    attempts: 1,
    lease_expires_at: null
  }
  it('parses a well-formed account task', () => {
    expect(parseQueueTask(base)?.epoch).toBe(3)
    expect(whitelistRefusal(parseQueueTask(base)!)).toBeNull()
  })
  it('rejects malformed tasks and non-whitelisted providers', () => {
    expect(parseQueueTask({ ...base, epoch: '3' })).toBeNull()
    expect(parseQueueTask({ ...base, account_uuid: null })).toBeNull()
    expect(whitelistRefusal(parseQueueTask({ ...base, provider_id: 'hermes' })!)).toMatch(/白名单/)
    expect(whitelistRefusal(parseQueueTask({ ...base, provider_id: 'doubao' })!)).toBeNull()
  })
})

describe('buildResultText', () => {
  it('appends a DISPATCH-MEDIA JSON-lines block and drops non-http urls', () => {
    const text = buildResultText('done', [
      { kind: 'video', url: 'https://cdn.example.com/a.mp4', mime: 'video/mp4', name: 'a.mp4', size_bytes: 10 },
      { kind: 'image', url: 'file:///etc/passwd', name: 'x.png' }
    ])
    expect(text).toContain('<<<DISPATCH-MEDIA>>>')
    expect(text).toContain('"url":"https://cdn.example.com/a.mp4"')
    expect(text).not.toContain('file:///etc/passwd')
    expect(text).toContain('"inline":true')
    expect(text.trimEnd().endsWith('<<<END-DISPATCH-MEDIA>>>')).toBe(true)
  })
  it('truncates oversized results under the Worker cap, keeping the block', () => {
    const text = buildResultText('x'.repeat(200_000), [{ kind: 'file', url: 'https://e.com/f.zip' }])
    expect(text.length).toBeLessThanOrEqual(99_000)
    expect(text).toContain('<<<END-DISPATCH-MEDIA>>>')
  })
})

describe('toResultPayload / settled reasons / redaction', () => {
  it('carries epoch, error kind and residual flag', () => {
    const payload = toResultPayload(
      { id: 't1', epoch: 2 },
      { status: 'cancelled', error: 'x', residualPossible: true },
      123
    )
    expect(payload).toMatchObject({ taskId: 't1', epoch: 2, status: 'cancelled', residual_possible: true })
  })
  it('settles fenced-out results but not unknown reasons', () => {
    expect(isSettledResultReason('stale')).toBe(true)
    expect(isSettledResultReason('late_accepted')).toBe(true)
    expect(isSettledResultReason('whatever')).toBe(false)
  })
  it('redacts the desktop token and bearer strings', () => {
    const token = 'a'.repeat(32)
    expect(redactSecrets(`failed with ${token} Bearer ${token}`, token)).not.toContain(token)
  })
})
