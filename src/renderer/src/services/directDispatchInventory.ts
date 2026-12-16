/**
* Pure inventory/result shaping for direct dispatch (renderer side).
* Whitelist filtering happens here for the heartbeat and again in the
* executor against live state, so a stale inventory can never widen access.
*/
import {
dispatchProviderForPlatform,
type DispatchInventory,
type DispatchMediaEntry
} from '@shared/directDispatch'
import type { Bot, BotAccount, ChatMediaPart} from '@/types'
import type { CollabRoom, RoomMessage} from '@/rooms/model'

const LIVE_STATUSES = new Set(['online', 'busy', 'attention'])

export function buildDispatchInventory(
bots: Bot[],
accounts: Record<string, BotAccount>,
rooms: CollabRoom[]
): DispatchInventory {
const inventoryAccounts: DispatchInventory['accounts'] = []
for (const bot of bots) {
const provider = dispatchProviderForPlatform(bot.platformId)
if (!provider) continue
const account = accounts[bot.activeAccountId]
// Unlogged / offline accounts silently disappear from the inventory.
if (!account ||!LIVE_STATUSES.has(account.status)) continue
inventoryAccounts.push({
provider_id: provider,
uuid: bot.id,
alias: account.handle? `${bot.name} · ${account.handle}`: bot.name,
account_id: account.id,
platform_id: bot.platformId,
status: account.status
})
}
const groups: DispatchInventory['groups'] = []
for (const room of rooms) {
if (!room.members.length) continue
const members: DispatchInventory['groups'][number]['members'] = []
let whitelisted = true
for (const member of room.members) {
const provider = dispatchProviderForPlatform(member.platform)
if (!provider) {
// One non-whitelisted member refuses the whole group.
whitelisted = false
break
}
members.push({
provider_id: provider,
uuid: member.botId,
account_id: member.accountId,
name: member.name
})
}
if (!whitelisted) continue
groups.push({
id: room.id,
name: room.title,
mode: room.coordinatorId? 'commander': room.mode,
members
})
}
return { accounts: inventoryAccounts, groups}
}

function mediaKind(part: ChatMediaPart): DispatchMediaEntry['kind'] {
const mime = part.mimeType?? ''
if (mime.startsWith('video/')) return 'video'
if (mime.startsWith('audio/')) return 'audio'
if (mime.startsWith('image/') || part.kind === 'image') return 'image'
const ext = (part.name?? part.path).split('?')[0]?.split('.').pop()?.toLowerCase()?? ''
if (['mp4', 'mov', 'webm', 'mkv'].includes(ext)) return 'video'
if (['mp3', 'wav', 'm4a', 'ogg'].includes(ext)) return 'audio'
if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return 'image'
return 'file'
}

/**
* Chat media parts -> DISPATCH-MEDIA entries. Remote URLs pass through;
* local paths / data URLs are reported inline (no local path leaks, and the
* queue result cap cannot carry the bytes).
*/
export function mediaEntriesFromParts(parts: ChatMediaPart[] | undefined): DispatchMediaEntry[] {
if (!parts?.length) return []
return parts.map((part) => ({
kind: mediaKind(part),
...(/^https?:\/\//i.test(part.path)? { url: part.path}: { inline: true}),
...(part.mimeType? { mime: part.mimeType}: {}),
...(part.name? { name: part.name}: {})
}))
}

/** Group result: member posts first, coordinator/final text as Summary. */
export function formatGroupResult(room: CollabRoom, newMessages: RoomMessage[]): string {
const posts = newMessages.filter((m) => m.authorBotId && (m.text.trim() || m.media?.length))
const final = posts.find((m) => m.id === room.finalId)?? posts.find((m) => m.final)
const lines = [`${room.title}`]
for (const post of posts) {
if (final && post.id === final.id) continue
lines.push(`${post.author}：${post.text.trim() || '（媒体）'}`)
}
const summary = final?.text.trim() || posts[posts.length - 1]?.text.trim() || ''
if (summary) lines.push(`Summary：${summary}`)
return lines.join('\n\n')
}
