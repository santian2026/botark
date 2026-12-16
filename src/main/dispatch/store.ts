/**
 * Local persistence for direct dispatch. The desktop passphrase is NOT here:
 * it lives in the security vault (safeStorage). This file holds only the
 * server URL / enabled flag, the result outbox (offline re-send), pending
 * ack releases, recent error records and boot bookkeeping.
 */
import { join } from 'node:path'
import type { DispatchErrorRecord } from '@shared/directDispatch'
import { readJsonFile, writeJsonAtomic } from '../jsonFile'
import type { AckRelease, ResultPayload } from './protocol'

export interface DirectDispatchConfig {
  serverUrl: string
  enabled: boolean
}

interface PersistedState {
  config: DirectDispatchConfig
  outbox: ResultPayload[]
  ackReleases: AckRelease[]
  errors: DispatchErrorRecord[]
  boot: { cleanExit: boolean; restartCount: number }
}

const MAX_ERROR_RECORDS = 100
const MAX_OUTBOX = 64

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

export class DirectDispatchStore {
  private readonly path: string
  private state: PersistedState

  constructor(userDataDir: string) {
    this.path = join(userDataDir, 'direct-dispatch.json')
    const raw = readJsonFile<Partial<PersistedState>>(this.path, {}, (v) => isRecord(v))
    this.state = {
      config: {
        serverUrl: typeof raw.config?.serverUrl === 'string' ? raw.config.serverUrl : '',
        enabled: raw.config?.enabled === true
      },
      outbox: Array.isArray(raw.outbox) ? raw.outbox.filter(isRecord) as unknown as ResultPayload[] : [],
      ackReleases: Array.isArray(raw.ackReleases) ? raw.ackReleases.filter(isRecord) as unknown as AckRelease[] : [],
      errors: Array.isArray(raw.errors) ? raw.errors.filter(isRecord) as unknown as DispatchErrorRecord[] : [],
      boot: {
        cleanExit: raw.boot?.cleanExit !== false,
        restartCount: typeof raw.boot?.restartCount === 'number' ? raw.boot.restartCount : 0
      }
    }
  }

  private persist(): void {
    try {
      writeJsonAtomic(this.path, this.state)
    } catch {
      /* persistence failure must not crash dispatch; in-memory state stands */
    }
  }

  get config(): DirectDispatchConfig {
    return { ...this.state.config }
  }

  saveConfig(config: DirectDispatchConfig): void {
    this.state.config = { ...config }
    this.persist()
  }

  get outbox(): ResultPayload[] {
    return [...this.state.outbox]
  }

  /** First write wins locally too: one pending result per task. */
  enqueueResult(payload: ResultPayload): void {
    if (this.state.outbox.some((p) => p.taskId === payload.taskId)) return
    this.state.outbox = [...this.state.outbox, payload].slice(-MAX_OUTBOX)
    this.persist()
  }

  removeResult(taskId: string): void {
    const next = this.state.outbox.filter((p) => p.taskId !== taskId)
    if (next.length !== this.state.outbox.length) {
      this.state.outbox = next
      this.persist()
    }
  }

  get ackReleases(): AckRelease[] {
    return [...this.state.ackReleases]
  }

  enqueueAckRelease(release: AckRelease): void {
    if (this.state.ackReleases.some((r) => r.id === release.id && r.epoch === release.epoch)) return
    this.state.ackReleases = [...this.state.ackReleases, release].slice(-32)
    this.persist()
  }

  removeAckReleases(ids: string[]): void {
    if (!ids.length) return
    const drop = new Set(ids)
    const next = this.state.ackReleases.filter((r) => !drop.has(r.id))
    if (next.length !== this.state.ackReleases.length) {
      this.state.ackReleases = next
      this.persist()
    }
  }

  get errors(): DispatchErrorRecord[] {
    return [...this.state.errors]
  }

  recordError(record: DispatchErrorRecord): void {
    this.state.errors = [record, ...this.state.errors].slice(0, MAX_ERROR_RECORDS)
    this.persist()
  }

  clearErrors(): void {
    this.state.errors = []
    this.persist()
  }

  /**
   * Boot bookkeeping for the heartbeat status object. Returns how the
   * previous process exited; marks this process unclean until stop().
   */
  beginBoot(): { prevExit: 'clean' | 'unclean'; restartCount: number } {
    const prevExit = this.state.boot.cleanExit ? 'clean' : 'unclean'
    const restartCount = this.state.boot.restartCount + (prevExit === 'unclean' ? 1 : 0)
    this.state.boot = { cleanExit: false, restartCount }
    this.persist()
    return { prevExit, restartCount }
  }

  markCleanExit(): void {
    this.state.boot = { ...this.state.boot, cleanExit: true }
    this.persist()
  }
}
