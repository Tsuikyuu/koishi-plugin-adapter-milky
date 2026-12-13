import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { QFACE_ENTRIES, type QFaceAssetKind } from './generated/qface'

export type { QFaceAssetKind }

export interface QFaceEntry {
  readonly id: string
  readonly name: string
  readonly kind: QFaceAssetKind
}

export interface QFaceStatus {
  readonly total: number
  readonly syncedAt?: string
  readonly resolvedSource?: string
}

export interface QFaceSyncOptions {
  readonly url?: string
  readonly fallbackEndpoint?: string
  readonly token?: string
  readonly refresh?: boolean
  readonly probeCdn?: boolean
  readonly persistPath?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
}

export interface QFaceSyncResult {
  readonly resolvedSource: string
  readonly syncedAt: string
  readonly added: number
  readonly renamed: number
  readonly total: number
}

interface PersistedQFacePayload {
  version: 1
  syncedAt?: string
  resolvedSource?: string
  entries: Array<[id: string, name: string, kind: QFaceAssetKind]>
}

interface LegacyQFaceItem {
  QSid?: string | number
  QDes?: string
  assetPath?: string
  isStatic?: string | number
}

interface WaylayEmojiItem {
  emojiId?: string | number
  describe?: string
  assets?: Array<{ path?: string }>
}

interface WaylayEmojiIndex {
  syncedAt?: string
  emojis?: Record<string, WaylayEmojiItem>
}

const DEFAULT_QFACE_BASE = 'https://koishi.js.org/QFace'
const VALID_KINDS = new Set<QFaceAssetKind>(['gif', 'static', 'qqnt', 'none'])

const faceMap = new Map<string, QFaceEntry>()
let lastSyncedAt: string | undefined
let lastResolvedSource: string | undefined
let loadedPersistPath: string | undefined

function populateBaseline() {
  faceMap.clear()
  for (const [id, name, kind] of QFACE_ENTRIES) {
    faceMap.set(id, { id, name, kind })
  }
  lastSyncedAt = undefined
  lastResolvedSource = undefined
  loadedPersistPath = undefined
}

populateBaseline()

export function resetQFaceForTest(): void {
  populateBaseline()
}

export function getFace(id: string | number): QFaceEntry | undefined {
  return faceMap.get(String(id))
}

export function getFaceName(id: string | number): string | undefined {
  return faceMap.get(String(id))?.name
}

export function getFaceUrl(id: string | number, base = DEFAULT_QFACE_BASE): string {
  const entry = faceMap.get(String(id))
  if (!entry) return ''
  const root = base.replace(/\/+$/, '')
  if (entry.kind === 'qqnt') return `${root}/assets/qq_emoji/${entry.id}/png/${entry.id}.png`
  if (entry.kind === 'static') return `${root}/static/s${entry.id}.png`
  if (entry.kind === 'gif') return `${root}/gif/s${entry.id}.gif`
  return ''
}

export function getQFaceStatus(): QFaceStatus {
  return {
    total: faceMap.size,
    ...(lastSyncedAt ? { syncedAt: lastSyncedAt } : {}),
    ...(lastResolvedSource ? { resolvedSource: lastResolvedSource } : {}),
  }
}

export async function loadPersistedQFace(persistPath: string, force = false): Promise<QFaceStatus> {
  if (!force && loadedPersistPath === persistPath) {
    return getQFaceStatus()
  }
  try {
    const raw = await readFile(persistPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<PersistedQFacePayload>
    if (Array.isArray(parsed.entries)) {
      for (const tuple of parsed.entries) {
        if (!Array.isArray(tuple) || tuple.length < 3) continue
        const [rawId, rawName, rawKind] = tuple
        const id = String(rawId ?? '').trim()
        const name = stripSlash(String(rawName ?? ''))
        if (!id || !name || !VALID_KINDS.has(rawKind)) continue
        faceMap.set(id, { id, name, kind: rawKind })
      }
    }
    if (typeof parsed.syncedAt === 'string' && parsed.syncedAt) {
      lastSyncedAt = parsed.syncedAt
    }
    if (typeof parsed.resolvedSource === 'string' && parsed.resolvedSource) {
      lastResolvedSource = parsed.resolvedSource
    }
    loadedPersistPath = persistPath
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
    loadedPersistPath = persistPath
  }
  return getQFaceStatus()
}

function stripSlash(name: string): string {
  return name.replace(/^\//, '').trim()
}

function withRefreshParam(urlStr: string, refresh: boolean): string {
  if (!refresh) return urlStr
  const parsed = new URL(urlStr)
  if (!parsed.searchParams.has('refresh')) {
    parsed.searchParams.set('refresh', '1')
  }
  return parsed.toString()
}

class HttpStatusError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

async function fetchJson(
  fetchFn: typeof fetch,
  urlStr: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<unknown> {
  const response = await fetchFn(urlStr, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    let detail = ''
    try {
      const body = (await response.json()) as { message?: unknown }
      if (typeof body?.message === 'string' && body.message.trim()) {
        detail = `: ${body.message.trim()}`
      }
    } catch {
      // 忽略非 JSON 错误响应体
    }
    throw new HttpStatusError(`请求 ${urlStr} 失败 (HTTP ${response.status})${detail}`, response.status)
  }
  return response.json()
}

async function fetchEmojiIndex(
  inputUrl: string,
  options: {
    fetchFn: typeof fetch
    token?: string
    refresh: boolean
    timeoutMs: number
  },
): Promise<{ payload: unknown; resolvedSource: string }> {
  let parsed: URL
  try {
    parsed = new URL(inputUrl)
  } catch {
    throw new Error(`无效的表情同步 URL: ${inputUrl}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`表情同步 URL 仅支持 http/https 协议: ${inputUrl}`)
  }

  const headers: Record<string, string> = options.token
    ? { Authorization: `Bearer ${options.token}` }
    : {}

  // 若传入的是裸主机根路径（如 http://127.0.0.1:13000 或 :8082），自动探测 Bridge 与 Milky 导出路由
  if (parsed.pathname === '/' || parsed.pathname === '') {
    const bridgeEndpoint = withRefreshParam(new URL('/api/emojis/system', parsed).toString(), options.refresh)
    try {
      const payload = await fetchJson(options.fetchFn, bridgeEndpoint, headers, options.timeoutMs)
      return { payload, resolvedSource: bridgeEndpoint }
    } catch (err) {
      if (!(err instanceof HttpStatusError) || err.status !== 404) {
        throw err
      }
    }
    const milkyEndpoint = withRefreshParam(new URL('/emojis/system', parsed).toString(), options.refresh)
    const payload = await fetchJson(options.fetchFn, milkyEndpoint, headers, options.timeoutMs)
    return { payload, resolvedSource: milkyEndpoint }
  }

  const finalUrl = parsed.pathname.endsWith('/emojis/system')
    ? withRefreshParam(parsed.toString(), options.refresh)
    : parsed.toString()
  const payload = await fetchJson(options.fetchFn, finalUrl, headers, options.timeoutMs)
  return { payload, resolvedSource: finalUrl }
}

async function probeQFacePngExists(fetchFn: typeof fetch, id: string): Promise<boolean> {
  try {
    const response = await fetchFn(`${DEFAULT_QFACE_BASE}/assets/qq_emoji/${id}/png/${id}.png`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(3_000),
    })
    return response.ok
  } catch {
    return false
  }
}

async function probeIdsWithConcurrency(
  fetchFn: typeof fetch,
  ids: readonly string[],
  concurrency = 12,
): Promise<Set<string>> {
  const found = new Set<string>()
  let cursor = 0
  const workers = Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++]
      if (await probeQFacePngExists(fetchFn, id)) {
        found.add(id)
      }
    }
  })
  await Promise.all(workers)
  return found
}

export async function syncQFaceFromSource(options: QFaceSyncOptions): Promise<QFaceSyncResult> {
  const targetUrl = (options.url ?? '').trim() || (options.fallbackEndpoint ?? '').trim()
  if (!targetUrl) {
    throw new Error('未配置表情同步地址，请先填写表情同步 URL 或 Milky endpoint')
  }

  if (options.persistPath) {
    await loadPersistedQFace(options.persistPath).catch(() => undefined)
  }

  const fetchFn = options.fetchImpl ?? fetch
  const refresh = options.refresh ?? true
  const probeCdn = options.probeCdn ?? true
  const timeoutMs = options.timeoutMs ?? 45_000

  const { payload, resolvedSource } = await fetchEmojiIndex(targetUrl, {
    fetchFn,
    token: options.token?.trim() || undefined,
    refresh,
    timeoutMs,
  })

  const nextEntries = new Map<string, { id: string; name: string; kind: QFaceAssetKind }>()
  for (const [id, entry] of faceMap) {
    nextEntries.set(id, { id: entry.id, name: entry.name, kind: entry.kind })
  }

  let added = 0
  let renamed = 0
  let remoteSyncedAt: string | undefined
  const toProbeIds: string[] = []

  if (Array.isArray(payload)) {
    for (const rawItem of payload as LegacyQFaceItem[]) {
      const id = String(rawItem?.QSid ?? '').trim()
      const name = stripSlash(String(rawItem?.QDes ?? ''))
      if (!id || !name) continue
      const kind: QFaceAssetKind = rawItem.assetPath
        ? 'qqnt'
        : String(rawItem.isStatic ?? '') === '1'
          ? 'static'
          : 'gif'
      const existing = nextEntries.get(id)
      if (!existing) {
        added++
      } else if (existing.name !== name) {
        renamed++
      }
      nextEntries.set(id, { id, name, kind })
    }
  } else if (payload && typeof payload === 'object' && 'emojis' in payload && (payload as WaylayEmojiIndex).emojis) {
    const index = payload as WaylayEmojiIndex
    if (typeof index.syncedAt === 'string' && index.syncedAt) {
      remoteSyncedAt = index.syncedAt
    }
    const items = Object.values(index.emojis ?? {})
      .filter((emoji) => /^\d+$/.test(String(emoji?.emojiId ?? '')) && Boolean(emoji?.describe))
      .sort((a, b) => Number(a.emojiId) - Number(b.emojiId))

    for (const emoji of items) {
      const id = String(emoji.emojiId)
      const name = stripSlash(String(emoji.describe ?? ''))
      if (!name) continue

      const png = `assets/qq_emoji/${id}/png/${id}.png`
      const hasExplicitAssets = Array.isArray(emoji.assets)
      const explicitHasPng = Boolean(hasExplicitAssets && emoji.assets?.some((asset) => asset?.path === png))

      const existing = nextEntries.get(id)
      if (existing) {
        if (existing.name !== name) {
          existing.name = name
          renamed++
        }
        if (existing.kind === 'none') {
          if (explicitHasPng) {
            existing.kind = 'qqnt'
          } else if (!hasExplicitAssets && probeCdn) {
            toProbeIds.push(id)
          }
        }
        continue
      }

      const initialKind: QFaceAssetKind = hasExplicitAssets ? (explicitHasPng ? 'qqnt' : 'none') : 'none'
      nextEntries.set(id, { id, name, kind: initialKind })
      if (!hasExplicitAssets && probeCdn) {
        toProbeIds.push(id)
      }
      added++
    }
  } else {
    throw new Error('返回的数据不是有效的系统表情定义格式')
  }

  if (toProbeIds.length > 0) {
    const availablePngIds = await probeIdsWithConcurrency(fetchFn, toProbeIds)
    for (const id of availablePngIds) {
      const item = nextEntries.get(id)
      if (item && item.kind === 'none') {
        item.kind = 'qqnt'
      }
    }
  }

  const sorted = [...nextEntries.values()].sort((a, b) => Number(a.id) - Number(b.id))
  const syncedAt = remoteSyncedAt ?? new Date().toISOString()

  if (options.persistPath) {
    const persisted: PersistedQFacePayload = {
      version: 1,
      syncedAt,
      resolvedSource,
      entries: sorted.map((item) => [item.id, item.name, item.kind]),
    }
    await mkdir(dirname(options.persistPath), { recursive: true })
    await writeFile(options.persistPath, JSON.stringify(persisted, null, 2) + '\n', 'utf8')
    loadedPersistPath = options.persistPath
  }

  faceMap.clear()
  for (const item of sorted) {
    faceMap.set(item.id, { id: item.id, name: item.name, kind: item.kind })
  }
  lastSyncedAt = syncedAt
  lastResolvedSource = resolvedSource

  return {
    resolvedSource,
    syncedAt,
    added,
    renamed,
    total: faceMap.size,
  }
}
