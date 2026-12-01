<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { initiativesAtom } from '~/utils/initiatives'
import { readValue, readView } from '~/utils/kitman-atoms'
import { projectFilterChips, projectFilters, projectRows, projectsAtom, type ProjectFilter } from '~/utils/projects'
import ProjectProgressBar from './ProjectProgressBar.vue'

const props = defineProps<{ workspaceId: string }>()

const emit = defineEmits<{ create: [] }>()

const projects = useAtomValue(() => projectsAtom(props.workspaceId))

const view = computed(() => readView(projects.value))

const initiatives = useAtomValue(() => initiativesAtom(props.workspaceId))

const registry = injectRegistry()

const reload = () => registry.refresh(projectsAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

const me = useSignedInPersonId(toRef(props, 'workspaceId'))

const route = useRoute()

const filter = computed<ProjectFilter>({
  get: () => projectFilters.find(item => item.value === route.query.f)?.value ?? 'active',
  set: value => navigateTo({ query: { ...route.query, f: value } }, { replace: true })
})

const rows = computed(() =>
  projectRows(
    readValue(view.value)?.items ?? [],
    readValue(readView(initiatives.value))?.items ?? [],
    filter.value,
    me.value
  )
)

const filterChips = computed(() => projectFilterChips(readValue(view.value)?.items ?? [], me.value))

const leadName = (leadId?: string) =>
  leadId === undefined ? 'No lead' : (people.value.find(person => person.id === leadId)?.name ?? 'Someone')
</script>

<template>
  <div class="space-y-3">
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Projects">
      <USkeleton v-for="index in 3" :key="index" class="h-12" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Projects could not be read"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <UEmpty
      v-else-if="view.value.items.length === 0"
      icon="i-lucide-box"
      title="No Projects yet"
      description="A Project collects Tasks from any Team toward one result, with Milestones and a target date."
      :actions="[{ label: 'New project', icon: 'i-lucide-plus', variant: 'soft', onClick: () => emit('create') }]"
    />
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing Projects as last read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <CommonFilterChips v-model="filter" label="Show Projects" :items="filterChips" />
      <p v-if="rows.length === 0" class="text-sm text-muted">No Projects here. Choose All to see every Project.</p>
      <div v-else class="kitman-plan-table-wrap">
        <table class="kitman-plan-table">
          <caption class="sr-only">
            Projects
          </caption>
          <thead>
            <tr>
              <th scope="col">Project</th>
              <th scope="col">Health</th>
              <th scope="col" class="kitman-plan-wide">Teams</th>
              <th scope="col">Progress</th>
              <th scope="col" class="kitman-plan-wide">Lead</th>
              <th scope="col">Target</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in rows" :key="row.id">
              <th scope="row">
                <NuxtLink :to="row.to" class="kitman-plan-row-link">{{ row.name }}</NuxtLink>
                <span v-if="row.initiatives" class="kitman-plan-sub">{{ row.initiatives }}</span>
              </th>
              <td><UBadge :color="row.health.color" variant="soft" :label="row.health.label" /></td>
              <td class="kitman-plan-wide">
                <span class="kitman-plan-keys">{{ row.teams.join(' ') || '—' }}</span>
              </td>
              <td><ProjectProgressBar :progress="row.progress" :label="row.name" /></td>
              <td class="kitman-plan-wide">{{ leadName(row.leadId) }}</td>
              <td class="tabular-nums">{{ row.targetDate ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
