<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { Memory } from '@kitman/core'
import {
  addSubjectMemoryAtom,
  deprecateMemoryAtom,
  editMemoryAtom,
  olderSubjectMemoryAtom,
  reviewMemoryAtom,
  subjectMemoryAtom,
  type MemoryPage,
  type MemorySubject
} from '~/utils/knowledge'
import { readValue } from '~/utils/kitman-atoms'

const props = defineProps<{ workspaceId: string; subject: MemorySubject; subjectId: string }>()

const key = computed(() => `${props.subject}:${props.subjectId}` as const)

const memory = useAtomValue(() => subjectMemoryAtom(props.workspaceId)(key.value))

const view = useReadViewForgettingRefused(() => memory.value)

const newest = computed(() => readValue(view.value))

type Status = 'accepted' | 'proposed'

/** Pages past the newest, read on request; a fresh read of the newest starts over. */
const older = ref<Record<Status, MemoryPage | undefined>>({ accepted: undefined, proposed: undefined })

watch(newest, () => {
  older.value = { accepted: undefined, proposed: undefined }
})

const listed = (status: Status) => {
  const first = newest.value?.[status]
  const more = older.value[status]

  return {
    items: [...(first?.items ?? []), ...(more?.items ?? [])],
    nextCursor: more === undefined ? first?.nextCursor : more.nextCursor
  }
}

const shown = computed(() =>
  newest.value === undefined
    ? undefined
    : { accepted: listed('accepted'), proposed: listed('proposed'), review: newest.value.review }
)

const reviewer = computed(() => shown.value?.review.reviewer === true)

const loadOlder = useAtomAction(olderSubjectMemoryAtom)

async function showOlder(status: Status) {
  const cursor = shown.value?.[status].nextCursor

  if (cursor === undefined) return

  if (!(await loadOlder.run({ workspaceId: props.workspaceId, subject: key.value, status, cursor }))) return

  const page = loadOlder.value.value

  if (page === undefined) return

  const before = older.value[status]

  older.value = {
    ...older.value,
    [status]: {
      items: [...(before?.items ?? []), ...page.items],
      ...(page.nextCursor === undefined ? undefined : { nextCursor: page.nextCursor })
    }
  }
}

const noun = computed(() => (props.subject === 'vision' ? 'Vision' : 'Mission'))

const people = useWorkspacePeople(() => props.workspaceId)

const byline = (item: Memory) => {
  const verb = item.status === 'proposed' ? 'Proposed by' : 'Added by'

  if (item.createdByActorType !== 'human') return `${verb} an agent`

  return `${verb} ${people.value.find(person => person.id === item.createdByActorId)?.name ?? 'someone'}`
}

const add = useAtomAction(addSubjectMemoryAtom)

const review = useAtomAction(reviewMemoryAtom)

const edit = useAtomAction(editMemoryAtom)

const deprecate = useAtomAction(deprecateMemoryAtom)

const failure = computed(
  () => add.failure.value || review.failure.value || edit.failure.value || deprecate.failure.value
)

const busy = computed(
  () => add.pending.value || review.pending.value || edit.pending.value || deprecate.pending.value
)

const waitTitle = computed(() => (busy.value ? 'Wait for the last Memory change to be recorded' : undefined))

const draft = ref('')

const editing = ref<string>()

const editDraft = ref('')

const announcement = ref('')

const of = (memoryId: string) => ({ workspaceId: props.workspaceId, memoryId })

async function addMemory() {
  const content = draft.value.trim()

  if (content === '') return

  const added = await add.run({ workspaceId: props.workspaceId, subject: props.subject, subjectId: props.subjectId, content })

  if (!added) return
  draft.value = ''
  announcement.value =
    add.value.value?.status === 'already_proposed'
      ? 'Already proposed. A reviewer accepts or rejects it.'
      : reviewer.value
        ? 'Memory added.'
        : 'Memory proposed. A reviewer accepts or rejects it.'
}

async function decide(memoryId: string, accept: boolean) {
  if (await review.run({ ...of(memoryId), accept })) announcement.value = accept ? 'Memory accepted.' : 'Memory rejected.'
}

async function save(memoryId: string) {
  const content = editDraft.value.trim()

  if (content === '') return

  if (await edit.run({ ...of(memoryId), content })) {
    editing.value = undefined
    announcement.value = 'Memory saved.'
  }
}

async function retire(memoryId: string) {
  if (await deprecate.run(of(memoryId))) announcement.value = 'Memory deprecated.'
}

const startEditing = (item: Memory) => {
  editing.value = item.id
  editDraft.value = item.content
}
</script>

<template>
  <section class="space-y-3" :aria-labelledby="`${subject}-memory`">
    <h2 :id="`${subject}-memory`" class="kitman-section-title">Memory</h2>
    <p class="sr-only" role="status">{{ announcement }}</p>
    <UAlert
      v-if="failure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Memory was not changed"
      :description="failure"
      role="alert"
    />
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Memory">
      <USkeleton v-for="index in 2" :key="index" class="h-10" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Memory could not be read"
      :description="view.message"
      role="alert"
    />
    <template v-else-if="shown">
      <UAlert
        v-if="!shown.review.hasReviewer"
        color="warning"
        variant="soft"
        icon="i-lucide-user-x"
        title="No reviewer: set a lead"
        :description="`Nobody who can see this ${noun} may accept its Memory, so proposals stay proposed.`"
      />
      <form class="space-y-2" @submit.prevent="addMemory">
        <label :for="`${subject}-memory-new`" class="sr-only">Memory about this {{ noun }}</label>
        <UTextarea
          :id="`${subject}-memory-new`"
          v-model="draft"
          autoresize
          :rows="2"
          maxlength="10000"
          :placeholder="`What agents working for this ${noun} should know`"
          class="w-full"
        />
        <UButton
          type="submit"
          size="sm"
          :label="reviewer ? 'Add Memory' : 'Propose Memory'"
          :loading="add.pending.value"
          :disabled="!draft.trim() || busy"
          :title="!draft.trim() ? 'Write the Memory first' : waitTitle"
        />
      </form>
      <UAlert
        v-if="loadOlder.failure.value"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="Older Memory could not be read"
        :description="loadOlder.failure.value"
        role="alert"
      />
      <ul v-if="shown.proposed.items.length > 0" class="space-y-2" aria-label="Proposed Memory">
        <li v-for="item in shown.proposed.items" :key="item.id" class="rounded-md border border-default p-2">
          <p class="text-sm">{{ item.content }}</p>
          <p class="text-xs text-muted">{{ byline(item) }} · <UBadge color="warning" variant="soft" label="Proposed" /></p>
          <div class="mt-1 flex gap-2">
            <UButton
              size="sm"
              icon="i-lucide-check"
              label="Accept"
              variant="soft"
              :aria-label="`Accept Memory: ${item.content.slice(0, 60)}`"
              :disabled="busy"
              :title="waitTitle"
              @click="decide(item.id, true)"
            />
            <UButton
              size="sm"
              color="neutral"
              variant="ghost"
              icon="i-lucide-x"
              label="Reject"
              :aria-label="`Reject Memory: ${item.content.slice(0, 60)}`"
              :disabled="busy"
              :title="waitTitle"
              @click="decide(item.id, false)"
            />
          </div>
        </li>
      </ul>
      <UButton
        v-if="shown.proposed.nextCursor"
        size="sm"
        color="neutral"
        variant="ghost"
        label="Show older proposals"
        :loading="loadOlder.pending.value"
        @click="showOlder('proposed')"
      />
      <p v-if="shown.accepted.items.length === 0 && shown.proposed.items.length === 0" class="text-sm text-muted">
        No Memory about this {{ noun }} yet.
      </p>
      <ul v-if="shown.accepted.items.length > 0" class="space-y-2" aria-label="Memory">
        <li v-for="item in shown.accepted.items" :key="item.id" class="rounded-md border border-default p-2">
          <form v-if="editing === item.id" class="space-y-2" @submit.prevent="save(item.id)">
            <label :for="`memory-edit-${item.id}`" class="sr-only">Memory</label>
            <UTextarea :id="`memory-edit-${item.id}`" v-model="editDraft" autoresize :rows="2" maxlength="10000" class="w-full" />
            <div class="flex gap-2">
              <UButton
                type="submit"
                size="sm"
                label="Save"
                :disabled="!editDraft.trim() || busy"
                :title="!editDraft.trim() ? 'Write the Memory first' : waitTitle"
              />
              <UButton size="sm" color="neutral" variant="ghost" label="Cancel" @click="editing = undefined" />
            </div>
          </form>
          <p v-else class="text-sm">{{ item.content }}</p>
          <p class="text-xs text-muted">{{ byline(item) }}</p>
          <div v-if="reviewer && editing !== item.id" class="mt-1 flex gap-2">
            <UButton
              size="sm"
              color="neutral"
              variant="outline"
              icon="i-lucide-pencil"
              label="Edit"
              :aria-label="`Edit Memory: ${item.content.slice(0, 60)}`"
              :disabled="busy"
              :title="waitTitle"
              @click="startEditing(item)"
            />
            <UButton
              size="sm"
              color="neutral"
              variant="ghost"
              icon="i-lucide-archive"
              label="Deprecate"
              :aria-label="`Deprecate Memory: ${item.content.slice(0, 60)}`"
              :disabled="busy"
              :title="waitTitle"
              @click="retire(item.id)"
            />
          </div>
        </li>
      </ul>
      <UButton
        v-if="shown.accepted.nextCursor"
        size="sm"
        color="neutral"
        variant="ghost"
        label="Show older Memory"
        :loading="loadOlder.pending.value"
        @click="showOlder('accepted')"
      />
    </template>
  </section>
</template>
