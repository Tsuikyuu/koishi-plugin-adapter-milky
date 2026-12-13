import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from 'koishi'
import type {} from '@koishijs/console'
import type {} from '@koishijs/plugin-console'
import {
  getQFaceStatus,
  loadPersistedQFace,
  syncQFaceFromSource,
  type QFaceStatus,
  type QFaceSyncResult,
} from './qface'

export const QFACE_PERSIST_REL_PATH = 'data/adapter-milky/qface.json'

export interface MilkyQFaceSyncInput {
  url?: string
  fallbackEndpoint?: string
  token?: string
  refresh?: boolean
}

export type MilkyQFaceSyncResponse =
  | ({ ok: true } & QFaceSyncResult)
  | { ok: false; message: string }

declare module '@koishijs/console' {
  interface Events {
    'milky/qface/sync'(input?: MilkyQFaceSyncInput): Promise<MilkyQFaceSyncResponse>
  }
}

export function resolveQFacePersistPath(baseDir: string): string {
  return resolve(baseDir, QFACE_PERSIST_REL_PATH)
}

function resolveProdDistDir(baseDir: string): string {
  // @koishijs/plugin-console 在非 devMode 下要求静态产物路径位于 console root 或包含 node_modules；
  // 工作区模式下优先走 node_modules 软链路径以避免 403。
  const nodeModulesDist = resolve(baseDir, 'node_modules/koishi-plugin-adapter-milky/dist')
  if (existsSync(nodeModulesDist)) {
    return nodeModulesDist
  }
  return resolve(__dirname, '../dist')
}

export namespace MilkyQFaceConsole {
  export const name = 'milky-qface-console'
  export const inject = ['console']

  export function apply(ctx: Context) {
    const logger = ctx.logger('milky')
    const persistPath = resolveQFacePersistPath(ctx.baseDir)

    const entry = ctx.console.addEntry<QFaceStatus>(
      process.env.KOISHI_BASE
        ? [process.env.KOISHI_BASE + '/dist/index.js', process.env.KOISHI_BASE + '/dist/style.css']
        : {
            dev: resolve(__dirname, '../client/index.ts'),
            prod: resolveProdDistDir(ctx.baseDir),
          },
      () => getQFaceStatus(),
    )

    loadPersistedQFace(persistPath)
      .then(() => entry.refresh())
      .catch((err) => logger.warn('加载本地缓存表情词表失败: %s', err instanceof Error ? err.message : String(err)))

    ctx.console.addListener(
      'milky/qface/sync',
      async (input: MilkyQFaceSyncInput = {}): Promise<MilkyQFaceSyncResponse> => {
        let url = input.url?.trim() || ''
        let fallbackEndpoint = input.fallbackEndpoint?.trim() || ''
        let token = input.token ?? ''

        if (!url && !fallbackEndpoint) {
          const milkyBot = ctx.bots.find((bot) => bot.platform === 'milky') as
            | { config?: { qfaceSyncUrl?: string; endpoint?: string; token?: string } }
            | undefined
          url = milkyBot?.config?.qfaceSyncUrl?.trim() || ''
          fallbackEndpoint = milkyBot?.config?.endpoint?.trim() || ''
          if (!token && milkyBot?.config?.token) {
            token = milkyBot.config.token
          }
        }

        try {
          const result = await syncQFaceFromSource({
            url,
            fallbackEndpoint,
            token,
            refresh: input.refresh ?? true,
            persistPath,
          })
          entry.refresh()
          logger.info(
            '系统表情词表已从 %s 同步：共 %d 个（新增 %d，更新 %d）',
            result.resolvedSource,
            result.total,
            result.added,
            result.renamed,
          )
          return { ok: true, ...result }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          logger.warn('同步系统表情词表失败: %s', message)
          return { ok: false, message }
        }
      },
      { authority: 4 },
    )

    ctx.on('dispose', () => {
      delete ctx.console.listeners['milky/qface/sync']
    })
  }
}
