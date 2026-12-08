<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readView } from '~/utils/kitman-atoms'
import { discardMissionDraftAtom, healthChip, missionDraftsAtom, postMissionDraftAtom } from '~/utils/missions'
import MissionUpdateModal from '~/components/missions/MissionUpdateModal.vue'

const props = defineProps<{ workspaceId: string; projectId: string; draftId: string }>()

const drafts = useAtomValue(() => missionDraftsAtom(props.workspaceId)(props.projectId))

const read = computed(() => readView(drafts.value))

const draft = computed(() =>
  read.value.state === 'loading' || read.value.state === 'failed'
    ? undefined
    : read.value.value.items.find(item => item.id === props.draftId)
)

const people = useWorkspacePeople(() => props.workspaceId)

const drafter = computed(() => {
  const by = draft.value?.draftedBy

  if (by === undefined) return undefined

  return by.kind === 'agent' ? by.agent : (people.value.find(person => person.id === by.userId)?.name ?? 'Someone')
})

const approve = useAtomAction(postMissionDraftAtom)

const discard = useAtomAction(discardMissionDraftAtom)

const pending = computed(() => approve.pending.value || discard.pending.value)

const waitTitle = computed(() =>
  discard.pending.value ? 'Wait until the draft is discarded' : pending.value ? 'Wait until the update is posted' : undefined
)

const failure = computed(() => approve.failure.value || discard.failure.value)

const editing = ref(false)

const target = () => ({ workspaceId: props.workspaceId, projectId: props.projectId, draftId: props.draftId })

const approveAsWritten = () => {
  const current = draft.value

  if (current === undefined) return

  return approve.run({ ...target(), update: { health: current.health, note: current.note } })
}

const discardDraft = () => discard.run(target())
</script>

<template>
  <section class="kitman-plan-card" aria-label="Draft update" data-mission-draft>
    <USkeleton v-if="read.state === 'loading'" class="h-12" />
    <p v-else-if="draft === undefined" class="text-sm text-muted">This draft was posted or discarded.</p>
    <template v-else>
      <UAlert
        v-if="failure"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        :title="discard.failure.value ? 'The draft was not discarded' : 'The update was not posted'"
        :description="failure"
        role="alert"
      />
      <p class="kitman-plan-update-by">
        <strong>Drafted by {{ drafter }}</strong>
        <UBadge :color="healthChip(draft.health).color" variant="soft" :label="healthChip(draft.health).label" />
      </p>
      <p class="kitman-plan-update-note" data-draft-note>{{ draft.note }}</p>
      <div class="flex gap-2">
        <UButton
          label="Approve"
          data-approve
          :loading="approve.pending.value"
          :disabled="pending"
          :title="approve.pending.value ? undefined : waitTitle"
          @click="approveAsWritten"
        />
        <UButton
          label="Edit"
          color="neutral"
          variant="outline"
          data-edit
          :disabled="pending"
          :title="waitTitle"
          @click="editing = true"
        />
        <UButton
          label="Discard"
          color="error"
          variant="ghost"
          data-discard
          :loading="discard.pending.value"
          :disabled="pending"
          :title="discard.pending.value ? undefined : waitTitle"
          @click="discardDraft"
        />
      </div>
      <MissionUpdateModal v-model:open="editing" :workspace-id="workspaceId" :project-id="projectId" :draft="draft" />
    </template>
  </section>
</template>
