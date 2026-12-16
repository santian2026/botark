/**
 * Electron glue for direct dispatch: owns the service instance, the vault
 * passphrase, the renderer inventory cache and the execute/cancel channel
 * into the renderer (where platform adapters and rooms live).
 */
import { randomUUID } from 'node:crypto'
import { app, ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import {
  DIRECT_DISPATCH_CHANNELS,
  type DirectDispatchRequest,
  type DirectDispatchStateView,
  type DispatchExecuteCommand,
  type DispatchExecuteResult,
  type DispatchInventory
} from '@shared/directDispatch'
import { deleteVaultSecret, getVaultSecret, setVaultSecret } from '../securityVault'
import { normalizeServerUrl, validateDesktopToken } from './protocol'
import { DirectDispatchService, type DispatchFetch } from './service'
import { DirectDispatchStore } from './store'

/** Private vault key: renderer vault IPC refuses `internal.*` keys. */
const TOKEN_VAULT_KEY = 'internal.direct-dispatch.desktop-token'
const FETCH_TIMEOUT_MS = 15_000
const EXECUTE_TRANSPORT_TIMEOUT_MS = 1_140_000

let service: DirectDispatchService | undefined
let store: DirectDispatchStore | undefined
let getWindow: (() => BrowserWindow | null) | undefined
let inventoryCache: DispatchInventory | null = null
let inventoryAtMs = 0
let registered = false
const pendingExecutions = new Map<
  string,
  { resolve: (r: DispatchExecuteResult) => void; timer: ReturnType<typeof setTimeout> }
>()

function mainWindow(): BrowserWindow | null {
  const win = getWindow?.() ?? null
  return win && !win.isDestroyed() && !win.webContents.isDestroyed() ? win : null
}

function isFromMainFrame(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  const win = mainWindow()
  return Boolean(
    win && event.sender === win.webContents && event.senderFrame === win.webContents.mainFrame
  )
}

const fetchFn: DispatchFetch = async (url, init) => {
  const res = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    // Never follow a redirect with the passphrase attached.
    redirect: 'error',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  })
  const body: unknown = await res.json().catch(() => null)
  return { status: res.status, body }
}

function executeInRenderer(command: DispatchExecuteCommand): Promise<DispatchExecuteResult> {
  const win = mainWindow()
  if (!win) {
    return Promise.resolve({
      status: 'error',
      error: 'BotArk 窗口未就绪，任务未执行',
      errorKind: 'transient_pre_execution'
    })
  }
  const requestId = randomUUID()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingExecutions.delete(requestId)
      resolve({
        status: 'error',
        error: '执行通道超时，平台回合可能仍在运行',
        residualPossible: true
      })
    }, EXECUTE_TRANSPORT_TIMEOUT_MS)
    timer.unref?.()
    pendingExecutions.set(requestId, { resolve, timer })
    win.webContents.send(DIRECT_DISPATCH_CHANNELS.execute, requestId, command)
  })
}

function sanitizeInventory(raw: unknown): DispatchInventory | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const inv = raw as Record<string, unknown>
  if (!Array.isArray(inv.accounts) || !Array.isArray(inv.groups)) return null
  return {
    accounts: inv.accounts.slice(0, 200) as DispatchInventory['accounts'],
    groups: inv.groups.slice(0, 200) as DispatchInventory['groups']
  }
}

async function stateView(): Promise<DirectDispatchStateView> {
  if (!service || !store) throw new Error('直调派活服务未启动')
  const hasToken = await service.hasToken()
  return {
    config: { ...store.config, hasToken },
    runtime: service.runtimeView(hasToken),
    errors: store.errors
  }
}

async function handleRequest(request: DirectDispatchRequest): Promise<DirectDispatchStateView> {
  if (!service || !store) throw new Error('直调派活服务未启动')
  switch (request?.op) {
    case 'getState':
      return stateView()
    case 'save': {
      const serverUrl = request.serverUrl.trim() ? normalizeServerUrl(request.serverUrl) : ''
      if (request.enabled && !serverUrl) throw new Error('启用直调派活前请填写派活服务器地址')
      if (typeof request.token === 'string' && request.token.trim()) {
        // Empty token field keeps the stored passphrase (masked in the UI).
        await setVaultSecret(TOKEN_VAULT_KEY, validateDesktopToken(request.token))
      }
      if (request.enabled && !(await getVaultSecret(TOKEN_VAULT_KEY))) {
        throw new Error('启用直调派活前请填写桌面口令')
      }
      store.saveConfig({ serverUrl, enabled: request.enabled === true })
      service.restart()
      return stateView()
    }
    case 'clearToken':
      await deleteVaultSecret(TOKEN_VAULT_KEY)
      store.saveConfig({ ...store.config, enabled: false })
      service.restart()
      return stateView()
    case 'clearErrors':
      store.clearErrors()
      return stateView()
    default:
      throw new Error('未知的直调派活操作')
  }
}

export function registerDirectDispatchIpc(owner: () => BrowserWindow | null): void {
  getWindow = owner
  if (registered) return
  registered = true
  store = new DirectDispatchStore(app.getPath('userData'))
  const boot = store.beginBoot()
  service = new DirectDispatchService({
    store,
    getToken: () => getVaultSecret(TOKEN_VAULT_KEY),
    fetchFn,
    execute: executeInRenderer,
    cancelExecution: (taskId) => {
      mainWindow()?.webContents.send(DIRECT_DISPATCH_CHANNELS.cancel, taskId)
    },
    // Inventory pushes double as executor liveness (30s cadence): after a
    // renderer reload the execute channel is only trusted once fresh.
    executorReady: () => Boolean(mainWindow()) && Date.now() - inventoryAtMs < 90_000,
    inventory: () => inventoryCache,
    appVersion: app.getVersion(),
    instanceId: randomUUID(),
    startedAtMs: Date.now(),
    prevExit: boot.prevExit,
    restartCount: boot.restartCount,
    log: (message) => console.warn(message)
  })

  ipcMain.handle(DIRECT_DISPATCH_CHANNELS.request, async (event, request: DirectDispatchRequest) => {
    if (!isFromMainFrame(event)) throw new Error('直调派活设置只接受主窗口请求')
    return handleRequest(request)
  })
  ipcMain.on(DIRECT_DISPATCH_CHANNELS.pushInventory, (event, raw: unknown) => {
    if (!isFromMainFrame(event)) return
    const next = sanitizeInventory(raw)
    if (!next) return
    const changed = JSON.stringify(next) !== JSON.stringify(inventoryCache)
    inventoryCache = next
    inventoryAtMs = Date.now()
    if (changed) service?.inventoryChanged()
  })
  ipcMain.on(
    DIRECT_DISPATCH_CHANNELS.executeResult,
    (event, requestId: unknown, result: DispatchExecuteResult) => {
      if (!isFromMainFrame(event) || typeof requestId !== 'string') return
      const pending = pendingExecutions.get(requestId)
      if (!pending) return
      pendingExecutions.delete(requestId)
      clearTimeout(pending.timer)
      pending.resolve(
        result && typeof result === 'object' && ['done', 'error', 'cancelled'].includes(result.status)
          ? result
          : { status: 'error', error: '执行结果格式异常', residualPossible: true }
      )
    }
  )
  service.start()
}

export function stopDirectDispatch(): void {
  service?.stop()
  store?.markCleanExit()
  for (const pending of pendingExecutions.values()) clearTimeout(pending.timer)
  pendingExecutions.clear()
}
