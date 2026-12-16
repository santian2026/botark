/**
 * 三天直调派活 (direct dispatch) — shared contract between the Electron main
 * process poller (src/main/dispatch) and the renderer executor.
 *
 * The desktop only makes outbound HTTPS requests to the user's dispatch
 * queue (Cloudflare Worker). No inbound port is opened for this feature.
 * The desktop passphrase never crosses to the renderer: it lives in the
 * main-process security vault and is only used as a request header.
 */

export const DIRECT_DISPATCH_CHANNELS = {
  /** Renderer -> main invoke: settings/state operations. */
  request: 'botark:direct-dispatch:request',
  /** Renderer -> main send: latest account/group inventory snapshot. */
  pushInventory: 'botark:direct-dispatch:push-inventory',
  /** Main -> renderer send: execute one claimed task. */
  execute: 'botark:direct-dispatch:execute',
  /** Renderer -> main send: execution outcome for an execute request. */
  executeResult: 'botark:direct-dispatch:execute-result',
  /** Main -> renderer send: best-effort stop of a running task. */
  cancel: 'botark:direct-dispatch:cancel'
} as const

/**
 * Provider ids the queue may target. Anything else is refused at inventory
 * time and again at execution time; a group containing a non-whitelisted
 * member is refused as a whole.
 */
export const DISPATCH_PROVIDER_WHITELIST = ['muse', 'hark', 'cue', 'dot', 'doubao', 'grok'] as const
export type DispatchProviderId = (typeof DISPATCH_PROVIDER_WHITELIST)[number]

export function isWhitelistedProvider(providerId: string): providerId is DispatchProviderId {
  return (DISPATCH_PROVIDER_WHITELIST as readonly string[]).includes(providerId)
}

/**
 * BotArk platform id -> queue provider id. Platforms not listed here
 * (hermes, gemini, antigravity, ds-bot, orca, …) are never dispatchable.
 * `doubao` is whitelisted ahead of its adapter landing.
 */
export function dispatchProviderForPlatform(platformId: string): DispatchProviderId | null {
  switch (platformId) {
    case 'meta-muse':
      return 'muse'
    case 'hark':
    case 'cue':
    case 'dot':
    case 'doubao':
    case 'grok':
      return platformId
    default:
      return null
  }
}

export interface DispatchInventoryAccount {
  provider_id: DispatchProviderId
  /** Opaque dispatch target id (the BotArk bot id: account + agent + session). */
  uuid: string
  alias: string
  /** Underlying BotArk account id, used for per-account serialization. */
  account_id: string
  platform_id: string
  status: string
}

export interface DispatchInventoryGroupMember {
  provider_id: DispatchProviderId
  uuid: string
  account_id: string
  name: string
}

export interface DispatchInventoryGroup {
  id: string
  name: string
  /** 'commander' when a coordinator bot leads, otherwise the room mode. */
  mode: string
  members: DispatchInventoryGroupMember[]
}

export interface DispatchInventory {
  accounts: DispatchInventoryAccount[]
  groups: DispatchInventoryGroup[]
}

export interface DispatchExecuteCommand {
  taskId: string
  targetKind: 'account' | 'group'
  providerId?: string
  accountUuid?: string
  groupId?: string
  prompt: string
}

export interface DispatchMediaEntry {
  kind: 'image' | 'video' | 'audio' | 'file'
  url?: string
  inline?: boolean
  mime?: string
  name?: string
  size_bytes?: number
}

export interface DispatchExecuteResult {
  status: 'done' | 'error' | 'cancelled'
  result?: string
  error?: string
  /** 'transient_pre_execution' only when the prompt provably never ran. */
  errorKind?: 'transient_pre_execution' | 'permanent'
  /** True when the platform turn may still be running after we report. */
  residualPossible?: boolean
  media?: DispatchMediaEntry[]
}

export interface DispatchErrorRecord {
  atMs: number
  scope: string
  message: string
  taskId?: string
}

export type DirectDispatchRuntimeState =
  | 'disabled'
  | 'unconfigured'
  | 'waiting-renderer'
  | 'connected'
  | 'auth-error'
  | 'offline-backoff'

export interface DirectDispatchStateView {
  config: {
    serverUrl: string
    enabled: boolean
    hasToken: boolean
  }
  runtime: {
    state: DirectDispatchRuntimeState
    runningTaskIds: string[]
    inventoryAccounts: number
    inventoryGroups: number
    lastPollAtMs?: number
    lastHeartbeatAtMs?: number
    lastError?: string
  }
  errors: DispatchErrorRecord[]
}

export type DirectDispatchRequest =
  | { op: 'getState' }
  | { op: 'save'; serverUrl: string; enabled: boolean; token?: string }
  | { op: 'clearToken' }
  | { op: 'clearErrors' }

export interface DirectDispatchBridge {
  request(request: DirectDispatchRequest): Promise<DirectDispatchStateView>
  pushInventory(inventory: DispatchInventory): void
  onExecute(
    listener: (command: DispatchExecuteCommand) => Promise<DispatchExecuteResult>
  ): () => void
  onCancel(listener: (taskId: string) => void): () => void
}
