<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { Memory } from '@kitman/core'
import {
  acceptedMemoryAtom,
  editMemoryAtom,
  memoryRows,
  memoryScopeFilters,
  proposedMemoryAtom,
  reviewMemoryAtom
} from '~/utils/knowledge'
import { readValue, readView } from '~/utils/kitman-atoms'
import { ownerMoveAtom } from '~/utils/owner-atoms'
import { repositoriesAtom } from '~/utils/task-atoms'
import { teamsAtom } from '~/utils/team-atoms'
import RelatedWork from '~/components/RelatedWork.vue'

const props = defineProps<{ workspaceId: string }>()

const route = useRoute()

const openRelated = ref<ReadonlySet<string>>(new Set())

const hashMemoryId = (hash: string) => (hash.startsWith('#memory-') ? decodeURIComponent(hash.slice('#memory-'.length)) : undefined)

watch(
  () => route.hash,
  hash => {
    const id = hashMemoryId(hash)

    if (id && !openRelated.value.has(id)) openRelated.value = new Set([...openRelated.value, id])
  },
  { immediate: true }
)

const onRelatedToggle = (memoryId: string, event: Event) => {
  const details = event.currentTarget

  if (!(details instanceof HTMLDetailsElement)) return

  const next = new Set(openRelated.value)

  if (details.open) next.add(memoryId)
  else next.delete(memoryId)

  openRelated.value = next
}

const proposed = useAtomValue(() => proposedMemoryAtom(props.workspaceId))

const accepted = useAtomValue(() => acceptedMemoryAtom(props.workspaceId))

const acceptedView = computed(() => readView(accepted.value))

/** Reviewers see proposals; for anyone else that read is refused, and they see accepted Memory only. */
const proposals = computed(() => readValue(readView(proposed.value))?.items ?? [])

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const teamItems = computed(() => readValue(readView(teams.value))?.items ?? [])

const repositories = useAtomValue(() => repositoriesAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

const scopeFilter = ref<(typeof memoryScopeFilters)[number]['value']>('all')

const scope = (memory: Pick<Memory, 'scopeType' | 'scopeId'>) => {
  if (memory.scopeType === 'workspace') return 'The Workspace'

  if (memory.scopeType === 'team')
    return readValue(readView(teams.value))?.items.find(team => team.id === memory.scopeId)?.name ?? 'A Team'

  if (memory.scopeType === 'repository') {
    const repository = readValue(readView(repositories.value))?.items.find(item => item.id === memory.scopeId)

    return repository === undefined ? 'A repository' : `Repository ${repository.name}`
  }

  if (memory.scopeType === 'loop') return `Loop ${memory.scopeId}`

  if (memory.scopeType === 'kit') return `Kit ${memory.scopeId}`

  if (memory.scopeType === 'vision') return 'A Vision'

  if (memory.scopeType === 'mission') return 'A Mission'

  return 'One Task'
}

const rows = computed(() =>
  memoryRows([...proposals.value, ...(readValue(acceptedView.value)?.items ?? [])], {
    person: userId => people.value.find(person => person.id === userId)?.name,
    scope
  }, scopeFilter.value === 'all' ? undefined : scopeFilter.value)
)

const review = useAtomAction(reviewMemoryAtom)

const edit = useAtomAction(editMemoryAtom)

const move = useAtomAction(ownerMoveAtom)

const editing = ref<string>()

const draft = ref('')

const announcement = ref('')

/** The proposal being saved or reviewed, and whether it is being accepted. */
const acting = ref<{ readonly id: string; readonly accept: boolean }>()

const spinsFor = (memoryId: string, accept: boolean) => acting.value?.id === memoryId && acting.value.accept === accept

/** Why a review action waits; a button that spins for the request needs none. */
const actingTitle = (memoryId: string, spinning?: boolean) => {
  if (acting.value === undefined || (spinning !== undefined && spinsFor(memoryId, spinning))) return undefined

  if (acting.value.id !== memoryId) return 'Wait for the other review to be recorded'

  return acting.value.accept ? 'Wait for the acceptance to be recorded' : 'Wait for the rejection to be recorded'
}

const registry = injectRegistry()

const reload = () => {
  registry.refresh(proposedMemoryAtom(props.workspaceId))
  registry.refresh(acceptedMemoryAtom(props.workspaceId))
}

const startEditing = (row: { readonly id: string; readonly content: string }) => {
  editing.value = row.id
  draft.value = row.content
  nextTick(() => document.getElementById(`memory-edit-${row.id}`)?.focus())
}

async function decide(memoryId: string, accept: boolean) {
  acting.value = { id: memoryId, accept }

  if (await review.run({ workspaceId: props.workspaceId, memoryId, accept }))
    announcement.value = accept ? 'Memory accepted. Agents it applies to will know it.' : 'Memory rejected.'

  acting.value = undefined
}

async function saveAndAccept(memoryId: string) {
  const content = draft.value.trim()

  if (content === '' || acting.value !== undefined) return
  acting.value = { id: memoryId, accept: true }

  if (await edit.run({ workspaceId: props.workspaceId, memoryId, content })) {
    editing.value = undefined
    acting.value = undefined
    await decide(memoryId, true)
  }

  acting.value = undefined
}

async function moveTo(memoryId: string, team: string | null) {
  if (await move.run({ kind: 'memory', workspaceId: props.workspaceId, id: memoryId, team }))
    announcement.value = team === null ? 'Memory moved to the Workspace.' : 'Memory moved to the Team.'
}

const failure = computed(() => review.failure.value || edit.failure.value || move.failure.value)
</script>

<template>
  <section class="kitman-knowledge-panel" aria-labelledby="knowledge-memory-heading">
    <h2 id="knowledge-memory-heading" class="sr-only">Memory</h2>
    <p class="sr-only" role="status">{{ announcement }}</p>
    <USelect
      v-model="scopeFilter"
      :items="[...memoryScopeFilters]"
      icon="i-lucide-list-filter"
      aria-label="Show Memory about"
      class="w-48"
    />
    <UAlert
      v-if="failure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Memory was not changed"
      :description="failure"
      role="alert"
    />
    <div v-if="acceptedView.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Memory">
      <USkeleton v-for="index in 3" :key="index" class="h-14" />
    </div>
    <UAlert
      v-else-if="acceptedView.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Memory could not be read"
      :description="acceptedView.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <UEmpty
      v-else-if="rows.length === 0"
      icon="i-lucide-brain"
      :title="scopeFilter === 'all' ? 'Nothing your agents know yet' : 'No Memory of this kind yet'"
      description="Accept what agents propose, or attach a Kit. Agents get Memory in every Run it applies to."
      :actions="[{ label: 'Open the Marketplace', to: '/marketplace', icon: 'i-lucide-store', color: 'neutral', variant: 'outline' }]"
    />
    <ul v-else class="kitman-knowledge-list" aria-label="Memory">
      <li v-for="row in rows" :key="row.id" :id="`memory-${row.id}`" class="kitman-knowledge-row" :class="{ 'is-proposed': row.actions }">
        <UIcon
          :name="row.actions ? 'i-lucide-circle-dashed' : 'i-lucide-circle-check'"
          class="kitman-knowledge-glyph"
          :class="row.actions ? 'text-warning' : 'text-success'"
          aria-hidden="true"
        />
        <div class="kitman-knowledge-row-body">
          <form v-if="editing === row.id" class="kitman-knowledge-edit" @submit.prevent="saveAndAccept(row.id)">
            <label :for="`memory-edit-${row.id}`" class="sr-only">Memory</label>
            <UTextarea :id="`memory-edit-${row.id}`" v-model="draft" autoresize :rows="2" maxlength="10000" class="w-full" />
            <div class="kitman-knowledge-actions">
              <UButton
                type="submit"
                size="sm"
                label="Save and accept"
                :loading="spinsFor(row.id, true)"
                :disabled="!draft.trim() || acting !== undefined"
                :title="!draft.trim() ? 'Write the memory first' : actingTitle(row.id, true)"
              />
              <UButton size="sm" color="neutral" variant="ghost" label="Cancel" @click="editing = undefined" />
            </div>
          </form>
          <p v-else class="kitman-knowledge-text">{{ row.content }}</p>
          <p class="kitman-knowledge-meta">
            <span>
              {{ row.from }}<template v-if="row.run"> · <NuxtLink :to="row.run" class="kitman-link">Open the Run</NuxtLink></template>
            </span>
            <CommonTimestamp class="kitman-knowledge-when" :at="row.at" date-only />
            <span>{{ row.scope }}</span>
            <span v-if="row.actions"><UBadge color="warning" variant="soft" label="Proposed" /></span>
          </p>
          <details
            v-if="!row.actions"
            :open="openRelated.has(row.id) || undefined"
            class="mt-1"
            @toggle="event => onRelatedToggle(row.id, event)"
          >
            <summary class="cursor-pointer text-xs text-muted">Related</summary>
            <RelatedWork
              v-if="openRelated.has(row.id)"
              :workspace-id="workspaceId"
              kind="memory"
              :id="row.id"
              :teams="teamItems"
              class="mt-2"
            />
          </details>
        </div>
        <div v-if="row.actions && editing !== row.id" class="kitman-knowledge-actions">
          <UButton
            size="sm"
            icon="i-lucide-check"
            label="Accept"
            variant="soft"
            :aria-label="row.actions.accept"
            :loading="spinsFor(row.id, true)"
            :disabled="acting !== undefined"
            :title="actingTitle(row.id, true)"
            @click="decide(row.id, true)"
          />
          <UButton
            size="sm"
            color="neutral"
            variant="outline"
            icon="i-lucide-pencil"
            label="Edit"
            :aria-label="row.actions.edit"
            :disabled="acting !== undefined"
            :title="actingTitle(row.id)"
            @click="startEditing(row)"
          />
          <UButton
            size="sm"
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            label="Reject"
            :aria-label="row.actions.reject"
            :loading="spinsFor(row.id, false)"
            :disabled="acting !== undefined"
            :title="actingTitle(row.id, false)"
            @click="decide(row.id, false)"
          />
        </div>
        <OwnerSelect
          v-if="!row.actions && row.owner"
          :workspace-id="workspaceId"
          :owner="row.owner.team"
          :label="`Owner of Memory: ${row.content.slice(0, 60)}`"
          :disabled="move.pending.value"
          class="kitman-knowledge-owner"
          @move="team => moveTo(row.id, team)"
        />
      </li>
    </ul>
  </section>
</template>
