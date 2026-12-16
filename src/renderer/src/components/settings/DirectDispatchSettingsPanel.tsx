import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, ScrollText, Trash2 } from 'lucide-react'
import type {
  DirectDispatchRequest,
  DirectDispatchRuntimeState,
  DirectDispatchStateView
} from '@shared/directDispatch'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Field, TextInput } from '@/components/ui/Field'
import { StatusBadge } from '@/components/ui/Status'
import { getBridge } from '@/lib/bridge'
import { desktopNotice } from '@/lib/desktopCopy'

const STATE_LABEL: Record<DirectDispatchRuntimeState, string> = {
  disabled: '已关闭',
  unconfigured: '未配置完整',
  'waiting-renderer': '等待窗口就绪',
  connected: '已连接，等待派活',
  'auth-error': '口令被拒绝',
  'offline-backoff': '连接失败，退避重试中'
}

function timeText(ms?: number): string {
  return ms ? new Date(ms).toLocaleTimeString([], { hour12: false }) : '—'
}

export function DirectDispatchSettingsPanel() {
  const [state, setState] = useState<DirectDispatchStateView | null>(null)
  const [serverUrl, setServerUrl] = useState('')
  const [token, setToken] = useState('')
  const [enabled, setEnabled] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [hint, setHint] = useState<string>()

  const apply = useCallback((next: DirectDispatchStateView, syncForm = false) => {
    setState(next)
    if (syncForm) {
      setServerUrl(next.config.serverUrl)
      setEnabled(next.config.enabled)
      setToken('')
    }
  }, [])

  const load = useCallback(
    async (syncForm = false) => {
      const bridge = getBridge()?.directDispatch
      if (!bridge) return
      try {
        apply(await bridge.request({ op: 'getState' }), syncForm)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [apply]
  )

  useEffect(() => {
    void load(true)
    const timer = setInterval(() => void load(), 5_000)
    return () => clearInterval(timer)
  }, [load])

  const runOp = async (request: DirectDispatchRequest, successHint?: string) => {
    const bridge = getBridge()?.directDispatch
    if (!bridge) {
      setError('直调派活需要桌面客户端')
      return
    }
    setBusy(true)
    setError(undefined)
    setHint(undefined)
    try {
      apply(await bridge.request(request), request.op !== 'clearErrors')
      if (successHint) setHint(successHint)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const runtime = state?.runtime
  const connected = runtime?.state === 'connected'

  return (
    <div className="flex flex-col gap-5 animate-veil-in">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2.5">
            <h2 className="text-[18px] font-semibold tracking-tight text-ink">三天直调派活</h2>
            <StatusBadge
              status={connected ? 'online' : runtime?.state === 'auth-error' ? 'error' : 'offline'}
              label={runtime ? STATE_LABEL[runtime.state] : '读取中'}
            />
          </div>
          <p className="mt-1 max-w-[620px] text-[13px] text-ink-secondary">
            BotArk 每 5 秒出站轮询你的派活队列领任务（不开入站端口），派给白名单平台
            Muse / Hark / Cue / Dot / 豆包 / Grok 的已登录账号与群，结果自动回传。
            桌面口令与助手口令是两串不同的口令，保存在本机系统钥匙串里。
          </p>
        </div>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void load(true)}>
          <RefreshCw className={busy ? 'animate-spin' : undefined} /> 刷新状态
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-status-error/30 bg-status-error/8 px-3.5 py-2.5 text-[12.5px] text-status-error">
          {desktopNotice(error)}
        </div>
      )}
      {hint && (
        <div className="rounded-xl border border-accent-600/20 bg-accent-50 px-3.5 py-2.5 text-[12.5px] text-ink">
          {hint}
        </div>
      )}

      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <div className="flex flex-col gap-4">
          <Field
            label="派活服务器地址"
            htmlFor="direct-dispatch-server"
            hint="整串粘贴队列地址（https），不要填同步服务器地址。"
          >
            <TextInput
              id="direct-dispatch-server"
              value={serverUrl}
              disabled={busy}
              placeholder="https://diehao-dispatch.…workers.dev"
              onChange={(e) => setServerUrl(e.target.value)}
            />
          </Field>
          <Field
            label="桌面派活口令"
            htmlFor="direct-dispatch-token"
            hint={
              state?.config.hasToken
                ? '已保存（打码显示）。留空保存不覆盖；填新口令则轮换。'
                : '填桌面口令（与助手口令不同串，24–512 字符）。'
            }
          >
            <TextInput
              id="direct-dispatch-token"
              type="password"
              autoComplete="off"
              value={token}
              disabled={busy}
              placeholder={state?.config.hasToken ? '••••••••（已保存）' : '桌面口令'}
              onChange={(e) => setToken(e.target.value)}
            />
          </Field>
          <div className="flex items-center justify-between gap-3">
            <div>
              <div className="text-[13px] font-medium text-ink">启用直调派活</div>
              <div className="mt-0.5 text-[12px] text-ink-secondary">
                保存后开始轮询；状态变「已连接，等待派活」才算连通（已保存 ≠ 已连接）。
              </div>
            </div>
            <SwitchPill checked={enabled} disabled={busy} aria-label="启用直调派活" onCheckedChange={setEnabled} />
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-line/60 pt-4">
            <Button
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() =>
                void runOp(
                  { op: 'save', serverUrl, enabled, ...(token.trim() ? { token } : {}) },
                  '直调派活设置已保存'
                )
              }
            >
              保存直调派活
            </Button>
            {state?.config.hasToken && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => void runOp({ op: 'clearToken' }, '桌面口令已清除，直调已关闭')}>
                <Trash2 /> 清除口令
              </Button>
            )}
          </div>
        </div>
      </section>

      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <h3 className="text-[14px] font-semibold text-ink">运行状态</h3>
        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-[12.5px] sm:grid-cols-3">
          <div>
            <dt className="text-ink-muted">状态</dt>
            <dd className="mt-0.5 font-medium text-ink">{runtime ? STATE_LABEL[runtime.state] : '—'}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">清单账号 / 群</dt>
            <dd className="mt-0.5 font-medium text-ink">
              {runtime ? `${runtime.inventoryAccounts} / ${runtime.inventoryGroups}` : '—'}
            </dd>
          </div>
          <div>
            <dt className="text-ink-muted">执行中任务</dt>
            <dd className="mt-0.5 font-medium text-ink">{runtime?.runningTaskIds.length ?? 0}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">最近轮询</dt>
            <dd className="mt-0.5 font-medium text-ink">{timeText(runtime?.lastPollAtMs)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">最近心跳</dt>
            <dd className="mt-0.5 font-medium text-ink">{timeText(runtime?.lastHeartbeatAtMs)}</dd>
          </div>
          <div>
            <dt className="text-ink-muted">最近错误</dt>
            <dd className="mt-0.5 break-words font-medium text-ink">{runtime?.lastError ?? '无'}</dd>
          </div>
        </dl>
        <p className="mt-3 text-[12px] text-ink-secondary">
          清单里少号/少群先查：账号是否已登录在线、群里是否混了白名单外平台成员（整群会被过滤）、平台是否在白名单内。
        </p>
      </section>

      <section className="rounded-2xl border border-line/70 bg-surface p-5 shadow-soft">
        <div className="flex items-center justify-between gap-3">
          <h3 className="flex items-center gap-2 text-[14px] font-semibold text-ink">
            <ScrollText className="size-4" aria-hidden /> 报错记录
          </h3>
          <Button
            size="sm"
            variant="ghost"
            disabled={busy || !state?.errors.length}
            onClick={() => void runOp({ op: 'clearErrors' })}
          >
            清空
          </Button>
        </div>
        {!state?.errors.length ? (
          <p className="mt-3 rounded-xl bg-main px-3.5 py-3 text-[12.5px] text-ink-muted ring-1 ring-line/60">
            暂无报错记录。
          </p>
        ) : (
          <ul className="mt-3 flex max-h-[320px] flex-col divide-y divide-line/60 overflow-y-auto rounded-xl bg-main ring-1 ring-line/60">
            {state.errors.map((record, index) => (
              <li key={`${record.atMs}-${index}`} className="px-3.5 py-2.5 text-[12.5px]">
                <span className="text-ink-muted">
                  {new Date(record.atMs).toLocaleString([], { hour12: false })} · {record.scope}
                  {record.taskId ? ` · 任务 ${record.taskId.slice(0, 8)}` : ''}
                </span>
                <span className="mt-0.5 block break-words text-ink">{record.message}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
