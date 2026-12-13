import { Context, defineExtension } from '@koishijs/client'
import QFaceSyncField from './qface-sync-field.vue'

export default defineExtension((ctx: Context) => {
  ctx.slot({
    type: 'plugin-details',
    order: -1100,
    component: QFaceSyncField,
  })
})
