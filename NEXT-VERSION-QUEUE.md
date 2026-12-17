# 下一版攒批清单（已修好，待发版）

> 状态：代码已改好并通过本地验证，**未发版、未升版本号（仍为 0.21.7）、未推送 GitHub**。
> 按用户要求更新攒一起、不频繁发版；攒够或用户说发版时再一起发。
> 记录日期：2026-12-17。

## 本批条目：群聊里 Hark 回复慢被 90 秒超时整轮判失败

### 1. Hark 等待放宽且分场景（群聊 10 分钟，单聊保持 90 秒）

- `src/adapters/types.ts`：`OutgoingMessage` 新增可选字段 `replyTimeoutMs`，不传时用适配器自身默认值。
- `src/renderer/src/rooms/roomStore.ts`：新增 `ROOM_REPLY_TIMEOUT_MS = 600_000`，群编排调用成员适配器时传 `replyTimeoutMs: 600_000`。群轮硬上限仍是 12 分钟（`ROOM_TURN_TIMEOUT_MS`），10 分钟在上限之内。
- `src/adapters/hark/HarkAdapter.ts`：`pollReply` 的 `timeoutMs` 改为优先用 `message.replyTimeoutMs`（须为有限正数，否则回退 90_000），不再写死 90_000。
- 单聊路径（`botStore.ts`）不传 `replyTimeoutMs`，Hark 单聊仍是原 90 秒，行为不变。
- 超时传递链已逐段核实无钳制：`src/shared/ipc.ts` 的 `pollReply.timeoutMs` 为可选透传 → `src/main/hark/harkIpc.ts` 用 `req.timeoutMs ?? 90_000` 原样传给 `watchHarkConversationSync` → `src/main/hark/harkClient.ts` 用该值设定时器，无上限钳制。600 秒能真传到底。
- 附带说明：Hark SSE 流有 15 秒空闲断开（`HARK_STREAM_IDLE_MS`），断开后自动转轮询继续等到总超时，不是失败，所以长等待不会被空闲断开截断。

### 2. 群编排流式部分回复兜底

- 改前现状：群编排只收集最终消息，流式增量只有 Grok 被收集；Hark 超时返回无回复时，已流式输出的部分文本被丢弃，整轮判失败。
- `src/renderer/src/rooms/roomStore.ts`：成员回合内订阅适配器 `message_delta` 事件（按本回合 `conversationId` + 账号过滤），按消息 id 保存累积快照；重连重放的更短快照不会覆盖已保存的更长文本（与单聊 `mergeReplyDelta` 同规则）。流式文本同时显示在群聊实时回复气泡里（此前只有 Grok 有）。
- 兜底规则：成员超时、无最终消息（回执 `noReply`）、或已派发后抛错（超时/no-reply/传输失败）时，只要已有流式部分文本（或媒体），就用部分文本作该成员回复，不再整轮失败；有最终消息时仍优先用最终消息。用户手动停止（abort）不走兜底，照常取消；派发前的准备失败（连接/建会话超时）没有部分文本，照常报错。

### 3. 群成员失败跳过继续

- 改前现状：普通成员失败已跳过并继续队列（已有测试覆盖），但协调者失败会 `break` 整轮，且失败的协调者可能被后续失败/工具失败重新排队。
- `src/renderer/src/rooms/roomStore.ts`：协调者失败也不再卡死已排队成员，跳过失败者继续；失败成员记入本轮失败集合，后续成员失败、工具失败、@ 提及都不会把已失败成员重新排队，本轮内不重试失败者。

## 改动文件

- `src/adapters/types.ts`（`OutgoingMessage.replyTimeoutMs`）
- `src/adapters/hark/HarkAdapter.ts`（pollReply 超时取 `replyTimeoutMs`）
- `src/renderer/src/rooms/roomStore.ts`（群聊传 600_000、流式部分回复收集与兜底、失败跳过继续）
- `src/adapters/hark/HarkAdapter.test.ts`（新增超时传递测试）
- `src/renderer/src/rooms/rooms.test.ts`（新增群聊 600_000、部分回复兜底测试）
- `src/renderer/src/rooms/roomStall.test.ts`（新增失败跳过继续测试）
- `NEXT-VERSION-QUEUE.md`（本文件）

未改动：版本号、`src/shared/ipc.ts`、`src/main/hark/harkIpc.ts`、`src/main/hark/harkClient.ts`（核实后确认无需改，超时本就透传）；工作区原有未提交的 fork 改动一律未还原、未覆盖。

## 验证结果（本地，2026-12-17）

- `npm run typecheck`（node + web）：通过。
- 相关测试：`npx vitest run src/renderer/src/rooms/ src/adapters/hark/` 共 9 个文件 128 个测试全部通过；另跑 `src/main/hark/harkIpc.test.ts`、`src/main/hark/harkStream.test.ts` 通过。
- 新增测试覆盖：群聊传 `replyTimeoutMs = 600_000`；Hark 单聊不传时 pollReply 为 90_000，传 600_000 时原样传递，传 0/NaN 时回退 90_000；成员超时无最终消息时用流式部分文本作回复（且更短重放快照不缩水）；成员流式输出后抛错时保留部分文本且队列中下一位继续；成员失败跳过、其余成员继续、失败者本轮不重试。
- 未跑全量 `npm test`（按攒批要求只跑改动涉及的测试）。

## 真机未验证项（发版前/发版后需在用户电脑验证）

- 群聊里 Hark 真实长回复（超过 90 秒、10 分钟内）能完整回完、不再整轮失败。
- Hark 群聊流式文本在实时气泡里的显示效果，以及超时后部分文本落成正式消息的显示。
- Hark 单聊短问题仍正常（90 秒默认未受影响）。
- 便携版更新后登录态不掉、数据目录不变（沿用既有发版自查项，本批未验证）。

## 追加（2026-12-17 12:21 后，未发版，攒下一批）

- 更新横幅误导修复：便携版横幅原写「请手动下载安装」，实际点「下载」是软件内自动下载新版到同文件夹并重启（保留 BotArkData/登录）。现改为「点下载自动更新，账号数据保留」+按钮「下载更新」；下载中/已下载文案改中文（用户 2026-12-17 要求报错全中文，此为其中一部分，全部报错中文化仍待攒批完成）。
- 便携更新可靠性：下载改 `.part` 临时文件+字节数核对+改名落位，残缺文件不再被当完整包启动；重启改为旧版退出后延迟 2 秒再拉起新版，避开单实例锁竞态导致新版静默退出。
- 改动文件：`src/shared/ipc.ts`（available 事件加 portableInstall）、`src/main/updater.ts`、`src/renderer/src/components/update/UpdateBanner.tsx`。`npm run typecheck` 通过。真机验证待下一版发版后：横幅点下载更新全程自动完成、登录不掉。
- 现状核实：2026-12-17 12:21 直调清单显示用户电脑已在线 v0.21.9，5 账号（Hark/Cue/豆包/豆包2/Muse）全在线。豆包直连、视频预览、Hark 群聊等待三项真机验证待用户确认后派测（豆包限流冷却，别频繁重试）。
