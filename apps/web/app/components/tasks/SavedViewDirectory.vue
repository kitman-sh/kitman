<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { SavedView } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { deleteSavedViewAtom, savedViewsAtom } from '~/utils/saved-view-atoms'
import { groupings, savedViewPath } from '~/utils/task-query'
import { teamsAtom } from '~/utils/team-atoms'
import SavedViewStar from './SavedViewStar.vue'

const props = defineProps<{ workspaceId: string }>()

const views = useAtomValue(() => savedViewsAtom(props.workspaceId))

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const view = computed(() => readView(views.value))

const teamList = computed(() => readValue(readView(teams.value))?.items ?? [])

const sections = computed(() => {
  const items = readValue(view.value)?.items ?? []

  return [
    { title: 'Mine', views: items.filter(item => item.scope.kind === 'personal') },
    ...teamList.value.map(team => ({
      title: team.name,
      views: items.filter(item => item.scope.kind === 'team' && item.scope.teamId === team.id)
    })),
    { title: 'Workspace', views: items.filter(item => item.scope.kind === 'workspace') }
  ].filter(section => section.views.length > 0)
})

const startTeam = computed(() => teamList.value.find(team => team.isMember) ?? teamList.value[0])

const emptyAction = computed(() =>
  startTeam.value === undefined
    ? { label: 'Open Teams', icon: 'i-lucide-users', to: '/work/teams' }
    : {
        label: `Open ${startTeam.value.name} Tasks`,
        icon: 'i-lucide-list-checks',
        to: `/work/teams/${encodeURIComponent(startTeam.value.key)}`
      }
)

const remove = useAtomAction(deleteSavedViewAtom)

const toast = useToast()

const summary = ({ query }: SavedView) => {
  const grouping = groupings.find(candidate => candidate.value === query.grouping)?.label ?? query.grouping
  const filters = query.filter.conditions.length

  return [
    query.layout === 'board' ? 'Board' : 'List',
    query.grouping === 'none' ? 'not grouped' : `grouped by ${grouping}`,
    ...(filters === 0 ? [] : [filters === 1 ? '1 filter' : `${filters} filters`])
  ].join(' · ')
}

const deleteConsequence = (saved: SavedView) => {
  switch (saved.scope.kind) {
    case 'personal':
      return `Delete ${saved.name} for good`
    case 'team': {
      const teamId = saved.scope.teamId
      const team = teamList.value.find(candidate => candidate.id === teamId)?.name ?? 'its Team'

      return `Delete ${saved.name} for everyone in ${team}`
    }

    case 'workspace':
      return `Delete ${saved.name} for everyone in the Workspace`
  }
}

const deleteView = (saved: SavedView) =>
  remove.run({ workspaceId: props.workspaceId, viewId: saved.id }).then(deleted => {
    if (!deleted) toast.add({ title: `${saved.name} was not deleted`, description: remove.failure.value, color: 'error' })
  })
</script>

<template>
  <div v-if="view.state === 'loading'" class="kitman-view-tiles" aria-busy="true" aria-label="Loading views">
    <USkeleton v-for="index in 3" :key="index" class="h-24" />
  </div>
  <UAlert
    v-else-if="view.state === 'failed'"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="Views could not be read"
    :description="view.message"
  />
  <UEmpty
    v-else-if="sections.length === 0"
    icon="i-lucide-layers"
    title="No saved Views"
    description="Filter any Task list, then Save view. Views can be yours, a Team's or the Workspace's."
    :actions="[emptyAction]"
  />
  <div v-else class="space-y-6">
    <section v-for="section in sections" :key="section.title" :aria-labelledby="`views-${section.title}`">
      <h2 :id="`views-${section.title}`" class="kitman-task-group">
        <span>{{ section.title }}</span>
        <span class="text-muted">{{ section.views.length }}</span>
      </h2>
      <ul class="kitman-view-tiles">
        <li v-for="saved in section.views" :key="saved.id" class="kitman-view-tile">
          <span class="kitman-view-tile-mark" aria-hidden="true">
            <UIcon :name="saved.starredAt === undefined ? 'i-lucide-layers' : 'i-lucide-star'" class="size-4" />
          </span>
          <div class="min-w-0 flex-1">
            <NuxtLink :to="savedViewPath(saved, teamList)" class="kitman-view-tile-link">{{ saved.name }}</NuxtLink>
            <p class="text-sm text-muted">{{ summary(saved) }}</p>
          </div>
          <div class="flex shrink-0 items-start">
            <SavedViewStar :workspace-id="workspaceId" :view="saved" />
            <CommonConfirmAction
              label=""
              icon="i-lucide-trash-2"
              color="neutral"
              :aria-label="`Delete ${saved.name}`"
              :confirm-label="deleteConsequence(saved)"
              :loading="remove.pending.value"
              @confirm="deleteView(saved)"
            />
          </div>
        </li>
      </ul>
    </section>
  </div>
</template>
