import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DispatchExecuteCommand, DispatchInventory } from '@shared/directDispatch'
import { DirectDispatchService, type DispatchFetch } from './service'
import { DirectDispatchStore } from './store'

const TOKEN = 'd'.repeat(32)
const INSTANCE = '22222222-2222-4222-8222-222222222222'

const INVENTORY: DispatchInventory = {
  accounts: [
    { provider_id: 'hark', uuid: 'bot_hark', alias: 'Hark', account_id: 'acc_1', platform_id: 'hark', status: 'online' },
    { provider_id: 'grok', uuid: 'bot_grok', alias: 'Grok', account_id: 'acc_1', platform_id: 'grok', status: 'online' }
  ],
  groups: []
}

function task(id: string, provider = 'hark', uuid = 'bot_hark', epoch = 1) {
  return {
    id,
    status: 'running',
    target_kind: 'account',
    provider_id: provider,
    account_uuid: uuid,
    group_id: null,
    prompt: 'do it',
    cancel_requested: false,
    epoch,
    attempts: 1,
    lease_expires_at: Date.now() + 1_200_000
  }
}

interface Call {
  path: string
  body: Record<string, unknown>
  headers: Record<string, string>
}

function harness(
  routes: (call: Call, calls: Call[]) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>,
  execute: (command: DispatchExecuteCommand) => Promise<{ status: 'done'; result: string }> = async () => ({
    status: 'done',
    result: 'ok'
  }),
  opts: { executorReady?: boolean } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'direct-dispatch-'))
  const store = new DirectDispatchStore(dir)
  store.saveConfig({ serverUrl: 'https://queue.example.workers.dev', enabled: true })
  const calls: Call[] = []
  const fetchFn: DispatchFetch = async (url, init) => {
    const call: Call = {
      path: new URL(url).pathname,
      body: JSON.parse(init.body) as Record<string, unknown>,
      headers: init.headers
    }
    calls.push(call)
    return routes(call, calls)
  }
  const executed: DispatchExecuteCommand[] = []
  const service = new DirectDispatchService({
    store,
    getToken: async () => TOKEN,
    fetchFn,
    execute: async (command) => {
      executed.push(command)
      return execute(command)
    },
    cancelExecution: () => undefined,
    executorReady: () => opts.executorReady ?? true,
    inventory: () => INVENTORY,
    appVersion: '0.21.1',
    instanceId: INSTANCE,
    startedAtMs: 1_000,
    prevExit: 'clean',
    restartCount: 0,
    cancelGraceMs: 10
  })
  return { service, store, calls, executed }
}

const emptyPoll = { status: 200, body: { ok: true, task: null, cancel_ids: [], ack_released_ids: [] } }

describe('DirectDispatchService', () => {
  it('heartbeats inventory + status and polls with ack_required + instance_id', async () => {
    const { service, calls } = harness(() => emptyPoll)
    await service.heartbeatOnce()
    await service.pollOnce()
    const heartbeat = calls.find((c) => c.path.endsWith('/heartbeat'))!
    expect(heartbeat.body.accounts).toHaveLength(2)
    expect((heartbeat.body.status as Record<string, unknown>).boot_id).toBe(INSTANCE)
    expect(heartbeat.headers.authorization).toBe(`Bearer ${TOKEN}`)
    expect(heartbeat.headers['x-desktop-token']).toBe(TOKEN)
    const poll = calls.find((c) => c.path.endsWith('/poll'))!
    expect(poll.body).toMatchObject({ ack_required: true, instance_id: INSTANCE, claim: true })
  })

  it('claims, acks, executes and posts an epoch-fenced result', async () => {
    const id = '33333333-3333-4333-8333-333333333333'
    let claimed = false
    const { service, calls, executed, store } = harness((call) => {
      if (call.path.endsWith('/poll')) {
        if (claimed) return emptyPoll
        claimed = true
        return { status: 200, body: { ok: true, task: task(id, 'hark', 'bot_hark', 7), cancel_ids: [], ack_released_ids: [] } }
      }
      if (call.path.endsWith('/ack')) return { status: 200, body: { ok: true, acked: true } }
      if (call.path.endsWith('/result')) return { status: 200, body: { ok: true, applied: true, reason: 'applied' } }
      return emptyPoll
    })
    await service.pollOnce()
    await service.whenIdle()
    expect(executed).toHaveLength(1)
    const ack = calls.find((c) => c.path.endsWith('/ack'))!
    expect(ack.body).toEqual({ epoch: 7, instance_id: INSTANCE })
    const result = calls.find((c) => c.path.endsWith('/result'))!
    expect(result.body).toMatchObject({ status: 'done', result: 'ok', epoch: 7 })
    expect(store.outbox).toHaveLength(0)
  })

  it('does not execute on ambiguous ack and releases the claim on next poll', async () => {
    const id = '44444444-4444-4444-8444-444444444444'
    let polls = 0
    const { service, calls, executed } = harness((call) => {
      if (call.path.endsWith('/poll')) {
        polls += 1
        if (polls === 1) {
          return { status: 200, body: { ok: true, task: task(id), cancel_ids: [], ack_released_ids: [] } }
        }
        return { status: 200, body: { ok: true, task: null, cancel_ids: [], ack_released_ids: [id] } }
      }
      if (call.path.endsWith('/ack')) throw new Error('socket reset')
      return emptyPoll
    })
    await service.pollOnce()
    expect(executed).toHaveLength(0)
    await service.pollOnce()
    const secondPoll = calls.filter((c) => c.path.endsWith('/poll'))[1]!
    expect(secondPoll.body.ack_release_ids).toEqual([{ id, epoch: 1, instance_id: INSTANCE }])
  })

  it('does not execute when ack is fenced out with 409', async () => {
    const id = '55555555-5555-4555-8555-555555555555'
    let claimed = false
    const { service, executed } = harness((call) => {
      if (call.path.endsWith('/poll')) {
        if (claimed) return emptyPoll
        claimed = true
        return { status: 200, body: { ok: true, task: task(id), cancel_ids: [], ack_released_ids: [] } }
      }
      if (call.path.endsWith('/ack')) return { status: 409, body: { ok: false, error: 'cancel_requested' } }
      return emptyPoll
    })
    await service.pollOnce()
    await service.whenIdle()
    expect(executed).toHaveLength(0)
  })

  it('refuses non-whitelisted providers without executing', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    let claimed = false
    const { service, calls, executed } = harness((call) => {
      if (call.path.endsWith('/poll')) {
        if (claimed) return emptyPoll
        claimed = true
        return { status: 200, body: { ok: true, task: task(id, 'hermes', 'bot_x'), cancel_ids: [], ack_released_ids: [] } }
      }
      if (call.path.endsWith('/ack')) return { status: 200, body: { ok: true, acked: true } }
      if (call.path.endsWith('/result')) return { status: 200, body: { ok: true, applied: true, reason: 'applied' } }
      return emptyPoll
    })
    await service.pollOnce()
    await service.whenIdle()
    expect(executed).toHaveLength(0)
    const result = calls.find((c) => c.path.endsWith('/result'))!
    expect(result.body).toMatchObject({ status: 'error', error_kind: 'permanent' })
  })

  it('keeps the result in the outbox while offline and re-sends on flush', async () => {
    const id = '77777777-7777-4777-8777-777777777777'
    let claimed = false
    let resultAttempts = 0
    const { service, store } = harness((call) => {
      if (call.path.endsWith('/poll')) {
        if (claimed) return emptyPoll
        claimed = true
        return { status: 200, body: { ok: true, task: task(id), cancel_ids: [], ack_released_ids: [] } }
      }
      if (call.path.endsWith('/ack')) return { status: 200, body: { ok: true, acked: true } }
      if (call.path.endsWith('/result')) {
        resultAttempts += 1
        if (resultAttempts === 1) throw new Error('offline')
        return { status: 200, body: { ok: true, applied: true, reason: 'late_accepted', late: true } }
      }
      return emptyPoll
    })
    await service.pollOnce()
    await service.whenIdle()
    expect(store.outbox).toHaveLength(1)
    await service.flushOutbox()
    expect(store.outbox).toHaveLength(0)
    expect(resultAttempts).toBe(2)
  })

  it('reports cancelled with residual_possible when cancel_ids arrive mid-run', async () => {
    const id = '88888888-8888-4888-8888-888888888888'
    let polls = 0
    let releaseExecute!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseExecute = resolve
    })
    const { service, calls } = harness(
      (call) => {
        if (call.path.endsWith('/poll')) {
          polls += 1
          if (polls === 1) {
            return { status: 200, body: { ok: true, task: task(id), cancel_ids: [], ack_released_ids: [] } }
          }
          return { status: 200, body: { ok: true, task: null, cancel_ids: [id], ack_released_ids: [] } }
        }
        if (call.path.endsWith('/ack')) return { status: 200, body: { ok: true, acked: true } }
        if (call.path.endsWith('/result')) return { status: 200, body: { ok: true, applied: true, reason: 'applied' } }
        return emptyPoll
      },
      async () => {
        await gate
        return { status: 'done', result: 'late' }
      }
    )
    await service.pollOnce()
    await service.pollOnce()
    await service.whenIdle()
    releaseExecute()
    const result = calls.find((c) => c.path.endsWith('/result'))!
    expect(result.body).toMatchObject({ status: 'cancelled', residual_possible: true })
  })

  it('serializes tasks that share an account', async () => {
    const ids = ['99999999-9999-4999-8999-999999999999', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']
    let claimed = 0
    const order: string[] = []
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const { service } = harness(
      (call) => {
        if (call.path.endsWith('/poll')) {
          if (claimed >= ids.length) return emptyPoll
          const id = ids[claimed++]!
          const t = claimed === 1 ? task(id, 'hark', 'bot_hark') : task(id, 'grok', 'bot_grok')
          return { status: 200, body: { ok: true, task: t, cancel_ids: [], ack_released_ids: [] } }
        }
        if (call.path.endsWith('/ack')) return { status: 200, body: { ok: true, acked: true } }
        if (call.path.endsWith('/result')) return { status: 200, body: { ok: true, applied: true, reason: 'applied' } }
        return emptyPoll
      },
      async (command) => {
        order.push(`start:${command.taskId}`)
        if (command.taskId === ids[0]) await gate
        order.push(`end:${command.taskId}`)
        return { status: 'done', result: 'ok' }
      }
    )
    await service.pollOnce()
    await service.pollOnce()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(order).toEqual([`start:${ids[0]}`])
    releaseFirst()
    await service.whenIdle()
    expect(order).toEqual([`start:${ids[0]}`, `end:${ids[0]}`, `start:${ids[1]}`, `end:${ids[1]}`])
  })

  it('polls with claim=false while the renderer is not ready', async () => {
    const { service, calls } = harness(() => emptyPoll, undefined, { executorReady: false })
    await service.pollOnce()
    expect(calls[0]!.body.claim).toBe(false)
  })
})
