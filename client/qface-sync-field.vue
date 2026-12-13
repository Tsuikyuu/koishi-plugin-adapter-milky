<template>
  <div
    v-if="pluginName === 'koishi-plugin-adapter-milky'"
    class="k-schema-item milky-qface-sync-row"
  >
    <div class="actions"></div>
    <div class="k-schema-main">
      <div class="k-schema-left">
        <h3>手动获取表情词表</h3>
        <p v-if="statusText" class="milky-qface-status">{{ statusText }}</p>
      </div>
      <div class="k-schema-right">
        <el-button
          type="primary"
          :loading="syncing"
          @click="handleSync"
        >
          手动获取
        </el-button>
      </div>
      <div class="k-schema-menu"></div>
    </div>
  </div>
</template>

<script lang="ts" setup>
import { computed, inject, Ref, ref } from 'vue'
import { message, send, useRpc } from '@koishijs/client'
import type { QFaceStatus } from '../src/qface'
import type {} from '../src/console'

const pluginName = inject<Ref<string | undefined> | undefined>('plugin:name', undefined)
const pluginConfig = inject<Ref<Record<string, unknown>> | undefined>('manager.settings.config', undefined)
const remoteStatus = useRpc<QFaceStatus>()

const syncing = ref(false)
const localStatus = ref<QFaceStatus | null>(null)

const currentStatus = computed<QFaceStatus | undefined>(() => {
  return localStatus.value ?? remoteStatus?.value
})

function formatSyncTime(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString()
}

const statusText = computed(() => {
  const info = currentStatus.value
  if (!info || typeof info.total !== 'number') return ''
  if (info.syncedAt) {
    return `当前词表共 ${info.total} 个表情（上次获取：${formatSyncTime(info.syncedAt)}）`
  }
  return `当前词表共 ${info.total} 个内置表情`
})

async function handleSync() {
  if (syncing.value) return
  syncing.value = true
  try {
    const url = typeof pluginConfig?.value?.qfaceSyncUrl === 'string'
      ? pluginConfig.value.qfaceSyncUrl.trim()
      : ''
    const fallbackEndpoint = typeof pluginConfig?.value?.endpoint === 'string'
      ? pluginConfig.value.endpoint.trim()
      : ''
    const token = typeof pluginConfig?.value?.token === 'string'
      ? pluginConfig.value.token
      : ''

    const res = await send('milky/qface/sync', {
      url,
      fallbackEndpoint,
      token,
      refresh: true,
    })

    if (!res) {
      message.error('控制台连接未就绪，请稍后重试')
      return
    }

    if (res.ok) {
      localStatus.value = {
        total: res.total,
        syncedAt: res.syncedAt,
        resolvedSource: res.resolvedSource,
      }
      message.success(`系统表情获取成功：共 ${res.total} 个（新增 ${res.added}，更新 ${res.renamed}）`)
    } else {
      message.error(`获取系统表情失败：${res.message}`)
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    message.error(`获取系统表情失败：${detail}`)
  } finally {
    syncing.value = false
  }
}
</script>

<style lang="scss">
.milky-qface-sync-row {
  border-top: none !important;

  .milky-qface-status {
    margin: 0.25rem 0 0 !important;
    font-size: 0.78rem !important;
    color: var(--k-text-light);
  }
}
</style>
