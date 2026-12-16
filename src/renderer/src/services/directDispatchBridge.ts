/**
 * Renderer side of direct dispatch: pushes the whitelisted account/group
 * inventory to the main-process poller and executes claimed tasks through
 * the existing bot store / collaboration rooms, so dispatched turns are
 * visible in BotArk exactly like manually sent ones.
 */
import {
  dispatchProviderForPlatform,
  isWhitelistedProvider,
  type DispatchExecuteCommand,
  type DispatchExecuteResult,
  type DispatchMediaEntry
} from '@shared/directDispatch'
import { getBridge } from '@/lib/bridge'
import { stopRoom, submitBrief, useRooms } from '@/rooms/roomStore'
import { useBotStore } from '@/store/botStore'
import {
  buildDispatchInventory,
  formatGroupResult,
  mediaEntriesFromParts
} from './directDispatchInventory'

const SINGLE_DEADLINE_MS = 1_050_000
const GROUP_DEADLINE_MS = 780_000
const POLL_MS = 500
const QUIET_SETTLE_MS = 1_500

interface ActiveTask {
  cancelled: boolean
  botId?: string
  roomId?: string
}

const active = new Map<string, ActiveTask>()

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function cancelledResult(): DispatchExecuteResult {
  return {
    status: 'cancelled',
    error: '任务已被取消；平台回合可能仍在运行，请在 BotArk 里核对是否真停',
    residualPossible: true
  }
}

async function executeAccount(
  command: DispatchExecuteCommand,
  task: ActiveTask
): Promise<DispatchExecuteResult> {
  const provider = command.providerId ?? ''
  if (!isWhitelistedProvider(provider)) {
    return { status: 'error', error: `平台 ${provider || '(空)'} 不在直调白名单内，已拒绝执行`, errorKind: 'permanent' }
  }
  const store = useBotStore.getState()
  const bot = store.bots.find((b) => b.id === command.accountUuid)
  if (!bot) {
    return { status: 'error', error: '目标账号已不在 BotArk 清单中（可能已删除或掉线），未执行', errorKind: 'transient_pre_execution' }
  }
  if (dispatchProviderForPlatform(bot.platformId) !== provider) {
    return { status: 'error', error: '目标平台与任务不一致，已拒绝执行', errorKind: 'permanent' }
  }
  task.botId = bot.id
  let account = store.accounts[bot.activeAccountId]
  if (!account || account.status === 'offline' || account.status === 'error') {
    await store.connectAccount(bot.activeAccountId).catch(() => undefined)
    account = useBotStore.getState().accounts[bot.activeAccountId]
  }
  if (!account || account.status === 'offline' || account.status === 'error') {
    return {
      status: 'error',
      error: `账号未登录或掉线（${account?.statusDetail ?? account?.status ?? '未知'}），请在 BotArk 里重新登录后重派`,
      errorKind: 'transient_pre_execution'
    }
  }
  if (task.cancelled) {
    return { status: 'cancelled', error: '任务在开始执行前被取消', errorKind: 'transient_pre_execution' }
  }

  // Serialize against a manual turn in the same bot conversation.
  const idleDeadline = Date.now() + SINGLE_DEADLINE_MS
  while (useBotStore.getState().typing[bot.id]) {
    if (task.cancelled) {
      return { status: 'cancelled', error: '任务在开始执行前被取消', errorKind: 'transient_pre_execution' }
    }
    if (Date.now() >= idleDeadline) {
      return { status: 'error', error: '该账号上一轮对话长时间未结束，任务未执行', errorKind: 'transient_pre_execution' }
    }
    await sleep(POLL_MS)
  }
  const baseline = new Set((useBotStore.getState().messages[bot.id] ?? []).map((m) => m.id))
  const deadline = Date.now() + SINGLE_DEADLINE_MS
  let sendSettled = false
  const sendPromise = useBotStore
    .getState()
    .sendMessage(bot.id, command.prompt)
    .catch(() => undefined)
    .finally(() => {
      sendSettled = true
    })

  let quietSince: number | undefined
  let lastSignature = ''
  for (;;) {
    if (task.cancelled) return cancelledResult()
    const state = useBotStore.getState()
    const fresh = (state.messages[bot.id] ?? []).filter((m) => !baseline.has(m.id))
    const userMessage = fresh.find((m) => m.role === 'user')
    const replies = fresh.filter((m) => m.role === 'bot' && (m.text.trim() || m.media?.length))
    if (userMessage?.delivery === 'failed' && !replies.length) {
      return {
        status: 'error',
        error: userMessage.error ?? '消息发送失败',
        residualPossible: false
      }
    }
    const signature = replies.map((m) => `${m.id}:${m.text.length}:${m.media?.length ?? 0}`).join('|')
    if (signature !== lastSignature) {
      lastSignature = signature
      quietSince = undefined
    }
    const typing = Boolean(state.typing[bot.id])
    if (replies.length && sendSettled && !typing) {
      quietSince ??= Date.now()
      if (Date.now() - quietSince >= QUIET_SETTLE_MS) {
        const media: DispatchMediaEntry[] = replies.flatMap((m) => mediaEntriesFromParts(m.media))
        return {
          status: 'done',
          result: replies.map((m) => m.text.trim()).filter(Boolean).join('\n\n') || '（媒体）',
          ...(media.length ? { media } : {})
        }
      }
    } else {
      quietSince = undefined
    }
    if (Date.now() >= deadline) {
      void sendPromise
      if (replies.length) {
        const media = replies.flatMap((m) => mediaEntriesFromParts(m.media))
        return {
          status: 'done',
          result: `（超时返回，以下为已收到的部分结果）\n\n${replies.map((m) => m.text.trim()).filter(Boolean).join('\n\n')}`,
          ...(media.length ? { media } : {}),
          residualPossible: true
        }
      }
      return {
        status: 'error',
        error:
          userMessage?.delivery === 'no-reply' || userMessage?.delivery === 'accepted'
            ? '消息已送达但等待回复超时，平台回合可能仍在运行'
            : '等待回复超时，平台回合可能仍在运行',
        residualPossible: true
      }
    }
    await sleep(POLL_MS)
  }
}

async function executeGroup(
  command: DispatchExecuteCommand,
  task: ActiveTask
): Promise<DispatchExecuteResult> {
  const room = useRooms.getState().rooms.find((r) => r.id === command.groupId)
  if (!room) {
    return { status: 'error', error: '目标群已不在 BotArk 清单中，未执行', errorKind: 'transient_pre_execution' }
  }
  const outsider = room.members.find((m) => !dispatchProviderForPlatform(m.platform))
  if (outsider) {
    return {
      status: 'error',
      error: `群里含白名单外成员（${outsider.name} / ${outsider.platform}），整群拒绝执行`,
      errorKind: 'permanent'
    }
  }
  if (task.cancelled) {
    return { status: 'cancelled', error: '任务在开始执行前被取消', errorKind: 'transient_pre_execution' }
  }
  task.roomId = room.id
  // submitBrief stops any current room run; never kill a manual run for dispatch.
  const idleDeadline = Date.now() + GROUP_DEADLINE_MS
  while (useRooms.getState().speakers[room.id]) {
    if (task.cancelled) {
      return { status: 'cancelled', error: '任务在开始执行前被取消', errorKind: 'transient_pre_execution' }
    }
    if (Date.now() >= idleDeadline) {
      return { status: 'error', error: '该群上一轮讨论长时间未结束，任务未执行', errorKind: 'transient_pre_execution' }
    }
    await sleep(POLL_MS)
  }
  const baseline = new Set((useRooms.getState().rooms.find((r) => r.id === room.id)?.messages ?? []).map((m) => m.id))
  const deadline = Date.now() + GROUP_DEADLINE_MS
  let settled = false
  const run = submitBrief(room.id, command.prompt, { author: '三天直调' })
    .catch(() => undefined)
    .finally(() => {
      settled = true
    })

  for (;;) {
    if (task.cancelled) return cancelledResult()
    const state = useRooms.getState()
    const current = state.rooms.find((r) => r.id === room.id)
    const fresh = (current?.messages ?? []).filter((m) => !baseline.has(m.id))
    const posts = fresh.filter((m) => m.authorBotId && (m.text.trim() || m.media?.length))
    const media = posts.flatMap((m) => mediaEntriesFromParts(m.media))
    if (settled) {
      const roomError = state.errors[room.id]
      if (posts.length) {
        return {
          status: 'done',
          result: formatGroupResult(current ?? room, fresh),
          ...(media.length ? { media } : {})
        }
      }
      return {
        status: 'error',
        error: roomError ?? '群任务结束但没有任何成员回复',
        residualPossible: false
      }
    }
    if (Date.now() >= deadline) {
      stopRoom(room.id)
      void run
      if (posts.length) {
        return {
          status: 'done',
          result: `（超时返回，以下为已收到的部分结果）\n\n${formatGroupResult(current ?? room, fresh)}`,
          ...(media.length ? { media } : {}),
          residualPossible: true
        }
      }
      return { status: 'error', error: '群任务超时且无成员回复，成员回合可能仍在运行', residualPossible: true }
    }
    await sleep(POLL_MS)
  }
}

async function execute(command: DispatchExecuteCommand): Promise<DispatchExecuteResult> {
  const task: ActiveTask = { cancelled: false }
  active.set(command.taskId, task)
  try {
    return command.targetKind === 'group'
      ? await executeGroup(command, task)
      : await executeAccount(command, task)
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
      residualPossible: true
    }
  } finally {
    active.delete(command.taskId)
  }
}

export function startDirectDispatchBridge(): () => void {
  const bridge = getBridge()?.directDispatch
  if (!bridge) return () => undefined

  let timer: ReturnType<typeof setTimeout> | null = null
  const push = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      const { bots, accounts } = useBotStore.getState()
      bridge.pushInventory(buildDispatchInventory(bots, accounts, useRooms.getState().rooms))
    }, 400)
  }
  push()
  const liveness = setInterval(push, 30_000)
  const unsubBots = useBotStore.subscribe(push)
  const unsubRooms = useRooms.subscribe(push)
  const unsubExecute = bridge.onExecute(execute)
  const unsubCancel = bridge.onCancel((taskId) => {
    const task = active.get(taskId)
    if (!task) return
    task.cancelled = true
    if (task.botId) void useBotStore.getState().cancelGeneration(task.botId).catch(() => undefined)
    if (task.roomId) stopRoom(task.roomId)
  })
  return () => {
    clearInterval(liveness)
    if (timer) clearTimeout(timer)
    unsubBots()
    unsubRooms()
    unsubExecute()
    unsubCancel()
  }
}
