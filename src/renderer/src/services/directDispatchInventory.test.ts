import { describe, expect, it} from 'vitest'
import type { Bot, BotAccount} from '@/types'
import type { CollabRoom} from '@/rooms/model'
import {
buildDispatchInventory,
formatGroupResult,
mediaEntriesFromParts
} from './directDispatchInventory'

function bot(id: string, platformId: Bot['platformId'], accountId: string): Bot {
return {
id,
name: id,
emoji: '',
description: '',
platformId,
groupId: 'g1',
accountIds: [accountId],
activeAccountId: accountId,
memory: [],
notes: '',
createdAt: 0,
unread: 0
}
}

function account(id: string, platformId: BotAccount['platformId'], status: BotAccount['status']): BotAccount {
return { id, platformId, displayName: id, handle: `${id}@example.com`, status}
}

describe('buildDispatchInventory', () => {
it('keeps only whitelisted platforms with live accounts, mapping meta-muse to muse', () => {
const inventory = buildDispatchInventory(
[bot('b_muse', 'meta-muse', 'a1'), bot('b_hermes', 'hermes', 'a2'), bot('b_hark', 'hark', 'a3')],
{
a1: account('a1', 'meta-muse', 'online'),
a2: account('a2', 'hermes', 'online'),
a3: account('a3', 'hark', 'offline')
},
[]
)
expect(inventory.accounts).toEqual([
expect.objectContaining({ provider_id: 'muse', uuid: 'b_muse', account_id: 'a1'})
])
})

it('drops a whole group when any member is non-whitelisted', () => {
const room = (id: string, platforms: CollabRoom['members'][number]['platform'][]): CollabRoom => ({
id,
title: id,
members: platforms.map((platform, i) => ({
botId: `${id}_b${i}`,
accountId: `${id}_a${i}`,
platform,
name: `${id} member ${i}`,
cursor: 0
})),
messages: [],
mode: 'auto',
limit: 8,
brief: '',
coordinatorId: `${id}_b0`
})
const inventory = buildDispatchInventory([], {}, [
room('ok', ['meta-muse', 'hark', 'grok']),
room('bad', ['meta-muse', 'gemini'])
])
expect(inventory.groups.map((g) => g.id)).toEqual(['ok'])
expect(inventory.groups[0]!.mode).toBe('commander')
expect(inventory.groups[0]!.members.map((m) => m.provider_id)).toEqual(['muse', 'hark', 'grok'])
})
})

describe('mediaEntriesFromParts / formatGroupResult', () => {
it('passes remote urls through and marks local paths inline without leaking them', () => {
const entries = mediaEntriesFromParts([
{ kind: 'file', path: 'https://cdn.example.com/v.mp4', name: 'v.mp4', mimeType: 'video/mp4'},
{ kind: 'image', path: '/Users/someone/secret.png', name: 'secret.png', mimeType: 'image/png'}
])
expect(entries[0]).toMatchObject({ kind: 'video', url: 'https://cdn.example.com/v.mp4'})
expect(entries[1]).toMatchObject({ kind: 'image', inline: true})
expect(JSON.stringify(entries)).not.toContain('/Users/someone')
})

it('formats member posts with the final text as Summary', () => {
const room: CollabRoom = {
id: 'r1',
title: '试点群',
members: [],
messages: [],
mode: 'auto',
limit: 8,
brief: '',
finalId: 'm2'
}
const text = formatGroupResult(room, [
{ id: 'm1', author: 'Hark', authorBotId: 'b1', text: '查到了'},
{ id: 'm2', author: 'Muse小号', authorBotId: 'b2', text: '汇总结论', final: true}
])
expect(text).toContain('试点群')
expect(text).toContain('Hark：查到了')
expect(text).toContain('Summary：汇总结论')
})
})
