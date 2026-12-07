<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import type { ProjectUpdate, ProjectUpdateDraftList } from '@kitman-sh/sdk/effect'
import {
  discardMissionDraftAtom,
  postMissionDraftAtom,
  postMissionUpdateAtom,
  missionHealths
} from '~/utils/missions'

const props = defineProps<{
  workspaceId: string
  projectId: string
  /** The agent's draft to check, edit and post, or discard. */
  draft?: ProjectUpdateDraftList['items'][number]
}>()

const open = defineModel<boolean>('open', { required: true })

const post = useAtomAction(postMissionUpdateAtom)

const postDraft = useAtomAction(postMissionDraftAtom)

const discard = useAtomAction(discardMissionDraftAtom)

const pending = computed(() => post.pending.value || postDraft.pending.value || discard.pending.value)

const waitTitle = computed(() =>
  discard.pending.value ? 'Wait until the draft is discarded' : pending.value ? 'Wait until the update is posted' : undefined
)

const failure = computed(() => post.failure.value || postDraft.failure.value || discard.failure.value)

const health = ref<ProjectUpdate['health']>('on_track')

const note = ref('')

watch(
  open,
  opened => {
    if (!opened || props.draft === undefined) return

    health.value = props.draft.health
    note.value = props.draft.note
  },
  { immediate: true }
)

const healthItems = missionHealths.toReversed().map(item => ({ label: item.label, value: item.health }))

const canPost = computed(() => note.value.trim().length > 0)

const closeWhen = (finished: boolean) => {
  if (!finished) return

  note.value = ''
  health.value = 'on_track'
  open.value = false
}

const target = () => ({ workspaceId: props.workspaceId, projectId: props.projectId })

const submit = () => {
  if (!canPost.value) return
  const update = { health: health.value, note: note.value.trim() }

  return (
    props.draft === undefined
      ? post.run({ ...target(), update })
      : postDraft.run({ ...target(), draftId: props.draft.id, update })
  ).then(closeWhen)
}

const discardDraft = () => {
  if (props.draft === undefined) return

  return discard.run({ ...target(), draftId: props.draft.id }).then(closeWhen)
}
</script>

<template>
  <UModal v-model:open="open" :title="draft ? 'Review draft' : 'Write update'" :dismissible="!pending">
    <template #body>
      <form id="project-update-form" class="space-y-5" @submit.prevent="submit">
        <UAlert
          v-if="failure"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          :title="discard.failure.value ? 'The draft was not discarded' : 'The update was not posted'"
          :description="failure"
          role="alert"
        />
        <p v-if="draft" class="text-sm text-muted">An agent wrote this from the {{ missionCopy.noun }}'s Runs and Task changes. Check it before you post.</p>
        <URadioGroup v-model="health" legend="Health" aria-label="Health" :items="healthItems" orientation="horizontal" />
        <UFormField label="Note" name="project-update-note" required>
          <UTextarea
            v-model="note"
            :rows="5"
            autoresize
            maxlength="10000"
            class="w-full"
            placeholder="What moved this week, and what is in the way"
          />
        </UFormField>
        <p class="text-sm text-muted">Its health becomes the {{ missionCopy.noun }}'s. Nobody is notified.</p>
      </form>
    </template>
    <template #footer>
      <UButton
        v-if="draft"
        label="Discard draft"
        color="error"
        variant="ghost"
        class="me-auto"
        :loading="discard.pending.value"
        :disabled="pending"
        :title="discard.pending.value ? undefined : waitTitle"
        @click="discardDraft"
      />
      <UButton label="Cancel" color="neutral" variant="ghost" :disabled="pending" :title="waitTitle" @click="open = false" />
      <UButton
        type="submit"
        form="project-update-form"
        label="Post update"
        :loading="post.pending.value || postDraft.pending.value"
        :disabled="!canPost || pending"
        :title="!canPost ? 'Write the update first' : discard.pending.value ? waitTitle : undefined"
      />
    </template>
  </UModal>
</template>
