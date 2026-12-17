import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  session: { fromPartition: () => ({ cookies: { get: async () => [], set: async () => undefined, flushStore: async () => undefined } }) }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => `persist:test-${id}` }))
vi.mock('./accountProxy', () => ({ applyProxyToPartition: async () => undefined }))

import { parseMuseCookieInput } from './museCookieImport'

describe('parseMuseCookieInput', () => {
  it('parses Netscape export with HttpOnly lines', () => {
    const raw = [
      '# Netscape HTTP Cookie File',
      '#HttpOnly_.muse.ai\tTRUE\t/\tTRUE\t1893456000\thatch_sess\ttoken-abc',
      '.muse.ai\tTRUE\t/\tTRUE\t1893456000\tother\tval'
    ].join('\n')
    const pairs = parseMuseCookieInput(raw)
    expect(pairs).toHaveLength(2)
    expect(pairs[0]).toMatchObject({ name: 'hatch_sess', value: 'token-abc', httpOnly: true, domain: '.muse.ai' })
  })

  it('parses Cookie header', () => {
    const pairs = parseMuseCookieInput('Cookie: hatch_sess=token-abc; other=val')
    expect(pairs.map((p) => p.name)).toEqual(['hatch_sess', 'other'])
  })

  it('parses Cookie-Editor JSON', () => {
    const pairs = parseMuseCookieInput(
      JSON.stringify([{ name: 'hatch_sess', value: 'token-abc', domain: '.muse.ai', path: '/', secure: true, httpOnly: true }])
    )
    expect(pairs[0]).toMatchObject({ name: 'hatch_sess', value: 'token-abc', httpOnly: true })
  })

  it('parses plain JSON map and cURL', () => {
    expect(parseMuseCookieInput('{"hatch_sess":"token-abc"}')[0]?.value).toBe('token-abc')
    const curl = `curl 'https://muse.ai/' -H 'cookie: hatch_sess=token-abc; other=val'`
    expect(parseMuseCookieInput(curl).map((p) => p.name)).toEqual(['hatch_sess', 'other'])
  })
})
