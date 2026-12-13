import { test } from 'node:test'
import assert from 'node:assert/strict'
import { h } from 'koishi'
import * as qface from 'qface'
import { decodeMessage, decodeMessageId } from '../src/utils'
import { MilkyMessageEncoder } from '../src/message'
import type { IncomingMessage, IncomingSegment, OutgoingSegment } from '../src/generated/schema'

const groupMessage = (segments: IncomingSegment[], seq = 100): IncomingMessage => ({
  message_scene: 'group',
  peer_id: 123456,
  message_seq: seq,
  sender_id: 10001,
  time: 1700000000,
  segments,
  group: { group_id: 123456, group_name: 'test', member_count: 1, max_member_count: 200 } as any,
  group_member: { user_id: 10001, nickname: 'alice', card: '', role: 'member', join_time: 0 } as any,
})

const createBot = (internal: Record<string, (...args: any[]) => any> = {}) => {
  const warnings: unknown[] = []
  const bot = {
    platform: 'milky',
    selfId: '10000',
    user: { name: 'bot' },
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    internal,
  }
  return { bot: bot as any, warnings }
}

test('decodes face segment into <face> with qface name and fallback image', async () => {
  const { bot } = createBot()
  const message = await decodeMessage(bot, groupMessage([
    { type: 'text', data: { text: 'hi' } },
    { type: 'face', data: { face_id: '179', is_large: false } },
  ]))
  assert.ok(message)
  const face = message.elements![1]
  assert.equal(face.type, 'face')
  assert.equal(face.attrs.id, '179')
  assert.equal(face.attrs.name, 'doge')
  assert.equal(face.attrs.platform, 'milky')
  assert.equal(face.attrs.large, undefined)
  assert.equal(face.children[0].type, 'img')
  assert.match(face.children[0].attrs.src, /s179\.gif$/)
  assert.match(message.content!, /<face id="179" name="doge" platform="milky">/)
})

test('uses qface QQNT supplement for newer faces when available', { skip: !qface.get('514') && 'qface without QQNT supplement' }, async () => {
  const { bot } = createBot()
  const message = await decodeMessage(bot, groupMessage([
    { type: 'face', data: { face_id: '514', is_large: false } },
  ]))
  const face = message!.elements![0]
  assert.equal(face.attrs.name, '王者连招')
  assert.equal(face.children[0].attrs.src, 'https://koishi.js.org/QFace/assets/qq_emoji/514/png/514.png')
})

test('dispatches face-only message and keeps unknown face id without name', async () => {
  const { bot } = createBot()
  const message = await decodeMessage(bot, groupMessage([
    { type: 'face', data: { face_id: '999999', is_large: true } },
  ]))
  assert.ok(message, 'face-only message should not be dropped')
  const face = message.elements![0]
  assert.equal(face.attrs.id, '999999')
  assert.equal(face.attrs.name, undefined)
  assert.equal(face.attrs.large, true)
  assert.equal(face.children.length, 0)
})

test('decodes market_face into sticker image and passes through image sub_type/summary', async () => {
  const { bot } = createBot()
  const message = await decodeMessage(bot, groupMessage([
    {
      type: 'market_face',
      data: { emoji_package_id: 1, emoji_id: 'abc', key: 'k', summary: '[开心]', url: 'https://example.com/m.gif' },
    },
    {
      type: 'image',
      data: { resource_id: 'r', temp_url: 'https://example.com/i.png', width: 10, height: 20, summary: '[动画表情]', sub_type: 'sticker' },
    },
  ]))
  assert.ok(message)
  const [market, image] = message.elements!
  assert.equal(market.type, 'img')
  assert.equal(market.attrs.src, 'https://example.com/m.gif')
  assert.equal(market.attrs.subType, 'sticker')
  assert.equal(market.attrs.summary, '[开心]')
  assert.equal(market.attrs.emojiId, 'abc')
  assert.equal(image.attrs.subType, 'sticker')
  assert.equal(image.attrs.summary, '[动画表情]')
  assert.equal(image.attrs.width, 10)
})

test('awaits quoted message decoding and does not recurse into nested quotes', async () => {
  const calls: number[] = []
  const { bot } = createBot({
    getMessage: async (_scene: string, _peer: number, seq: number) => {
      calls.push(seq)
      return {
        message: groupMessage([
          { type: 'reply', data: { message_seq: 1, sender_id: 1, time: 0, segments: [] } },
          { type: 'face', data: { face_id: '179', is_large: false } },
        ], seq),
      }
    },
  })
  const message = await decodeMessage(bot, groupMessage([
    { type: 'reply', data: { message_seq: 50, sender_id: 10002, time: 1699999999, segments: [] } },
    { type: 'text', data: { text: 'reply' } },
  ]))
  assert.ok(message)
  assert.ok(message.quote, 'quote should be resolved')
  assert.equal(typeof (message.quote as any).then, 'undefined', 'quote must not be a Promise')
  assert.equal(message.quote!.elements![0].type, 'face')
  assert.equal(message.quote!.user!.id, '10001')
  assert.equal(message.quote!.quote, undefined)
  assert.deepEqual(calls, [50])
})

test('falls back to reply segment content when quoted message cannot be fetched', async () => {
  const { bot, warnings } = createBot({
    getMessage: async () => { throw new Error('not found') },
  })
  const message = await decodeMessage(bot, groupMessage([
    {
      type: 'reply',
      data: {
        message_seq: 50,
        sender_id: 10002,
        sender_name: 'bob',
        time: 1699999999,
        segments: [{ type: 'face', data: { face_id: '179', is_large: false } }],
      },
    },
    { type: 'text', data: { text: 'reply' } },
  ]))
  assert.ok(message?.quote)
  assert.equal(warnings.length, 1)
  assert.deepEqual(decodeMessageId(message.quote.id!), { isGroup: true, peerId: 123456, messageSeq: 50 })
  assert.equal(message.quote.user!.id, '10002')
  assert.equal(message.quote.user!.name, 'bob')
  assert.equal(message.quote.timestamp, 1699999999000)
  assert.equal(message.quote.elements![0].attrs.name, 'doge')
})

test('does not fabricate undefined user or seq=0 quote when partial reply lookup fails', async () => {
  let getMessageCalls = 0
  const { bot } = createBot({
    getMessage: async () => {
      getMessageCalls++
      throw new Error('cache miss')
    },
  })

  // Partial reply with valid message_seq only (e.g. waylay): keeps quote.id, leaves user/timestamp undefined
  const withSeq = await decodeMessage(bot, groupMessage([
    { type: 'reply', data: { message_seq: 88 } as any },
    { type: 'text', data: { text: 'hello' } },
  ]))
  assert.equal(getMessageCalls, 1)
  assert.ok(withSeq?.quote)
  assert.deepEqual(decodeMessageId(withSeq.quote.id!), { isGroup: true, peerId: 123456, messageSeq: 88 })
  assert.equal(withSeq.quote.user, undefined)
  assert.equal(withSeq.quote.timestamp, undefined)

  // Unresolved reply with message_seq=0 and no segments: skips RPC and drops empty quote
  const unresolved = await decodeMessage(bot, groupMessage([
    { type: 'reply', data: { message_seq: 0 } as any },
    { type: 'text', data: { text: 'hello' } },
  ]))
  assert.equal(getMessageCalls, 1)
  assert.equal(unresolved?.quote, undefined)
})

test('file download url failure does not break message decoding', async () => {
  const { bot, warnings } = createBot({
    getGroupFileDownloadUrl: async () => { throw new Error('expired') },
  })
  const message = await decodeMessage(bot, groupMessage([
    { type: 'file', data: { file_id: 'f', file_name: 'a.txt', file_size: 3 } },
  ]))
  assert.ok(message)
  assert.equal(message.elements![0].type, 'file')
  assert.equal(message.elements![0].attrs.title, 'a.txt')
  assert.equal(warnings.length, 1)
})

const encode = async (content: h.Fragment) => {
  const encoder = Object.create(MilkyMessageEncoder.prototype) as MilkyMessageEncoder & { segments: OutgoingSegment[] }
  Object.assign(encoder, { bot: { platform: 'milky' }, segments: [], stack: [] })
  await encoder.render(h.normalize(content))
  return encoder.segments
}

test('encodes <face> into face segment and falls back for foreign platforms', async () => {
  assert.deepEqual(await encode([h('face', { id: '179', name: 'doge', platform: 'milky' }, [h.image('https://x/s179.gif')])]), [
    { type: 'face', data: { face_id: '179', is_large: false } },
  ])
  assert.deepEqual(await encode([h('face', { id: 66, large: true })]), [
    { type: 'face', data: { face_id: '66', is_large: true } },
  ])
  assert.deepEqual(await encode('<face id="66" large/>'), [
    { type: 'face', data: { face_id: '66', is_large: true } },
  ])
  assert.deepEqual(await encode([h('face', { id: '1', platform: 'discord' }, [h.text(':smile:')])]), [
    { type: 'text', data: { text: ':smile:' } },
  ])
})

test('encodes image sub_type and summary', async () => {
  assert.deepEqual(await encode([h.image('https://x/a.png', { subType: 'sticker', summary: '[动画表情]' })]), [
    { type: 'image', data: { uri: 'https://x/a.png', sub_type: 'sticker', summary: '[动画表情]' } },
  ])
  assert.deepEqual(await encode([h.image('https://x/a.png')]), [
    { type: 'image', data: { uri: 'https://x/a.png', sub_type: 'normal' } },
  ])
})
