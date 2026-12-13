import { MilkyBot } from './bot'
import { Internal } from './internal'
import { Event } from './generated/schema'
import { Context } from 'koishi'

export { MilkyBot }
export {
  getFace,
  getFaceName,
  getFaceUrl,
  getQFaceStatus,
  loadPersistedQFace,
  syncQFaceFromSource,
  type QFaceAssetKind,
  type QFaceEntry,
  type QFaceStatus,
  type QFaceSyncOptions,
  type QFaceSyncResult,
} from './qface'
export type { MilkyQFaceSyncInput, MilkyQFaceSyncResponse } from './console'
export default MilkyBot

type ParamCase<S extends string> = S extends `${infer L}${infer R}` ? `${L extends '_' ? '-' : Lowercase<L>}${ParamCase<R>}` : S

type MilkyEvents<C extends Context = Context> = {
  [T in Event as `milky/${ParamCase<T['event_type']>}`]: (input: T['data'], bot: MilkyBot<C>) => void
}

declare module 'koishi' {
  interface Session {
    milky?: Event & Internal
  }
  interface Events<C> extends MilkyEvents<C> { }
}
