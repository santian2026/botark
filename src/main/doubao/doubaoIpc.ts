/**
 * Doubao IPC surface: login window, paste-import, auth status, and the
 * streaming send RPC. Mirrors the Hark IPC shape so the renderer adapter
 * stays a thin event translator.
 */

import { randomUUID } from 'node:crypto'
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import {
  DOUBAO_CHANNELS,
  type DoubaoAuthStatus,
  type DoubaoImportCredentialsRequest,
  type DoubaoMainEvent,
  type DoubaoOpenLoginRequest,
  type DoubaoRpcRequest,
  type DoubaoRpcResponse
} from '@shared/ipc'
import { loadAccountProxyUrl } from '../muse/accountProxy'
import {
  clearDoubaoAccount,
  DoubaoApiError,
  importDoubaoCredentials,
  probeDoubaoAccount,
  sendDoubaoMessage,
  type DoubaoAccountInfo
} from './doubaoClient'
import {
  cancelDoubaoLogin,
  completeDoubaoCredentialImport,
  onDoubaoLoginEvent,
  openDoubaoLoginWindow
} from './doubaoLogin'

function broadcast(payload: DoubaoMainEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed() || win.webContents.isDestroyed()) continue
    win.webContents.send(DOUBAO_CHANNELS.event, payload)
  }
}

function ownerWindow(event: IpcMainInvokeEvent): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(event.sender) ?? undefined
}

async function statusFor(accountId: string): Promise<DoubaoAuthStatus> {
  const hasProxy = Boolean(await loadAccountProxyUrl(accountId).catch(() => true))
  const probe = await probeDoubaoAccount(accountId)
  return {
    accountId,
    signedIn: probe.signedIn,
    handle: probe.handle,
    displayName: probe.displayName,
    avatarUrl: probe.avatarUrl,
    hasProxy,
    ...(probe.inconclusive ? { inconclusive: true } : {})
  }
}

function statusFromInfo(accountId: string, info: DoubaoAccountInfo): DoubaoAuthStatus {
  return {
    accountId,
    signedIn: info.signedIn,
    handle: info.handle,
    displayName: info.displayName,
    avatarUrl: info.avatarUrl,
    ...(info.inconclusive ? { inconclusive: true } : {})
  }
}

const activeRequests = new Map<string, AbortController>()

async function runDoubaoRpc(
  req: DoubaoRpcRequest,
  senderId: number
): Promise<DoubaoRpcResponse> {
  try {
    switch (req.op) {
      case 'authStatus':
        return { ok: true, data: await statusFor(req.accountId) }
      case 'cancelRequest': {
        const key = JSON.stringify([senderId, req.accountId, req.requestId])
        activeRequests.get(key)?.abort()
        return { ok: true, data: null }
      }
      case 'sendMessage': {
        if (typeof req.text !== 'string' || !req.text.trim()) {
          return { ok: false, status: 400, message: 'text required' }
        }
        const requestId = req.requestId || randomUUID()
        const key = JSON.stringify([senderId, req.accountId, requestId])
        if (activeRequests.has(key)) {
          return { ok: false, status: 409, message: 'Doubao request already active' }
        }
        const controller = new AbortController()
        activeRequests.set(key, controller)
        const messageId = `doubao_${requestId}`
        let accepted = false
        try {
          const result = await sendDoubaoMessage(req.accountId, {
            prompt: req.text,
            conversationId: req.sessionId,
            signal: controller.signal,
            onAccepted: () => {
              accepted = true
            },
            onDelta: (text, media) => {
              broadcast({
                type: 'stream',
                accountId: req.accountId,
                conversationId: req.conversationId,
                sessionId: req.sessionId,
                messageId,
                text,
                done: false,
                ...(media.length > 0 ? { media } : {})
              })
            }
          })
          broadcast({
            type: 'stream',
            accountId: req.accountId,
            conversationId: req.conversationId,
            sessionId: result.conversationId ?? req.sessionId,
            messageId,
            text: result.text,
            done: true,
            ...(result.media.length > 0 ? { media: result.media } : {})
          })
          return {
            ok: true,
            data: {
              messageId,
              text: result.text,
              media: result.media,
              sessionId: result.conversationId,
              questionId: result.questionId
            }
          }
        } catch (error) {
          if (controller.signal.aborted) {
            return {
              ok: false,
              status: 0,
              code: accepted ? 'no-reply' : 'cancelled',
              message: accepted ? '豆包回复已取消（消息可能已送达）' : '豆包发送已取消'
            }
          }
          if (error instanceof DoubaoApiError) {
            return {
              ok: false,
              status: error.status,
              ...(error.needsAuth ? { code: 'needs-auth' } : {}),
              ...(accepted && !error.needsAuth ? { code: 'no-reply' } : {}),
              message: error.message
            }
          }
          return {
            ok: false,
            status: 0,
            ...(accepted ? { code: 'no-reply' } : {}),
            message: error instanceof Error ? error.message : String(error)
          }
        } finally {
          activeRequests.delete(key)
        }
      }
      default:
        return { ok: false, status: 400, message: 'Unknown op' }
    }
  } catch (error) {
    if (error instanceof DoubaoApiError) {
      return {
        ok: false,
        status: error.status,
        ...(error.needsAuth ? { code: 'needs-auth' } : {}),
        message: error.message
      }
    }
    return {
      ok: false,
      status: 0,
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

let registered = false

export function registerDoubaoIpc(): void {
  if (registered) return
  registered = true

  onDoubaoLoginEvent((event) => {
    if (event.signedIn) {
      broadcast({
        type: 'login',
        accountId: event.accountId,
        signedIn: true,
        handle: event.handle,
        displayName: event.displayName,
        avatarUrl: event.avatarUrl
      })
    } else {
      broadcast({
        type: 'login',
        accountId: event.accountId,
        signedIn: false,
        windowClosed: event.windowClosed
      })
    }
  })

  ipcMain.handle(DOUBAO_CHANNELS.openLogin, async (event, request: unknown) => {
    if (typeof request !== 'object' || request === null) {
      throw new TypeError('Invalid doubao openLogin')
    }
    const req = request as DoubaoOpenLoginRequest
    if (typeof req.accountId !== 'string' || !req.accountId.trim()) {
      throw new TypeError('Invalid accountId')
    }
    await openDoubaoLoginWindow(req.accountId, ownerWindow(event))
    return statusFor(req.accountId)
  })

  ipcMain.handle(DOUBAO_CHANNELS.cancelLogin, async (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new TypeError('Invalid accountId')
    }
    await cancelDoubaoLogin(accountId)
    return statusFor(accountId)
  })

  ipcMain.handle(DOUBAO_CHANNELS.authStatus, async (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new TypeError('Invalid accountId')
    }
    return statusFor(accountId)
  })

  ipcMain.handle(DOUBAO_CHANNELS.importCredentials, async (_event, request: unknown) => {
    if (typeof request !== 'object' || request === null) {
      throw new TypeError('Invalid doubao importCredentials request')
    }
    const req = request as DoubaoImportCredentialsRequest
    const accountId = typeof req.accountId === 'string' ? req.accountId.trim() : ''
    if (!accountId) throw new TypeError('accountId required')
    const info = await importDoubaoCredentials(accountId, req.rawInput ?? '')
    completeDoubaoCredentialImport(accountId, info)
    return statusFromInfo(accountId, info)
  })

  ipcMain.handle(DOUBAO_CHANNELS.clearAuth, async (_event, accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new TypeError('Invalid accountId')
    }
    const id = accountId.trim()
    for (const [key, controller] of activeRequests) {
      if (key.includes(JSON.stringify(id))) controller.abort()
    }
    await cancelDoubaoLogin(id, { clearIfEmpty: false })
    await clearDoubaoAccount(id)
    broadcast({ type: 'login', accountId: id, signedIn: false })
    return { accountId: id, signedIn: false } satisfies DoubaoAuthStatus
  })

  ipcMain.handle(DOUBAO_CHANNELS.rpc, async (event, request: unknown) => {
    if (typeof request !== 'object' || request === null) {
      return { ok: false as const, status: 0, message: 'Invalid doubao rpc request' }
    }
    const req = request as DoubaoRpcRequest
    if (typeof req.accountId !== 'string' || typeof req.op !== 'string') {
      return { ok: false as const, status: 0, message: 'accountId and op required' }
    }
    return runDoubaoRpc(req, event.sender.id)
  })
}
