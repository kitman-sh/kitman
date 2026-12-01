<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { Initiative, InitiativeUpdate } from '@kitman-sh/sdk/effect'
import {
  initiativeAtom,
  initiativeCard,
  linkInitiativeProjectAtom,
  unlinkInitiativeProjectAtom,
  updateInitiativeAtom
} from '~/utils/initiatives'
import { readValue, readView } from '~/utils/kitman-atoms'
import { projectStatuses, projectsAtom } from '~/utils/projects'

const props = defineProps<{ workspaceId: string; initiativeId: string }>()

const none = 'none'

const registry = injectRegistry()

const initiative = useAtomValue(() => initiativeAtom(props.workspaceId)(props.initiativeId))

const view = computed(() => readView(initiative.value))

const projects = useAtomValue(() => projectsAtom(props.workspaceId))

const reload = () => registry.refresh(initiativeAtom(props.workspaceId)(props.initiativeId))

const card = computed(() => {
  const shown = readValue(view.value)

  return shown === undefined ? undefined : initiativeCard(shown)
})

const people = useWorkspacePeople(() => props.workspaceId)

const ownerItems = computed(() => [
  { label: 'No owner', value: none },
  ...people.value.map(person => ({ label: person.name, value: person.id }))
])

const statusItems = projectStatuses.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const linkable = computed(() => {
  const linked = readValue(view.value)?.projects ?? []

  return (readValue(readView(projects.value))?.items ?? [])
    .filter(project => !linked.some(grouped => grouped.id === project.id))
    .map(project => ({ label: project.name, value: project.id }))
})

const update = useAtomAction(updateInitiativeAtom)

const link = useAtomAction(linkInitiativeProjectAtom)

const unlink = useAtomAction(unlinkInitiativeProjectAtom)

const failure = computed(() => update.failure.value || link.failure.value || unlink.failure.value)

const save = (change: InitiativeUpdate) =>
  update.run({ workspaceId: props.workspaceId, initiativeId: props.initiativeId, initiative: change })

const of = (projectId: string) => ({ workspaceId: props.workspaceId, initiativeId: props.initiativeId, projectId })

const typed = (event: Event) =>
  event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement ? event.target.value : ''

const rename = (current: Initiative, event: Event) => {
  const name = typed(event).trim()

  if (name !== '' && name !== current.name) return save({ name })
}

const setStatus = (current: Initiative, status: Initiative['status']) => {
  if (status !== current.status) return save({ status })
}

const setOwner = (current: Initiative, owner: string) => {
  if (owner !== (current.ownerId ?? none)) return save({ ownerId: owner === none ? null : owner })
}

const setTargetDate = (current: Initiative, event: Event) => {
  const value = typed(event)

  if (value !== (current.targetDate ?? '')) return save({ targetDate: value === '' ? null : value })
}

const editingDescription = ref(false)

const descriptionDraft = ref('')

const editDescription = (current: Initiative) => {
  descriptionDraft.value = current.description ?? ''
  editingDescription.value = true
}

async function describe(current: Initiative) {
  const description = descriptionDraft.value.trim()

  if (description === (current.description ?? '') || (await save({ description }))) editingDescription.value = false
}
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-4" aria-busy="true" aria-label="Loading the Initiative">
    <USkeleton class="h-5 w-24" />
    <USkeleton class="h-9 w-2/3" />
    <USkeleton class="h-40" />
  </div>
  <UEmpty
    v-else-if="view.state === 'failed'"
    icon="i-lucide-circle-alert"
    title="The Initiative could not be read"
    :description="view.message"
    :actions="[
      { label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload },
      { label: 'Initiatives', color: 'neutral', variant: 'ghost', to: '/initiatives' }
    ]"
  />
  <article v-else class="kitman-project-page space-y-8">
    <UAlert
      v-if="view.state === 'stale'"
      color="warning"
      variant="soft"
      icon="i-lucide-cloud-off"
      title="Showing the Initiative as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <UAlert v-if="failure" color="error" variant="soft" icon="i-lucide-circle-alert" title="Not saved" :description="failure" role="alert" />

    <header class="space-y-3">
      <CommonBreadcrumbs :items="[{ label: 'Initiatives', to: '/initiatives' }, { label: view.value.name }]" />
      <label for="initiative-name" class="sr-only">Name</label>
      <UInput
        id="initiative-name"
        :model-value="view.value.name"
        variant="ghost"
        size="xl"
        maxlength="120"
        class="w-full"
        :ui="{ base: 'text-2xl font-semibold px-0' }"
        @change="rename(view.value, $event)"
        @keydown.enter="($event.target as HTMLInputElement).blur()"
      />
      <div class="kitman-plan-meta">
        <UFormField label="Status" size="sm">
          <USelect
            :model-value="view.value.status"
            :items="statusItems"
            size="sm"
            class="w-36"
            @update:model-value="setStatus(view.value, $event)"
          />
        </UFormField>
        <UFormField label="Owner" size="sm">
          <USelect
            :model-value="view.value.ownerId ?? none"
            :items="ownerItems"
            size="sm"
            class="w-44"
            @update:model-value="setOwner(view.value, String($event))"
          />
        </UFormField>
        <UFormField label="Target date" size="sm">
          <UInput
            :model-value="view.value.targetDate ?? ''"
            type="date"
            size="sm"
            @change="setTargetDate(view.value, $event)"
          />
        </UFormField>
      </div>
      <template v-if="editingDescription || !view.value.description">
        <label for="initiative-description" class="sr-only">Description</label>
        <UTextarea
          id="initiative-description"
          v-model="descriptionDraft"
          :rows="editingDescription ? 6 : 1"
          autoresize
          variant="ghost"
          class="w-full"
          :ui="{ base: 'px-0 text-muted' }"
          placeholder="The goal this Initiative's Projects serve"
          :autofocus="editingDescription"
          @blur="describe(view.value)"
        />
      </template>
      <div v-else class="flex items-start gap-2">
        <MarkdownText :text="view.value.description" class="flex-1 text-muted" />
        <UButton
          size="xs"
          color="neutral"
          variant="ghost"
          icon="i-lucide-pencil"
          aria-label="Edit the description"
          @click="editDescription(view.value)"
        />
      </div>
      <div v-if="card?.meter" class="kitman-initiative-meter kitman-plan-overall">
        <UProgress
          :model-value="card.meter.value"
          size="sm"
          class="flex-1"
          :aria-label="`${view.value.name}: ${card.meter.counts}`"
        />
        <span class="text-xs text-muted tabular-nums">{{ card.meter.label }} · {{ card.meter.counts }}</span>
      </div>
    </header>

    <section class="space-y-3" aria-labelledby="initiative-projects">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 id="initiative-projects" class="kitman-section-title">Projects</h2>
        <USelectMenu
          v-if="linkable.length > 0"
          :items="linkable"
          value-key="value"
          :search-input="{ placeholder: 'Find a Project…' }"
          aria-label="Add a Project"
          @update:model-value="link.run(of(String($event)))"
        >
          <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-plus" label="Add a Project" />
        </USelectMenu>
      </div>
      <UEmpty
        v-if="card === undefined || card.projects.length === 0"
        icon="i-lucide-box"
        title="No Projects in this Initiative yet"
        description="Add a Project to follow its progress and health here."
      />
      <ul v-else class="kitman-initiative-card" :aria-label="`Projects in ${view.value.name}`">
        <li v-for="project in card.projects" :key="project.id" class="flex items-center">
          <NuxtLink :to="project.to" class="kitman-initiative-project flex-1">
            <UIcon name="i-lucide-box" class="size-4 shrink-0 text-muted" />
            <span class="kitman-initiative-project-name">{{ project.name }}</span>
            <UBadge :label="project.health.label" :color="project.health.color" variant="soft" />
            <span class="text-xs tabular-nums">{{ project.meter.label }}</span>
            <span v-if="project.targetDate" class="text-xs text-muted tabular-nums">{{ project.targetDate }}</span>
          </NuxtLink>
          <UButton
            size="xs"
            color="neutral"
            variant="ghost"
            icon="i-lucide-x"
            class="me-2"
            :aria-label="`Take ${project.name} out of ${view.value.name}`"
            :disabled="unlink.pending.value"
            :title="unlink.pending.value ? 'Wait until the Project is taken out' : undefined"
            @click="unlink.run(of(project.id))"
          />
        </li>
      </ul>
    </section>
  </article>
</template>
