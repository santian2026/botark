/**
 * Direct-dispatch poller: outbound HTTPS only, no inbound port.
 *
 * Loop: poll every 5s (claim one task, two-phase ack, execute via the
 * renderer executor, post the epoch-fenced result), heartbeat every 60s
 * with the account/group inventory, flush the result outbox every 30s so a
 * result produced while offline is re-sent until the Worker settles it.
 *
 * Safety invariants:
 * - A claimed task is executed only after a successful ack. An ambiguous
 *   ack (network/5xx) abandons execution and releases the claim via the
 *   next poll's ack_release_ids; a 409 ack never executes.
 * - Per-account serialization: a task holds locks for every account it can
 *   touch (group members included) before the executor sees it.
 * - Cancel is best-effort: the queue stopping waiting does not prove the
 *   platform turn stopped, so cancelled results carry residual_possible
 *   unless execution provably never started / confirmed stopped.
 * - The desktop passphrase is only ever a request header: never logged,
 *   never in error records (redactSecrets), never sent to the renderer.
 */
import type {
  DirectDispatchRuntimeState,
  DispatchExecuteCommand,
  DispatchExecuteResult,
  DispatchInventory
} from '@shared/directDispatch'
import {
  HEARTBEAT_INTERVAL_MS,
  MAX_BACKOFF_MS,
  MAX_CLAIMED_SLOTS,
  OUTBOX_FLUSH_INTERVAL_MS,
  POLL_INTERVAL_MS,
  isSettledResultReason,
  parseQueueTask,
  redactSecrets,
  toResultPayload,
  whitelistRefusal,
  type PollResponse,
  type QueueTask,
  type ResultPayload,
  type ResultResponse
} from './protocol'
import type { DirectDispatchStore } from './store'

export interface DispatchFetchResponse {
  status: number
  body: unknown
}

export type DispatchFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string }
) => Promise<DispatchFetchResponse>

export interface DirectDispatchDeps {
  store: DirectDispatchStore
  getToken: () => Promise<string | null>
  fetchFn: DispatchFetch
  /** Renderer executor; rejects only on transport failure. */
  execute: (command: DispatchExecuteCommand) => Promise<DispatchExecuteResult>
  cancelExecution: (taskId: string) => void
  executorReady: () => boolean
  inventory: () => DispatchInventory | null
  appVersion: string
  instanceId: string
  startedAtMs: number
  prevExit: 'clean' | 'unclean'
  restartCount: number
  now?: () => number
  pollIntervalMs?: number
  heartbeatIntervalMs?: number
  outboxIntervalMs?: number
  cancelGraceMs?: number
  log?: (message: string) => void
}

interface RunningTask {
  task: QueueTask
  lockKeys: string[]
  executionStarted: boolean
  cancelRequested: boolean
  cancelWaiters: Array<() => void>
  done: Promise<void>
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'HttpError'
  }
}

export class DirectDispatchService {
  private readonly deps: DirectDispatchDeps
  private readonly now: () => number
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  private started = false
  private polling = false
  private flushing = false
  private consecutiveFailures = 0
  private authError = false
  private lastError: string | undefined
  private lastPollAtMs: number | undefined
  private lastHeartbeatAtMs: number | undefined
  private readonly running = new Map<string, RunningTask>()
  private readonly lockHolders = new Map<string, string>()
  private lockWaiters: Array<{ taskId: string; keys: string[]; grant: () => void }> = []
  private tokenCache: string | null | undefined

  constructor(deps: DirectDispatchDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
  }

  // ---- lifecycle -------------------------------------------------------

  start(): void {
    if (this.started) return
    this.started = true
    void this.flushOutbox()
    this.schedulePoll(0)
    this.scheduleHeartbeat(0)
    this.scheduleOutbox(this.deps.outboxIntervalMs ?? OUTBOX_FLUSH_INTERVAL_MS)
  }

  stop(): void {
    this.started = false
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  /** Config or token changed: drop caches/backoff and reconnect promptly. */
  restart(): void {
    this.tokenCache = undefined
    this.consecutiveFailures = 0
    this.authError = false
    this.lastError = undefined
    if (!this.started) return
    void this.flushOutbox()
    this.schedulePoll(0)
    this.scheduleHeartbeat(0)
  }

  /** Inventory changed in the renderer: heartbeat soon so it is visible. */
  inventoryChanged(): void {
    if (this.started && this.configured()) this.scheduleHeartbeat(1_500)
  }

  private schedule(key: string, delayMs: number, run: () => void): void {
    if (!this.started) return
    const existing = this.timers.get(key)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(run, delayMs)
    timer.unref?.()
    this.timers.set(key, timer)
  }

  private schedulePoll(delayMs: number): void {
    this.schedule('poll', delayMs, () => void this.pollOnce())
  }

  private scheduleHeartbeat(delayMs: number): void {
    this.schedule('heartbeat', delayMs, () => void this.heartbeatOnce())
  }

  private scheduleOutbox(delayMs: number): void {
    this.schedule('outbox', delayMs, () => {
      void this.flushOutbox()
      this.scheduleOutbox(this.deps.outboxIntervalMs ?? OUTBOX_FLUSH_INTERVAL_MS)
    })
  }

  // ---- state -----------------------------------------------------------

  private configured(): boolean {
    const { serverUrl, enabled } = this.deps.store.config
    return enabled && Boolean(serverUrl)
  }

  runtimeState(hasToken: boolean): DirectDispatchRuntimeState {
    const { serverUrl, enabled } = this.deps.store.config
    if (!enabled) return 'disabled'
    if (!serverUrl || !hasToken) return 'unconfigured'
    if (this.authError) return 'auth-error'
    if (!this.deps.executorReady() || !this.deps.inventory()) return 'waiting-renderer'
    if (this.consecutiveFailures > 0) return 'offline-backoff'
    return 'connected'
  }

  runtimeView(hasToken: boolean) {
    const inventory = this.deps.inventory()
    return {
      state: this.runtimeState(hasToken),
      runningTaskIds: [...this.running.keys()],
      inventoryAccounts: inventory?.accounts.length ?? 0,
      inventoryGroups: inventory?.groups.length ?? 0,
      ...(this.lastPollAtMs ? { lastPollAtMs: this.lastPollAtMs } : {}),
      ...(this.lastHeartbeatAtMs ? { lastHeartbeatAtMs: this.lastHeartbeatAtMs } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {})
    }
  }

  private recordError(scope: string, message: string, taskId?: string): void {
    const clean = redactSecrets(message, this.tokenCache)
    if (this.lastError !== clean) {
      this.deps.store.recordError({ atMs: this.now(), scope, message: clean, ...(taskId ? { taskId } : {}) })
    }
    this.lastError = clean
    this.deps.log?.(`[direct-dispatch] ${scope}: ${clean}`)
  }

  // ---- HTTP ------------------------------------------------------------

  private async token(): Promise<string | null> {
    if (this.tokenCache === undefined) this.tokenCache = await this.deps.getToken()
    return this.tokenCache
  }

  async hasToken(): Promise<boolean> {
    return Boolean(await this.token())
  }

  private async post<T>(path: string, payload: unknown): Promise<T> {
    const { serverUrl } = this.deps.store.config
    const token = await this.token()
    if (!serverUrl || !token) throw new Error('直调派活未配置服务器地址或桌面口令')
    const res = await this.deps.fetchFn(`${serverUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-desktop-token': token,
        'user-agent': `BotArk/${this.deps.appVersion}`
      },
      body: JSON.stringify(payload)
    })
    if (res.status === 401 || res.status === 403) {
      this.authError = true
      throw new HttpError(res.status, `派活服务器拒绝桌面口令（HTTP ${res.status}），请核对设置里的桌面口令与服务器地址`)
    }
    if (res.status < 200 || res.status >= 300) {
      const detail =
        res.body && typeof res.body === 'object'
          ? String((res.body as Record<string, unknown>).message ?? (res.body as Record<string, unknown>).error ?? '')
          : ''
      throw new HttpError(res.status, `派活服务器返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`)
    }
    this.authError = false
    return res.body as T
  }

  // ---- heartbeat -------------------------------------------------------

  async heartbeatOnce(): Promise<void> {
    try {
      if (this.configured() && (await this.hasToken())) {
        const inventory = this.deps.inventory()
        if (inventory && this.deps.executorReady()) {
          await this.post('/v1/desktop/heartbeat', {
            accounts: inventory.accounts,
            groups: inventory.groups,
            app_version: this.deps.appVersion,
            status: {
              boot_id: this.deps.instanceId,
              started_at_ms: this.deps.startedAtMs,
              prev_exit: this.deps.prevExit,
              restart_count: this.deps.restartCount,
              dispatch: {
                state: this.runtimeState(true),
                running_task_ids: [...this.running.keys()],
                slots_used: this.running.size,
                ...(this.lastPollAtMs ? { last_poll_at_ms: this.lastPollAtMs } : {})
              }
            }
          })
          this.lastHeartbeatAtMs = this.now()
        }
      }
    } catch (error) {
      this.recordError('heartbeat', error instanceof Error ? error.message : String(error))
    } finally {
      this.scheduleHeartbeat(this.deps.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS)
    }
  }

  // ---- poll / claim / ack ----------------------------------------------

  async pollOnce(): Promise<void> {
    if (this.polling) return
    this.polling = true
    let nextDelay = this.deps.pollIntervalMs ?? POLL_INTERVAL_MS
    try {
      if (!this.configured() || !(await this.hasToken())) return
      const inventory = this.deps.inventory()
      const canClaim =
        this.deps.executorReady() &&
        Boolean(inventory && inventory.accounts.length + inventory.groups.length > 0) &&
        this.running.size < MAX_CLAIMED_SLOTS
      const releases = this.deps.store.ackReleases.slice(0, 16)
      const res = await this.post<PollResponse>('/v1/desktop/poll', {
        ack_required: true,
        instance_id: this.deps.instanceId,
        running_ids: [...this.running.keys()].slice(0, 16),
        ack_release_ids: releases,
        claim: canClaim
      })
      this.lastPollAtMs = this.now()
      this.consecutiveFailures = 0
      this.lastError = undefined
      // A release the Worker did not free can never match later (epoch only
      // moves forward); drop everything we sent on a successful poll.
      if (releases.length) this.deps.store.removeAckReleases(releases.map((r) => r.id))
      for (const id of Array.isArray(res.cancel_ids) ? res.cancel_ids : []) {
        this.requestCancel(id)
      }
      if (res.task) await this.handleClaim(res.task)
    } catch (error) {
      this.consecutiveFailures += 1
      nextDelay = Math.min(
        (this.deps.pollIntervalMs ?? POLL_INTERVAL_MS) * 2 ** Math.min(this.consecutiveFailures, 4),
        MAX_BACKOFF_MS
      )
      if (this.authError) nextDelay = MAX_BACKOFF_MS
      this.recordError('poll', error instanceof Error ? error.message : String(error))
    } finally {
      this.polling = false
      this.schedulePoll(nextDelay)
    }
  }

  private async handleClaim(rawTask: unknown): Promise<void> {
    const task = parseQueueTask(rawTask)
    if (!task) {
      const raw = rawTask as Record<string, unknown> | null
      if (raw && typeof raw.id === 'string' && Number.isInteger(raw.epoch)) {
        this.deps.store.enqueueAckRelease({
          id: raw.id,
          epoch: raw.epoch as number,
          instance_id: this.deps.instanceId
        })
      }
      this.recordError('claim', '领到格式异常的任务，已放弃执行并释放领取')
      return
    }
    if (this.running.has(task.id)) return
    if (task.cancel_requested) {
      // Cancel won before ack: ack would 409; release so it ends cancelled.
      this.deps.store.enqueueAckRelease({ id: task.id, epoch: task.epoch, instance_id: this.deps.instanceId })
      return
    }
    try {
      await this.post(`/v1/desktop/tasks/${task.id}/ack`, {
        epoch: task.epoch,
        instance_id: this.deps.instanceId
      })
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        // stale_epoch / instance_mismatch / not_running / cancel_requested:
        // the claim is no longer ours. Never execute.
        this.recordError('ack', `任务领取已失效，未执行（${error.message}）`, task.id)
        return
      }
      // Ambiguous ack: it may or may not have landed. Do not execute;
      // release the claim on the next poll instead of locking the lease.
      this.deps.store.enqueueAckRelease({ id: task.id, epoch: task.epoch, instance_id: this.deps.instanceId })
      this.recordError('ack', 'ack 结果不确定，已放弃执行并排队释放领取', task.id)
      return
    }
    const running: RunningTask = {
      task,
      lockKeys: this.lockKeysFor(task),
      executionStarted: false,
      cancelRequested: false,
      cancelWaiters: [],
      done: Promise.resolve()
    }
    this.running.set(task.id, running)
    running.done = this.runTask(running).finally(() => {
      this.running.delete(task.id)
      this.releaseLocks(running)
    })
    void running.done.catch(() => undefined)
  }

  private lockKeysFor(task: QueueTask): string[] {
    const inventory = this.deps.inventory()
    if (task.target_kind === 'account') {
      const account = inventory?.accounts.find((a) => a.uuid === task.account_uuid)
      return [account ? `account:${account.account_id}` : `bot:${task.account_uuid}`]
    }
    const group = inventory?.groups.find((g) => g.id === task.group_id)
    if (!group?.members.length) return [`group:${task.group_id}`]
    return [...new Set(group.members.map((m) => `account:${m.account_id}`))]
  }

  // ---- per-account serialization ---------------------------------------

  private acquireLocks(running: RunningTask): Promise<boolean> {
    return new Promise((resolve) => {
      const waiter = {
        taskId: running.task.id,
        keys: running.lockKeys,
        grant: () => resolve(true)
      }
      this.lockWaiters.push(waiter)
      running.cancelWaiters.push(() => {
        const idx = this.lockWaiters.indexOf(waiter)
        if (idx >= 0) {
          this.lockWaiters.splice(idx, 1)
          resolve(false)
        }
      })
      this.pumpLocks()
    })
  }

  private pumpLocks(): void {
    for (let i = 0; i < this.lockWaiters.length; ) {
      const waiter = this.lockWaiters[i]!
      const blockedByHolder = waiter.keys.some((k) => this.lockHolders.has(k))
      const blockedByEarlier = this.lockWaiters
        .slice(0, i)
        .some((earlier) => earlier.keys.some((k) => waiter.keys.includes(k)))
      if (blockedByHolder || blockedByEarlier) {
        i += 1
        continue
      }
      this.lockWaiters.splice(i, 1)
      for (const key of waiter.keys) this.lockHolders.set(key, waiter.taskId)
      waiter.grant()
    }
  }

  private releaseLocks(running: RunningTask): void {
    let changed = false
    for (const key of running.lockKeys) {
      if (this.lockHolders.get(key) === running.task.id) {
        this.lockHolders.delete(key)
        changed = true
      }
    }
    if (changed) this.pumpLocks()
  }

  // ---- execution ---------------------------------------------------------

  private async runTask(running: RunningTask): Promise<void> {
    const { task } = running
    const refusal = whitelistRefusal(task)
    if (refusal) {
      await this.reportResult(task, { status: 'error', error: refusal, errorKind: 'permanent' })
      return
    }
    const locked = await this.acquireLocks(running)
    if (!locked || running.cancelRequested) {
      await this.reportResult(task, {
        status: 'cancelled',
        error: '任务在开始执行前被取消',
        errorKind: 'transient_pre_execution'
      })
      return
    }
    if (!this.deps.executorReady()) {
      await this.reportResult(task, {
        status: 'error',
        error: 'BotArk 窗口未就绪，任务未执行',
        errorKind: 'transient_pre_execution'
      })
      return
    }
    running.executionStarted = true
    const command: DispatchExecuteCommand = {
      taskId: task.id,
      targetKind: task.target_kind,
      ...(task.provider_id ? { providerId: task.provider_id } : {}),
      ...(task.account_uuid ? { accountUuid: task.account_uuid } : {}),
      ...(task.group_id ? { groupId: task.group_id } : {}),
      prompt: task.prompt
    }
    const outcome = await this.executeWithCancelAndDeadline(running, command)
    await this.reportResult(task, outcome)
  }

  private executeWithCancelAndDeadline(
    running: RunningTask,
    command: DispatchExecuteCommand
  ): Promise<DispatchExecuteResult> {
    const leaseDeadline = running.task.lease_expires_at
      ? running.task.lease_expires_at - 30_000
      : this.now() + 1_100_000
    const deadlineMs = Math.max(1_000, Math.min(leaseDeadline - this.now(), 1_100_000))
    return new Promise((resolve) => {
      let settled = false
      const settle = (outcome: DispatchExecuteResult) => {
        if (settled) return
        settled = true
        clearTimeout(deadlineTimer)
        resolve(
          running.cancelRequested && outcome.status !== 'cancelled'
            ? {
                status: 'cancelled',
                error: '任务已被取消；平台回合可能仍在运行，请在 BotArk 里核对是否真停',
                residualPossible: outcome.residualPossible ?? true
              }
            : outcome
        )
      }
      const deadlineTimer = setTimeout(() => {
        this.deps.cancelExecution(running.task.id)
        settle({
          status: 'error',
          error: '执行超时（接近任务租约上限），平台回合可能仍在运行',
          residualPossible: true
        })
      }, deadlineMs)
      deadlineTimer.unref?.()
      running.cancelWaiters.push(() => {
        const grace = setTimeout(() => {
          settle({
            status: 'cancelled',
            error: '任务已被取消；平台回合可能仍在运行，请在 BotArk 里核对是否真停',
            residualPossible: true
          })
        }, this.deps.cancelGraceMs ?? 15_000)
        grace.unref?.()
      })
      this.deps.execute(command).then(
        (outcome) => settle(outcome),
        (error: unknown) =>
          settle({
            status: 'error',
            error: `执行通道异常：${error instanceof Error ? error.message : String(error)}`,
            residualPossible: true
          })
      )
    })
  }

  requestCancel(taskId: string): void {
    const running = this.running.get(taskId)
    if (!running || running.cancelRequested) return
    running.cancelRequested = true
    if (running.executionStarted) this.deps.cancelExecution(taskId)
    for (const waiter of running.cancelWaiters.splice(0)) waiter()
  }

  // ---- result / outbox ---------------------------------------------------

  private async reportResult(task: QueueTask, outcome: DispatchExecuteResult): Promise<void> {
    const payload = toResultPayload(task, outcome, this.now())
    // Outbox first: a crash or network drop after execution must not lose
    // the result. flushOutbox removes it once the Worker settles it.
    this.deps.store.enqueueResult(payload)
    await this.flushOutbox()
  }

  async flushOutbox(): Promise<void> {
    if (this.flushing || !this.configured() || !(await this.hasToken())) return
    this.flushing = true
    try {
      for (const payload of this.deps.store.outbox) {
        const settled = await this.postResult(payload)
        if (!settled) break
      }
    } finally {
      this.flushing = false
    }
  }

  private async postResult(payload: ResultPayload): Promise<boolean> {
    try {
      const res = await this.post<ResultResponse>(`/v1/desktop/tasks/${payload.taskId}/result`, {
        status: payload.status,
        result: payload.result,
        error: payload.error,
        epoch: payload.epoch,
        ...(payload.error_kind ? { error_kind: payload.error_kind } : {}),
        ...(payload.residual_possible ? { residual_possible: true } : {})
      })
      if (res.applied || isSettledResultReason(res.reason)) {
        this.deps.store.removeResult(payload.taskId)
        if (!res.applied) {
          this.recordError('result', `结果未被队列接受（${res.reason}），已停止重发`, payload.taskId)
        }
        return true
      }
      return false
    } catch (error) {
      // Network/auth/5xx: keep in outbox, retry on the 30s flush.
      this.recordError('result', error instanceof Error ? error.message : String(error), payload.taskId)
      return false
    }
  }

  /** Test/diagnostic helper: resolves when no claimed task is running. */
  async whenIdle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.allSettled([...this.running.values()].map((r) => r.done))
    }
  }
}
