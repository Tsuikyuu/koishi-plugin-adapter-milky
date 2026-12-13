import { afterEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getFace,
  getFaceName,
  getFaceUrl,
  getQFaceStatus,
  loadPersistedQFace,
  resetQFaceForTest,
  syncQFaceFromSource,
} from '../src/qface'
import { MilkyBot } from '../src/bot'

afterEach(() => {
  resetQFaceForTest()
})

test('MilkyBot.Config exposes qfaceSyncUrl field under emoji settings', () => {
  const branches = (MilkyBot.Config as any).list as Array<{ dict?: Record<string, any> }>
  const emojiSection = branches.find((item) => item.dict && 'qfaceSyncUrl' in item.dict)
  assert.ok(emojiSection)
  assert.equal(emojiSection.dict!.qfaceSyncUrl.type, 'string')
  assert.equal(emojiSection.dict!.qfaceSyncUrl.meta.role, 'link')
})

test('syncQFaceFromSource probes Bridge /api/emojis/system then falls back to Milky /emojis/system with token and persists entries', async () => {
  const tempDir = await mkdtemp(join(tmpdir(), 'milky-qface-'))
  const persistPath = join(tempDir, 'data', 'adapter-milky', 'qface.json')
  const requested: Array<{ url: string; method: string; auth?: string }> = []

  const mockFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = (init?.headers ?? {}) as Record<string, string>
    requested.push({ url, method, auth: headers.Authorization })

    if (url === 'http://192.168.5.203:8082/api/emojis/system?refresh=1') {
      return new Response(JSON.stringify({ status: 'failed', retcode: 1404 }), { status: 404 })
    }
    if (url === 'http://192.168.5.203:8082/emojis/system?refresh=1') {
      return new Response(
        JSON.stringify({
          syncedAt: '2026-12-13T15:30:00.000Z',
          source: 'waylay',
          emojis: {
            '888': { emojiId: '888', describe: '/新测试表情' },
            '179': { emojiId: '179', describe: '/旺柴' },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    if (url === 'https://koishi.js.org/QFace/assets/qq_emoji/888/png/888.png' && method === 'HEAD') {
      return new Response(null, { status: 200 })
    }
    return new Response(null, { status: 404 })
  }) as typeof fetch

  try {
    const result = await syncQFaceFromSource({
      url: '',
      fallbackEndpoint: 'http://192.168.5.203:8082',
      token: 'secret-token',
      refresh: true,
      persistPath,
      fetchImpl: mockFetch,
    })

    assert.equal(result.resolvedSource, 'http://192.168.5.203:8082/emojis/system?refresh=1')
    assert.equal(result.syncedAt, '2026-12-13T15:30:00.000Z')
    assert.equal(result.added, 1)
    assert.equal(result.renamed, 1)

    assert.equal(requested[0].url, 'http://192.168.5.203:8082/api/emojis/system?refresh=1')
    assert.equal(requested[0].auth, 'Bearer secret-token')
    assert.equal(requested[1].url, 'http://192.168.5.203:8082/emojis/system?refresh=1')
    assert.equal(requested[1].auth, 'Bearer secret-token')

    assert.deepEqual(getFace('888'), { id: '888', name: '新测试表情', kind: 'qqnt' })
    assert.equal(getFaceName('179'), '旺柴')
    assert.equal(getFaceUrl('888'), 'https://koishi.js.org/QFace/assets/qq_emoji/888/png/888.png')

    // 重置内存词表后验证从持久化文件恢复
    resetQFaceForTest()
    assert.equal(getFace('888'), undefined)
    assert.equal(getFaceName('179'), 'doge')

    const loaded = await loadPersistedQFace(persistPath)
    assert.equal(loaded.syncedAt, '2026-12-13T15:30:00.000Z')
    assert.equal(getFaceName('888'), '新测试表情')
    assert.equal(getFaceName('179'), '旺柴')
    assert.equal(getQFaceStatus().resolvedSource, 'http://192.168.5.203:8082/emojis/system?refresh=1')
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test('syncQFaceFromSource surfaces backend JSON error message on HTTP 503', async () => {
  const mockFetch: typeof fetch = (async () => {
    return new Response(
      JSON.stringify({ ok: false, message: 'NTQQ 登录会话或 BaseEmojiService 尚未就绪' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch

  await assert.rejects(
    () =>
      syncQFaceFromSource({
        url: 'http://192.168.5.203:13000',
        fetchImpl: mockFetch,
      }),
    /HTTP 503.*NTQQ 登录会话或 BaseEmojiService 尚未就绪/,
  )
})

test('syncQFaceFromSource rejects when neither url nor fallbackEndpoint is provided', async () => {
  await assert.rejects(
    () => syncQFaceFromSource({ url: '  ', fallbackEndpoint: '' }),
    /未配置表情同步地址/,
  )
})
