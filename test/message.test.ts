import { test } from 'node:test'
import assert from 'node:assert/strict'
import { h } from 'koishi'
import { adaptSession, decodeMessage, decodeMessageId, decodeSegments } from '../src/utils'
import { MilkyBot } from '../src/bot'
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

test('uses built-in QQNT face table for newer faces', async () => {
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

test('decodes forward segment with and without preview and survives toString/h.parse roundtrip', async () => {
  const { bot } = createBot()
  const previewLines = [
    '张三: 你好, 今天开黑吗?',
    '李四: "来!" <tag attr="1"/> &amp; &quot;',
    '王五: 第一行\n第二行',
  ]

  const elements = await decodeSegments(
    bot,
    { message_scene: 'group', peer_id: 123456 },
    [
      {
        type: 'forward',
        data: {
          forward_id: 'v1:2:u_group:100:100',
          title: '群聊的聊天记录',
          preview: previewLines,
          summary: '查看3条转发消息',
        },
      },
      {
        type: 'forward',
        data: {
          forward_id: 'fwd-empty',
          title: '空预览记录',
          preview: [],
          summary: '查看1条转发消息',
        },
      },
      {
        type: 'forward',
        data: {
          forward_id: 'fwd-omitted',
          title: '无预览字段',
          summary: '查看1条转发消息',
        } as any,
      },
    ]
  )

  assert.equal(elements.length, 3)

  const [withPreview, withEmptyPreview, withoutPreview] = elements
  assert.equal(withPreview.type, 'milky:forward')
  assert.equal(withPreview.children.length, 0)
  assert.equal(withPreview.attrs.forwardId, 'v1:2:u_group:100:100')
  assert.equal(withPreview.attrs.title, '群聊的聊天记录')
  assert.equal(withPreview.attrs.summary, '查看3条转发消息')
  assert.equal(typeof withPreview.attrs.preview, 'string')
  assert.deepEqual(JSON.parse(withPreview.attrs.preview), previewLines)

  assert.equal(withEmptyPreview.attrs.forwardId, 'fwd-empty')
  assert.equal(withEmptyPreview.attrs.preview, undefined)
  assert.equal('preview' in withEmptyPreview.attrs, false)

  assert.equal(withoutPreview.attrs.forwardId, 'fwd-omitted')
  assert.equal(withoutPreview.attrs.preview, undefined)
  assert.equal('preview' in withoutPreview.attrs, false)

  // Verify XML serialization (`elements.join('')`) and `h.parse` round-trip
  const serialized = elements.join('')
  assert.doesNotMatch(serialized, /\[object Object\]/)
  const reparsed = h.parse(serialized)
  assert.equal(reparsed.length, 3)

  assert.equal(reparsed[0].type, 'milky:forward')
  assert.equal(reparsed[0].children.length, 0)
  assert.equal(reparsed[0].attrs.forwardId, 'v1:2:u_group:100:100')
  assert.equal(reparsed[0].attrs.title, '群聊的聊天记录')
  assert.equal(reparsed[0].attrs.summary, '查看3条转发消息')
  assert.deepEqual(JSON.parse(reparsed[0].attrs.preview), previewLines)

  assert.equal(reparsed[1].attrs.forwardId, 'fwd-empty')
  assert.equal(reparsed[1].attrs.preview, undefined)

  assert.equal(reparsed[2].attrs.forwardId, 'fwd-omitted')
  assert.equal(reparsed[2].attrs.preview, undefined)

  // Visiting milky:forward in encoder must not leak preview text
  assert.deepEqual(await encode([withPreview]), [])
})

test('preserves forward preview identically across live events, getMessageList history, and decodeQuote paths', async () => {
  const previewLines = ['甲: 截图发群里了, 速看', '乙: [图片]']
  const forwardSegment: IncomingSegment = {
    type: 'forward',
    data: {
      forward_id: 'v1:2:123456:88:88',
      title: '群聊的聊天记录',
      preview: previewLines,
      summary: '查看2条转发消息',
    },
  }

  let failGetMessage = false
  const { bot } = createBot({
    getHistoryMessages: async () => ({
      messages: [groupMessage([forwardSegment], 88)],
      next_message_seq: undefined,
    }),
    getMessage: async (_scene: string, _peer: number, seq: number) => {
      if (failGetMessage) throw new Error('message too old')
      return { message: groupMessage([forwardSegment], seq) }
    },
  })
  bot.session = () => ({
    event: {},
    setInternal() {},
  })

  // 1. Live message_receive event path
  const liveSession = await adaptSession(bot, {
    event_type: 'message_receive',
    time: 1700000000,
    self_id: 10000,
    data: groupMessage([forwardSegment], 88),
  })
  assert.ok(liveSession)
  const liveMsg = liveSession.event.message!
  assert.equal(liveMsg.elements![0].type, 'milky:forward')
  assert.deepEqual(JSON.parse(liveMsg.elements![0].attrs.preview), previewLines)
  assert.deepEqual(JSON.parse(h.parse(liveMsg.content!)[0].attrs.preview), previewLines)

  // 2. getMessageList history pull path
  const historyList = await MilkyBot.prototype.getMessageList.call(bot, '123456')
  assert.equal(historyList.data.length, 1)
  const historyMsg = historyList.data[0]
  assert.deepEqual(historyMsg.elements![0].attrs, liveMsg.elements![0].attrs)
  assert.equal(historyMsg.content, liveMsg.content)
  assert.deepEqual(JSON.parse(h.parse(historyMsg.content!)[0].attrs.preview), previewLines)

  // 3a. decodeQuote via getMessage RPC lookup
  const quotedViaRpc = await decodeMessage(bot, groupMessage([
    { type: 'reply', data: { message_seq: 88, sender_id: 10001, time: 1700000000, segments: [] } },
    { type: 'text', data: { text: '看这条转发' } },
  ], 89))
  assert.ok(quotedViaRpc?.quote)
  assert.deepEqual(quotedViaRpc.quote.elements![0].attrs, liveMsg.elements![0].attrs)
  assert.equal(quotedViaRpc.quote.content, liveMsg.content)
  assert.deepEqual(JSON.parse(h.parse(quotedViaRpc.quote.content!)[0].attrs.preview), previewLines)

  // 3b. decodeQuote fallback via reply.segments when getMessage fails
  failGetMessage = true
  const quotedViaFallback = await decodeMessage(bot, groupMessage([
    {
      type: 'reply',
      data: {
        message_seq: 88,
        sender_id: 10001,
        sender_name: 'alice',
        time: 1700000000,
        segments: [forwardSegment],
      },
    },
    { type: 'text', data: { text: '引用回退' } },
  ], 90))
  assert.ok(quotedViaFallback?.quote)
  assert.deepEqual(quotedViaFallback.quote.elements![0].attrs, liveMsg.elements![0].attrs)
  assert.equal(quotedViaFallback.quote.content, liveMsg.content)
  assert.deepEqual(JSON.parse(h.parse(quotedViaFallback.quote.content!)[0].attrs.preview), previewLines)
})
