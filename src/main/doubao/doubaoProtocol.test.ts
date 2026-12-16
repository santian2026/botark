import { describe, expect, it } from 'vitest'
import {
  buildDoubaoChatBody,
  collectDoubaoMedia,
  doubaoWebChatUrl,
  extractDoubaoCanonicalSession,
  extractDoubaoSession,
  extractMarkdownMedia,
  parseDoubaoCookieInput,
  parseDoubaoRecentConv,
  DoubaoSseAccumulator
} from './doubaoProtocol'

describe('doubao cookie recognition', () => {
  it('recognizes sessionid and ticket markers from a Cookie header', () => {
    const pairs = parseDoubaoCookieInput('Cookie: sessionid=abc123; d_ticket=xyz; s_v_web_id=web-1')
    expect(extractDoubaoCanonicalSession(pairs)).toBe('abc123')
    expect(extractDoubaoSession(pairs)).toBe('abc123')
  })

  it('falls back to ssid_ucp_v1 / sid_guard / multi_sids tokens', () => {
    expect(
      extractDoubaoCanonicalSession(parseDoubaoCookieInput('ssid_ucp_v1=tok1; other=1'))
    ).toBe('tok1')
    expect(
      extractDoubaoCanonicalSession(parseDoubaoCookieInput('sid_guard=tok2|1700000000|3600|Sat'))
    ).toBe('tok2')
    expect(
      extractDoubaoCanonicalSession(
        parseDoubaoCookieInput('multi_sids=12345:tok3|67890:tok4')
      )
    ).toBe('tok3')
  })

  it('treats d_ticket as a login marker, not a canonical session', () => {
    const pairs = parseDoubaoCookieInput('d_ticket=only-ticket')
    expect(extractDoubaoCanonicalSession(pairs)).toBeUndefined()
    expect(extractDoubaoSession(pairs)).toBe('only-ticket')
  })

  it('parses JSON cookie exports and cURL commands', () => {
    const json = parseDoubaoCookieInput(
      JSON.stringify([{ name: 'sessionid', value: 'json-tok', domain: '.doubao.com' }])
    )
    expect(extractDoubaoCanonicalSession(json)).toBe('json-tok')
    const curl = parseDoubaoCookieInput(
      "curl 'https://www.doubao.com/chat/' -H 'cookie: sessionid=curl-tok; d_ticket=t'"
    )
    expect(extractDoubaoCanonicalSession(curl)).toBe('curl-tok')
  })
})

describe('doubao web chat url', () => {
  it('uses web aid, empty msToken, and only the user cookie ids', () => {
    const url = new URL(
      doubaoWebChatUrl(parseDoubaoCookieInput('sessionid=a; device_id=dev-1; s_v_web_id=web-9'))
    )
    expect(url.origin + url.pathname).toBe('https://www.doubao.com/chat/completion')
    expect(url.searchParams.get('aid')).toBe('497858')
    expect(url.searchParams.get('samantha_web')).toBe('1')
    expect(url.searchParams.get('msToken')).toBe('')
    expect(url.searchParams.get('device_id')).toBe('dev-1')
    expect(url.searchParams.get('web_id')).toBe('web-9')
    expect(url.searchParams.has('fp')).toBe(false)
    expect(url.searchParams.has('a_bogus')).toBe(false)
  })

  it('omits device_id/web_id when the cookies do not carry them', () => {
    const url = new URL(doubaoWebChatUrl(parseDoubaoCookieInput('sessionid=a')))
    expect(url.searchParams.has('device_id')).toBe(false)
    expect(url.searchParams.has('web_id')).toBe(false)
  })
})

describe('doubao chat body', () => {
  it('mirrors the reference body and flags new conversations', () => {
    const body = buildDoubaoChatBody({
      prompt: '画一只猫',
      botId: 'bot-1',
      nowMs: 1700000000000,
      localMessageId: 'LOCAL-1',
      blockId: 'block-1'
    }) as {
      client_meta: Record<string, unknown>
      messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
      option: Record<string, unknown>
    }
    expect(body.client_meta['bot_id']).toBe('bot-1')
    expect(body.client_meta['conversation_id']).toBeUndefined()
    expect(body.messages[0]?.content_block[0]?.content.text_block.text).toBe('画一只猫')
    expect(body.option['need_create_conversation']).toBe(true)
    expect(body.option['unique_key']).toBe('LOCAL-1')
  })
})

describe('doubao recent conv parsing', () => {
  it('extracts conversation, section and bot ids', () => {
    const conv = parseDoubaoRecentConv({
      downlink_body: {
        pull_recent_conv_chain_downlink_body: {
          messages: [
            { conversation_id: 'conv-1', section_id: 'sec-1', user_type: 1 },
            { conversation_id: 'conv-1', section_id: 'sec-1', user_type: 2, sender_id: 'bot-9' }
          ]
        }
      }
    })
    expect(conv).toMatchObject({ conversationId: 'conv-1', sectionId: 'sec-1', botId: 'bot-9' })
  })
})

describe('doubao media extraction', () => {
  it('maps video urls to file parts and prefers original images', () => {
    const media = collectDoubaoMedia({
      creation: {
        video: { main_url: 'https://cdn.example.com/v/abc', file_name: 'clip.mp4' },
        image_ori: { url: 'https://cdn.example.com/i/orig.png' },
        image_preview: { url: 'https://cdn.example.com/i/thumb.png' },
        avatar_url: 'https://cdn.example.com/avatar.png'
      }
    })
    expect(media).toContainEqual(
      expect.objectContaining({
        kind: 'file',
        path: 'https://cdn.example.com/v/abc',
        mimeType: 'video/mp4'
      })
    )
    expect(media.map((item) => item.path)).toContain('https://cdn.example.com/i/orig.png')
    expect(media.map((item) => item.path)).not.toContain('https://cdn.example.com/i/thumb.png')
    expect(media.map((item) => item.path)).not.toContain('https://cdn.example.com/avatar.png')
  })

  it('extracts markdown and bare media urls from reply text', () => {
    const media = extractMarkdownMedia(
      '好了 ![cat](https://cdn.example.com/cat.png) 视频 https://cdn.example.com/out.mp4?sig=1'
    )
    expect(media.map((item) => item.path)).toEqual(
      expect.arrayContaining([
        'https://cdn.example.com/cat.png',
        'https://cdn.example.com/out.mp4?sig=1'
      ])
    )
  })
})

describe('doubao SSE accumulator', () => {
  it('accumulates patch text, ack ids and media, then finishes', () => {
    const acc = new DoubaoSseAccumulator()
    acc.pushEvent(
      'SSE_ACK',
      JSON.stringify({
        query_list: [{ question_id: 'q-1' }],
        ack_client_meta: { conversation_id: 'conv-7' }
      })
    )
    expect(acc.questionId).toBe('q-1')
    expect(acc.conversationId).toBe('conv-7')

    const changed = acc.pushEvent(
      'CHUNK_DELTA',
      JSON.stringify({
        patch_op: [
          {
            patch_object: 'b1',
            patch_value: {
              content_block: [
                {
                  block_id: 'b1',
                  block_type: 10000,
                  content: { text_block: { text: '你好' } }
                }
              ]
            }
          }
        ]
      })
    )
    expect(changed).toBe(true)
    expect(acc.combinedText()).toBe('你好')

    acc.pushEvent(
      'FULL_MSG_NOTIFY',
      JSON.stringify({
        message: {
          user_type: 2,
          content_block: [
            {
              block_type: 10000,
              content: { text_block: { text: '你好，视频已生成' } }
            }
          ],
          creation: { video_url: 'https://cdn.example.com/final.mp4' }
        }
      })
    )
    expect(acc.combinedText()).toBe('你好，视频已生成')
    expect(acc.media.map((item) => item.path)).toContain('https://cdn.example.com/final.mp4')

    acc.pushEvent('SSE_REPLY_END', '{}')
    expect(acc.finished).toBe(true)
  })

  it('ignores user echoes and records stream errors', () => {
    const acc = new DoubaoSseAccumulator()
    acc.pushEvent(
      'CHUNK_DELTA',
      JSON.stringify({ message: { user_type: 1, content: 'echo' } })
    )
    expect(acc.combinedText()).toBe('')
    acc.pushEvent(
      'STREAM_ERROR',
      JSON.stringify({ error_code: 710012001, error_msg: 'session expired' })
    )
    expect(acc.errorCode).toBe(710012001)
    expect(acc.finished).toBe(true)
  })
})
