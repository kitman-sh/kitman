<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { visionsAtom } from '~/utils/visions'
import { readValue, readView } from '~/utils/kitman-atoms'
import { missionFilterChips, missionFilters, missionRows, missionsAtom, type MissionFilter } from '~/utils/missions'
import MissionProgressBar from './MissionProgressBar.vue'

const props = defineProps<{ workspaceId: string }>()

const emit = defineEmits<{ create: [] }>()

const projects = useAtomValue(() => missionsAtom(props.workspaceId))

const view = computed(() => readView(projects.value))

const visions = useAtomValue(() => visionsAtom(props.workspaceId))

const registry = injectRegistry()

const reload = () => registry.refresh(missionsAtom(props.workspaceId))

const people = useWorkspacePeople(() => props.workspaceId)

const me = useSignedInPersonId(toRef(props, 'workspaceId'))

const route = useRoute()

const filter = computed<MissionFilter>({
  get: () => missionFilters.find(item => item.value === route.query.f)?.value ?? 'active',
  set: value => navigateTo({ query: { ...route.query, f: value } }, { replace: true })
})

const rows = computed(() =>
  missionRows(
    readValue(view.value)?.items ?? [],
    readValue(readView(visions.value))?.items ?? [],
    filter.value,
    me.value
  )
)

const filterChips = computed(() => missionFilterChips(readValue(view.value)?.items ?? [], me.value))

const leadName = (leadId?: string) =>
  leadId === undefined ? 'No lead' : (people.value.find(person => person.id === leadId)?.name ?? 'Someone')
</script>

<template>
  <div class="space-y-3">
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" :aria-label="`Loading ${missionCopy.plural}`">
      <USkeleton v-for="index in 3" :key="index" class="h-12" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="`${missionCopy.plural} could not be read`"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      role="alert"
    />
    <UEmpty
      v-else-if="view.value.items.length === 0"
      :title="`No ${missionCopy.plural} yet`"
      :description="`A ${missionCopy.noun} collects Tasks from any Team toward one result, with Milestones and a target date.`"
      :actions="[{ label: `New ${missionCopy.nounLower}`, icon: 'i-lucide-plus', variant: 'soft', onClick: () => emit('create') }]"
    >
      <template #leading><CommonKitman class="kitman-empty-dog wag-slow blink" /></template>
    </UEmpty>
    <template v-else>
      <UAlert
        v-if="view.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        :title="`Showing ${missionCopy.plural} as last read`"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
      />
      <CommonFilterChips v-model="filter" :label="`Show ${missionCopy.plural}`" :items="filterChips" />
      <p v-if="rows.length === 0" class="text-sm text-muted">No {{ missionCopy.plural }} here. Choose All to see every {{ missionCopy.noun }}.</p>
      <div v-else class="kitman-plan-table-wrap">
        <table class="kitman-plan-table">
          <caption class="sr-only">
            {{ missionCopy.plural }}
          </caption>
          <thead>
            <tr>
              <th scope="col">{{ missionCopy.noun }}</th>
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
                <span v-if="row.vision" class="kitman-plan-sub">{{ row.vision }}</span>
              </th>
              <td><UBadge :color="row.health.color" variant="soft" :label="row.health.label" /></td>
              <td class="kitman-plan-wide">
                <span class="kitman-plan-keys">{{ row.teams.join(' ') || '—' }}</span>
              </td>
              <td><MissionProgressBar :progress="row.progress" :label="row.name" /></td>
              <td class="kitman-plan-wide">{{ leadName(row.leadId) }}</td>
              <td class="tabular-nums">{{ row.targetDate ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
