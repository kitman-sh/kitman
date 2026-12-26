<script setup lang="ts">
import { missionCopy, missionPath } from '~~/shared/types/mission-copy'
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { Vision, VisionUpdate } from '@kitman-sh/sdk/effect'
import {
  visionAtom,
  visionCard,
  linkVisionMissionAtom,
  unlinkVisionMissionAtom,
  updateVisionAtom
} from '~/utils/visions'
import { readValue, readView, revalidatedValue } from '~/utils/kitman-atoms'
import { missionStatuses, missionsAtom } from '~/utils/missions'
import VisionMeasures from './VisionMeasures.vue'
import VisionMissionProposals from './VisionMissionProposals.vue'
import PmToggle from '../pm/PmToggle.vue'
import PmPanel from '../pm/PmPanel.vue'
import TalkToPm from '../pm/TalkToPm.vue'

const props = defineProps<{ workspaceId: string; visionId: string }>()

const none = 'none'

const registry = injectRegistry()

const vision = useAtomValue(() => visionAtom(props.workspaceId)(props.visionId))

const view = useReadViewForgettingRefused(() => vision.value)

const removedVisionLinks = computed(() => revalidatedValue(view.value)?.removedVisionLinks ?? [])

const projects = useAtomValue(() => missionsAtom(props.workspaceId))

const reload = () => registry.refresh(visionAtom(props.workspaceId)(props.visionId))

const card = computed(() => {
  const shown = readValue(view.value)

  return shown === undefined ? undefined : visionCard(shown)
})

const people = useWorkspacePeople(() => props.workspaceId)

const ownerItems = computed(() => [
  { label: 'No owner', value: none },
  ...people.value.map(person => ({ label: person.name, value: person.id }))
])

const statusItems = missionStatuses.map(item => ({ label: item.label, value: item.value, icon: item.icon }))

const linkable = computed(() => {
  const linked = readValue(view.value)?.projects ?? []

  return (readValue(readView(projects.value))?.items ?? [])
    .filter(project => !linked.some(grouped => grouped.id === project.id))
    .map(project => ({
      label: project.name,
      value: project.id,
      ...(project.visionId === undefined ? undefined : { description: 'Leaves the Vision it serves' })
    }))
})

const update = useAtomAction(updateVisionAtom)

const link = useAtomAction(linkVisionMissionAtom)

const unlink = useAtomAction(unlinkVisionMissionAtom)

const failure = computed(() => update.failure.value || link.failure.value || unlink.failure.value)

const save = (change: VisionUpdate) =>
  update.run({ workspaceId: props.workspaceId, visionId: props.visionId, vision: change })

const of = (projectId: string) => ({ workspaceId: props.workspaceId, visionId: props.visionId, projectId })

const typed = (event: Event) =>
  event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement ? event.target.value : ''

const rename = (current: Vision, event: Event) => {
  const name = typed(event).trim()

  if (name !== '' && name !== current.name) return save({ name })
}

const setStatus = (current: Vision, status: Vision['status']) => {
  if (status !== current.status) return save({ status })
}

const setOwner = (current: Vision, owner: string) => {
  if (owner !== (current.ownerId ?? none)) return save({ ownerId: owner === none ? null : owner })
}

const setTargetDate = (current: Vision, event: Event) => {
  const value = typed(event)

  if (value !== (current.targetDate ?? '')) return save({ targetDate: value === '' ? null : value })
}

const editingDescription = ref(false)

const descriptionDraft = ref('')

const editDescription = (current: Vision) => {
  descriptionDraft.value = current.description ?? ''
  editingDescription.value = true
}

async function describe(current: Vision) {
  const description = descriptionDraft.value.trim()

  if (description === (current.description ?? '') || (await save({ description }))) editingDescription.value = false
}
</script>

<template>
  <div v-if="view.state === 'loading'" class="space-y-4" aria-busy="true" aria-label="Loading the Vision">
    <USkeleton class="h-5 w-24" />
    <USkeleton class="h-9 w-2/3" />
    <USkeleton class="h-40" />
  </div>
  <UEmpty
    v-else-if="view.state === 'failed'"
    icon="i-lucide-circle-alert"
    title="The Vision could not be read"
    :description="view.message"
    :actions="[
      { label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload },
      { label: 'Visions', color: 'neutral', variant: 'ghost', to: '/visions' }
    ]"
  />
  <article v-else class="kitman-project-page space-y-8">
    <UAlert
      v-if="view.state === 'stale'"
      color="warning"
      variant="soft"
      icon="i-lucide-cloud-off"
      title="Showing the Vision as last read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <UAlert v-if="failure" color="error" variant="soft" icon="i-lucide-circle-alert" title="Not saved" :description="failure" role="alert" />

    <header class="space-y-3">
      <CommonBreadcrumbs :items="[{ label: 'Visions', to: '/visions' }, { label: view.value.name }]" />
      <label for="vision-name" class="sr-only">Name</label>
      <UInput
        id="vision-name"
        :model-value="view.value.name"
        variant="ghost"
        size="xl"
        maxlength="120"
        class="w-full"
        :ui="{ base: 'text-2xl font-display font-extrabold px-0' }"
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
      <PmToggle :workspace-id="workspaceId" kind="vision" :id="visionId" />
      <TalkToPm :id="visionId" :workspace-id="workspaceId" kind="vision" />
      <PmPanel :id="visionId" :workspace-id="workspaceId" kind="vision" />
      <template v-if="editingDescription || !view.value.description">
        <label for="vision-description" class="sr-only">Description</label>
        <UTextarea
          id="vision-description"
          v-model="descriptionDraft"
          :rows="editingDescription ? 6 : 1"
          autoresize
          variant="ghost"
          class="w-full"
          :ui="{ base: 'px-0 text-muted' }"
          :placeholder="`The goal this Vision's ${missionCopy.plural} serve`"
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
      <div v-if="card?.meter" class="kitman-vision-meter kitman-plan-overall">
        <UProgress
          :model-value="card.meter.value"
          size="sm"
          class="flex-1"
          :aria-label="`${view.value.name}: ${card.meter.counts}`"
        />
        <span class="text-xs text-muted tabular-nums">{{ card.meter.label }} · {{ card.meter.counts }}</span>
      </div>
    </header>

    <section class="space-y-3" aria-labelledby="vision-projects">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h2 id="vision-projects" class="kitman-section-title">{{ missionCopy.plural }}</h2>
        <USelectMenu
          v-if="linkable.length > 0"
          :items="linkable"
          value-key="value"
          variant="none"
          :ui="{ base: 'p-0', trailing: 'hidden' }"
          :search-input="{ placeholder: `Find a ${missionCopy.noun}…` }"
          :aria-label="`Add a ${missionCopy.noun}`"
          @update:model-value="link.run(of(String($event)))"
        >
          <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-plus" :label="`Add a ${missionCopy.noun}`" />
        </USelectMenu>
      </div>
      <p v-if="linkable.length > 0" id="vision-add-replaces" class="text-xs text-muted">
        A {{ missionCopy.noun }} serves one Vision, so adding one here takes it out of any other.
      </p>
      <UEmpty
        v-if="card === undefined || card.projects.length === 0"
        icon="i-lucide-box"
        :title="`No ${missionCopy.plural} in this Vision yet`"
        :description="`Add a ${missionCopy.noun} to follow its progress and health here.`"
      />
      <ul v-else class="kitman-vision-card" :aria-label="`${missionCopy.plural} in ${view.value.name}`">
        <li v-for="project in card.projects" :key="project.id" class="flex items-center">
          <NuxtLink :to="project.to" class="kitman-vision-project flex-1">
            <UIcon name="i-lucide-box" class="size-4 shrink-0 text-muted" />
            <span class="kitman-vision-project-name">{{ project.name }}</span>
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
            :title="unlink.pending.value ? `Wait until the ${missionCopy.noun} is taken out` : undefined"
            @click="unlink.run(of(project.id))"
          />
        </li>
      </ul>
    </section>

    <VisionMissionProposals :workspace-id="workspaceId" :vision-id="visionId" />

    <VisionMeasures :workspace-id="workspaceId" :vision-id="visionId" :activated-at="view.value.activatedAt" />

    <MemorySubjectMemory :workspace-id="workspaceId" subject="vision" :subject-id="visionId" />

    <section v-if="removedVisionLinks.length > 0" class="space-y-2" aria-labelledby="vision-removed-links">
      <h2 id="vision-removed-links" class="kitman-section-title">Removed when a {{ missionCopy.noun }} came to serve one Vision</h2>
      <ul class="flex flex-wrap gap-2" aria-labelledby="vision-removed-links">
        <li v-for="removed in removedVisionLinks" :key="removed.projectId">
          <UBadge color="neutral" variant="outline" icon="i-lucide-unlink">
            <NuxtLink :to="missionPath(removed.projectId)" class="hover:underline">{{ removed.projectName }}</NuxtLink>
          </UBadge>
        </li>
      </ul>
    </section>
  </article>
</template>
