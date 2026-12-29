<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import {
  isMissionReleaseRunChange,
  missionDeliveryGrantActPagesAtom,
  missionDeliveryGrantActsAtom
} from '~/utils/missions'
import MissionDeliveryGrantAct from './MissionDeliveryGrantAct.vue'

const props = defineProps<{ workspaceId: string; projectId: string; nameOf: (userId: string) => string }>()

const actsAtom = () => missionDeliveryGrantActsAtom(props.workspaceId)(props.projectId)

const read = useAtomValue(actsAtom)

const reload = useReadInTurn(actsAtom)

const view = computed(() => readView(read.value))

const acts = computed(() => readValue(view.value)?.items)

const pages = useLaterPages(
  () => missionDeliveryGrantActPagesAtom(props.workspaceId)(props.projectId),
  () => view.value
)

const runIds = computed(() => (acts.value ?? []).flatMap(({ runId }) => (runId === undefined ? [] : [runId])))

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: event => isMissionReleaseRunChange(event, runIds.value),
  refresh: reload
})
</script>

<template>
  <section class="space-y-2" aria-labelledby="mission-delivery-acts">
    <h3 id="mission-delivery-acts" class="kitman-section-title">Recorded acts</h3>
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading the recorded acts">
      <USkeleton v-for="index in 2" :key="index" class="h-9" />
    </div>
    <UAlert
      v-if="view.state === 'failed' || view.state === 'stale'"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="view.state === 'failed' ? 'The recorded acts could not be read' : 'Showing the acts as last read'"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <p v-if="acts?.length === 0" class="text-sm text-muted">Nothing merged, tagged, or deployed under a grant yet.</p>
    <ul v-else-if="acts" class="divide-y divide-default" aria-label="Recorded acts">
      <MissionDeliveryGrantAct v-for="act in acts" :key="act.id" :workspace-id="workspaceId" :act="act" :name-of="nameOf" />
    </ul>
    <UButton
      v-if="pages.nextCursor.value !== undefined"
      size="sm"
      color="neutral"
      variant="ghost"
      label="Load more"
      :loading="pages.loading.value"
      @click="pages.loadMore"
    />
  </section>
</template>
