<script setup lang="ts">
import type { ModelPriceHistory } from '@kitman/core'
import { kitmanRequest } from '~/utils/browser-request'
import {
  formatUsdPerMillion,
  modelPriceTokenClasses,
  modelPriceTokenClassLabel,
  overrideHarnessLabel,
  overrideScopeLabel,
  sortPriceRevisionsNewestFirst,
  type ModelPriceHistoryTarget
} from '~/utils/model-prices'

const props = defineProps<{
  workspaceId: string
  target?: ModelPriceHistoryTarget | undefined
}>()

const open = defineModel<boolean>('open', { default: false })

const emit = defineEmits<{
  afterLeave: []
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const modelName = computed(() => props.target?.model ?? '')

const ownerTeamId = computed(() => props.target?.ownerTeamId ?? '')

const ownerLabel = computed(() => props.target?.ownerLabel ?? 'the Workspace')

const harness = computed(() => props.target?.harness)

const profile = computed(() => props.target?.profile)

const historyQuery = useQuery<ModelPriceHistory>({
  queryKey: computed(() => [
    'kitman',
    'model-prices',
    'history',
    props.workspaceId,
    ownerTeamId.value,
    modelName.value,
    harness.value ?? '',
    profile.value ?? ''
  ]),
  enabled: useHydratedQueryEnabled(() => open.value && Boolean(props.workspaceId) && Boolean(modelName.value)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'modelPriceHistory',
      createKitmanClient(apiBaseUrl).modelPriceHistory(props.workspaceId, modelName.value, {
        ...(ownerTeamId.value ? { teamId: ownerTeamId.value } : undefined),
        ...(harness.value ? { harness: harness.value } : undefined),
        ...(profile.value ? { profile: profile.value } : undefined)
      }),
      signal
    )
})

const revisions = computed(() => sortPriceRevisionsNewestFirst(historyQuery.data.value?.items ?? []))

const dialogTitle = computed(() => {
  const subject = profile.value ? `Profile ${profile.value}` : modelName.value || 'Price'

  return `${subject} price history`
})
</script>

<template>
  <UModal
    v-model:open="open"
    :title="dialogTitle"
    :description="`Immutable override revisions for ${ownerLabel}.`"
    :ui="{ content: 'w-full sm:max-w-2xl', footer: 'justify-end' }"
    @after:leave="emit('afterLeave')"
  >
    <template #body>
      <div class="space-y-4">
        <UAlert
          v-if="historyQuery.isError.value"
          color="error"
          variant="soft"
          icon="i-lucide-shield-alert"
          title="Price history failed to load"
          :description="historyQuery.error.value?.message"
          role="alert"
          :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => historyQuery.refetch() }]"
        />

        <div v-else-if="historyQuery.isPending.value" class="space-y-2" aria-label="Loading price history" aria-busy="true">
          <USkeleton v-for="index in 3" :key="index" class="h-16" />
        </div>

        <div v-else-if="revisions.length === 0" class="text-sm text-muted" role="status">
          No override revisions recorded yet for this Owner.
        </div>

        <ol v-else class="divide-y divide-default border-y border-default" aria-label="Price override revisions">
          <li
            v-for="item in revisions"
            :key="item.id"
            class="space-y-1.5 py-3"
            :data-price-revision="item.revision"
          >
            <div class="flex flex-wrap items-center gap-2">
              <strong class="text-sm font-semibold">r{{ item.revision }}</strong>
              <UBadge :color="item.owner.teamId ? 'primary' : 'neutral'" variant="subtle" size="xs">
                {{ overrideScopeLabel(item) }}
              </UBadge>
              <span v-if="item.profileName" class="text-xs text-muted">Profile {{ item.profileName }}</span>
              <span class="text-xs text-muted">{{ overrideHarnessLabel(item.harness) }}</span>
              <span class="text-xs text-muted">
                <CommonTimestamp :at="item.createdAt" />
              </span>
            </div>
            <div class="kitman-resource-facts">
              <span
                v-for="tokenClass in modelPriceTokenClasses"
                :key="tokenClass"
                class="kitman-resource-fact"
              >
                {{ modelPriceTokenClassLabel(tokenClass) }}
                <strong>{{ item.prices[tokenClass] !== undefined ? `${formatUsdPerMillion(item.prices[tokenClass])} / 1M` : 'Inherits' }}</strong>
              </span>
            </div>
          </li>
        </ol>
      </div>
    </template>

    <template #footer="{ close }">
      <UButton label="Close" color="neutral" variant="outline" @click="close" />
    </template>
  </UModal>
</template>
