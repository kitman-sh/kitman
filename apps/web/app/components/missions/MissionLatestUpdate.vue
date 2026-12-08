<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { readView } from '~/utils/kitman-atoms'
import {
  draftCard,
  draftMissionUpdateAtom,
  latestUpdateCard,
  missionDraftsAtom,
  missionUpdatesAtom
} from '~/utils/missions'
import MissionUpdateModal from './MissionUpdateModal.vue'

const props = defineProps<{ workspaceId: string; projectId: string; projectName: string }>()

const updates = useAtomValue(() => missionUpdatesAtom(props.workspaceId)(props.projectId))

const view = computed(() => readView(updates.value))

const registry = injectRegistry()

const reload = () => registry.refresh(missionUpdatesAtom(props.workspaceId)(props.projectId))

const people = useWorkspacePeople(() => props.workspaceId)

const nameOf = (userId: string) => people.value.find(person => person.id === userId)?.name ?? 'Someone'

const card = computed(() =>
  view.value.state === 'loading' || view.value.state === 'failed'
    ? undefined
    : latestUpdateCard(view.value.value.items, nameOf)
)

const writing = ref(false)

const drafts = useAtomValue(() => missionDraftsAtom(props.workspaceId)(props.projectId))

const start = useAtomAction(draftMissionUpdateAtom)

const drafting = computed(() => {
  const read = readView(drafts.value)

  return draftCard(read.state === 'loading' || read.state === 'failed' ? [] : read.value.items, {
    projectName: props.projectName,
    starting: start.pending.value
  })
})

const writeVariant = useMainActionVariant(() => !('ready' in drafting.value))

const reviewVariant = useMainActionVariant(() => 'ready' in drafting.value)

const reviewing = ref(false)

const toast = useToast()

const draftWithAgent = () =>
  start.run({ workspaceId: props.workspaceId, projectId: props.projectId }).then(started => {
    if (started)
      toast.add({
        title: 'An agent is drafting the update',
        description: 'It waits in your Inbox and here for you to check and post.',
        icon: 'i-lucide-bot'
      })
  })
</script>

<template>
  <section class="kitman-plan-card" aria-labelledby="project-latest-update">
    <div class="kitman-plan-card-head">
      <h2 id="project-latest-update">Latest update</h2>
      <UButton
        size="sm"
        color="neutral"
        variant="outline"
        icon="i-lucide-bot"
        :label="drafting.button.label"
        :loading="drafting.button.disabled"
        :disabled="drafting.button.disabled"
        @click="draftWithAgent"
      />
      <UButton size="sm" label="Write update" :variant="writeVariant" @click="writing = true" />
    </div>
    <UAlert
      v-if="start.failure.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The agent could not start"
      :description="start.failure.value"
      role="alert"
    />
    <div v-if="drafting.ready" class="kitman-plan-draft" role="status">
      <UIcon name="i-lucide-sparkles" class="kitman-plan-draft-icon" aria-hidden="true" />
      <div class="kitman-plan-draft-copy">
        <strong>{{ drafting.ready.title }}</strong>
        <p>{{ drafting.ready.detail }}</p>
      </div>
      <UButton
        size="sm"
        :variant="reviewVariant"
        :label="drafting.ready.review.label"
        :aria-label="drafting.ready.review.ariaLabel"
        @click="reviewing = true"
      />
    </div>
    <USkeleton v-if="view.state === 'loading'" class="h-12" />
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Updates could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <template v-else-if="card?.latest">
      <p class="kitman-plan-update-by">
        <strong>{{ card.latest.author }}</strong>
        <UBadge :color="card.latest.health.color" variant="soft" :label="card.latest.health.label" />
        <CommonTimestamp :at="card.latest.postedAt" />
      </p>
      <p class="text-sm text-muted">{{ card.latest.byline }}</p>
      <p class="kitman-plan-update-note">{{ card.latest.note }}</p>
    </template>
    <p v-else-if="card?.empty" class="text-sm text-muted">{{ card.empty }}</p>
    <MissionUpdateModal v-model:open="writing" :workspace-id="workspaceId" :project-id="projectId" />
    <MissionUpdateModal
      v-if="drafting.ready"
      v-model:open="reviewing"
      :workspace-id="workspaceId"
      :project-id="projectId"
      :draft="drafting.ready.review.draft"
    />
  </section>
</template>
