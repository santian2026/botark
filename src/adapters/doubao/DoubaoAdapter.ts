import { createId } from '@shared/id'
import type { DoubaoMainEvent, DoubaoRpcRequest } from '@shared/ipc'
import { getBotHubBridge } from '../meta-muse/electronBridge'
import { statusAfterSendFailure } from '../sendFailure'
import {
  AdapterError,
  type AdapterEvent,
  type AdapterListener,
  type ConnectionStatus,
  type IncomingMessage,
  type MuseMediaPart,
  type OutgoingMessage,
  type PlatformAccount,
  type PlatformAdapter,
  type SendReceipt,
  type Unsubscribe
} from '../types'

/**
 * Doubao （豆包） platform adapter — official-site login window (or paste
 * Cookie import) into a per-account partition, then main-process web
 * chat completion with SSE streaming + media extraction.
 */
export class DoubaoAdapter implements PlatformAdapter {
  readonly id = 'doubao' as const
  readonly name = '豆包'

  private readonly accounts = new Map<string, PlatformAccount>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  private readonly listeners = new Set<AdapterListener>()
  private readonly publishedReplies = new Set<string>()
  private bridgeUnsub: Unsubscribe | null = null

  constructor() {
    this.bindBridgeEvents()
  }

  private bindBridgeEvents(): void {
    const bridge = getBotHubBridge()
    if (!bridge?.doubao || this.bridgeUnsub) return
    this.bridgeUnsub = bridge.doubao.onEvent((event) => this.handleMainEvent(event))
  }

  private handleMainEvent(event: DoubaoMainEvent): void {
    if (event.type === 'stream') {
      const conversationId = event.conversationId ?? event.accountId
      if (!event.done) {
        this.emit({
          type: 'typing',
          conversationId,
          sessionId: event.sessionId,
          accountId: event.accountId,
          isTyping: true
        })
        if (event.text || event.media?.length) {
          this.emit({
            type: 'message_delta',
            messageId: event.messageId,
            conversationId,
            sessionId: event.sessionId,
            accountId: event.accountId,
            text: event.text,
            media: event.media
          })
        }
      } else {
        this.finishReply({
          id: event.messageId,
          conversationId,
          sessionId: event.sessionId,
          accountId: event.accountId,
          text: event.text,
          createdAt: Date.now(),
          media: event.media
        })
      }
      return
    }
    if (event.type !== 'login') return
    if (event.signedIn) {
      this.emit({
        type: 'login',
        accountId: event.accountId,
        signedIn: true,
        handle: event.handle,
        displayName: event.displayName
      })
      const existing = this.accounts.get(event.accountId)
      this.accounts.set(event.accountId, {
        id: event.accountId,
        platformId: 'doubao',
        displayName: event.displayName ?? existing?.displayName ?? '豆包',
        handle: event.handle ?? existing?.handle ?? event.accountId,
        avatarUrl: event.avatarUrl ?? existing?.avatarUrl
      })
      this.setStatus(event.accountId, 'online')
      return
    }
    this.emit({
      type: 'login',
      accountId: event.accountId,
      signedIn: false,
      windowClosed: event.windowClosed
    })
    this.setStatus(event.accountId, 'offline')
  }

  private emit(event: AdapterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch (error) {
        console.error('[doubao] listener failed', error)
      }
    }
  }

  private setStatus(accountId: string, status: ConnectionStatus, detail?: string): void {
    this.statuses.set(accountId, status)
    this.emit({ type: 'status', accountId, status, detail })
  }

  private finishReply(message: IncomingMessage): void {
    const { accountId, conversationId, sessionId, id } = message
    const key = JSON.stringify([accountId, sessionId, id])
    this.emit({ type: 'typing', accountId, conversationId, sessionId, isTyping: false })
    if (this.publishedReplies.has(key)) return
    if (message.text || message.media?.length) {
      this.publishedReplies.add(key)
      if (this.publishedReplies.size > 512) {
        this.publishedReplies.delete(this.publishedReplies.values().next().value!)
      }
      this.emit({ type: 'message', message })
    }
  }

  private upsert(accountId: string, patch?: Partial<PlatformAccount>): void {
    const prev = this.accounts.get(accountId)
    this.accounts.set(accountId, {
      id: accountId,
      platformId: 'doubao',
      displayName: patch?.displayName ?? prev?.displayName ?? '豆包',
      handle: patch?.handle ?? prev?.handle ?? accountId,
      avatarUrl: patch?.avatarUrl ?? prev?.avatarUrl
    })
    if (!this.statuses.has(accountId)) this.statuses.set(accountId, 'offline')
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    return [...this.accounts.values()]
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    this.upsert(accountId)
    const bridge = getBotHubBridge()?.doubao
    if (!bridge) {
      this.setStatus(accountId, 'offline', '需要 Electron')
      return 'offline'
    }
    try {
      const status = await bridge.authStatus(accountId)
      if (!status.signedIn) {
        // A rate-limited probe is not a sign-out; keep the account usable
        // and let the next send surface a real auth failure if any.
        if (status.inconclusive && this.statuses.get(accountId) === 'online') {
          return 'online'
        }
        this.setStatus(
          accountId,
          'offline',
          status.inconclusive ? '豆包会话验证受限，请稍后刷新' : '未登录豆包'
        )
        return 'offline'
      }
      this.upsert(accountId, {
        displayName: status.displayName,
        handle: status.handle,
        avatarUrl: status.avatarUrl
      })
      this.setStatus(accountId, 'online')
      return 'online'
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.setStatus(accountId, 'error', detail)
      return 'error'
    }
  }

  async disconnect(accountId: string): Promise<void> {
    this.setStatus(accountId, 'offline')
  }

  async openLogin(accountId: string, _botId?: string): Promise<ConnectionStatus> {
    this.bindBridgeEvents()
    this.upsert(accountId)
    const bridge = getBotHubBridge()?.doubao
    if (!bridge?.openLogin) {
      throw new AdapterError('unsupported', 'Doubao login needs the Electron app')
    }
    this.setStatus(accountId, 'offline', '在弹出的窗口里完成豆包登录')
    try {
      const status = await bridge.openLogin({ accountId })
      if (status.signedIn) {
        this.upsert(accountId, {
          displayName: status.displayName,
          handle: status.handle,
          avatarUrl: status.avatarUrl
        })
        this.setStatus(accountId, 'online')
        return 'online'
      }
      return this.getStatus(accountId)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.setStatus(accountId, 'error', detail)
      return 'error'
    }
  }

  async cancelLogin(accountId: string): Promise<void> {
    const bridge = getBotHubBridge()?.doubao
    await bridge?.cancelLogin?.(accountId)
    this.accounts.delete(accountId)
    this.statuses.delete(accountId)
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    message.signal?.throwIfAborted()
    this.bindBridgeEvents()
    const bridge = getBotHubBridge()?.doubao
    if (!bridge?.rpc) {
      throw new AdapterError('not-connected', 'Doubao IPC unavailable (Electron main required)')
    }
    if (message.attachments?.length) {
      throw new AdapterError('unsupported', '豆包暂不支持发送附件，请改用文字描述')
    }
    if (!message.text.trim()) {
      throw new AdapterError('unsupported', '豆包消息不能为空')
    }

    const requestId = createId('doubao_req')
    const request: DoubaoRpcRequest = {
      accountId: message.accountId,
      op: 'sendMessage',
      conversationId: message.conversationId,
      sessionId: message.sessionId,
      text: message.text,
      requestId
    }

    this.setStatus(message.accountId, 'busy')
    this.emit({
      type: 'typing',
      sessionId: message.sessionId,
      conversationId: message.conversationId,
      accountId: message.accountId,
      isTyping: true
    })

    let accepted = false
    const onAbort = () => {
      void bridge
        .rpc({ accountId: message.accountId, op: 'cancelRequest', requestId })
        .catch(() => undefined)
    }
    message.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const res = await bridge.rpc(request)
      if (!res.ok) {
        if (res.code === 'needs-auth' || res.status === 401) {
          this.setStatus(message.accountId, 'offline', '豆包会话已过期，请重新登录')
          throw new AdapterError('not-connected', res.message || '豆包会话已过期，请重新登录')
        }
        if (res.code === 'no-reply') {
          accepted = true
          message.onAccepted?.()
          this.setStatus(message.accountId, 'online')
          throw new AdapterError('no-reply', res.message || '豆包已收到消息，但读取回复失败')
        }
        if (res.code === 'cancelled' || message.signal?.aborted) {
          this.setStatus(message.accountId, 'online')
          const cancelled = new AdapterError('no-reply', '豆包回复已取消')
          cancelled.name = 'AbortError'
          throw cancelled
        }
        throw new AdapterError('network', res.message || `Doubao RPC failed (${res.status})`)
      }

      accepted = true
      const acceptedAt = Date.now()
      message.onAccepted?.()

      const data = (res.data ?? {}) as {
        messageId?: string
        text?: string
        media?: MuseMediaPart[]
        sessionId?: string
      }
      const replyText = (data.text ?? '').trim()
      // The final stream event normally publishes the reply; finishReply
      // de-duplicates, so this also covers a missed broadcast.
      this.finishReply({
        id: data.messageId ?? `doubao_${requestId}`,
        sessionId: data.sessionId ?? message.sessionId,
        conversationId: message.conversationId,
        accountId: message.accountId,
        text: replyText,
        createdAt: Date.now(),
        media: data.media
      })

      this.setStatus(message.accountId, 'online')
      return {
        messageId: data.messageId ?? createId('msg'),
        acceptedAt,
        sessionId: data.sessionId ?? message.sessionId,
        ...(replyText || data.media?.length ? {} : { noReply: true })
      }
    } catch (error) {
      if (error instanceof AdapterError) {
        if (error.code === 'no-reply' || error.code === 'not-connected') throw error
        const next = statusAfterSendFailure(error)
        this.setStatus(
          message.accountId,
          next,
          next === 'error' ? error.message : undefined
        )
        throw error
      }
      const detail = error instanceof Error ? error.message : String(error)
      if (accepted) {
        this.setStatus(message.accountId, 'online')
        throw new AdapterError('no-reply', `豆包已收到消息，但读取回复失败：${detail}`)
      }
      const next = statusAfterSendFailure(error)
      this.setStatus(message.accountId, next, next === 'error' ? detail : undefined)
      throw new AdapterError('network', detail)
    } finally {
      message.signal?.removeEventListener('abort', onAbort)
      this.emit({
        type: 'typing',
        accountId: message.accountId,
        conversationId: message.conversationId,
        sessionId: message.sessionId,
        isTyping: false
      })
    }
  }

  subscribe(listener: AdapterListener): Unsubscribe {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onMessage(listener: (message: IncomingMessage) => void): Unsubscribe {
    return this.subscribe((event) => {
      if (event.type === 'message') listener(event.message)
    })
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }
}

export function createDoubaoAdapter(): DoubaoAdapter {
  return new DoubaoAdapter()
}
