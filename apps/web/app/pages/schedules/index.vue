<script setup lang="ts">
import type { ProgramLoopList, ScheduleVersion } from '@kitman/core'
import { scheduleRenameBody, scheduleTimes } from '~~/shared/types/schedule'
import { browserFetchJson } from '~/utils/browser-request'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam } from '~/utils/route-team'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'

type ListedSchedule = ScheduleVersion & { readonly kit?: string }

type ScheduleRow = ListedSchedule & { readonly teamName?: string }

const config = useRuntimeConfig()

const workspaceId = useSelectedWorkspaceId()

const routeTeam = useRouteTeam(workspaceId)

const route = useRoute()

const teamId = routeTeam.teamId

const queryClient = useQueryClient()

const api = (path: string) => `${config.public.kitmanApiBaseUrl}/v1${path}`

/** The chosen Team, or every Team when none is chosen. */
const shownTeams = computed(() =>
  teamId.value ? [{ id: teamId.value, name: undefined }] : routeTeam.teams.value.map(({ id, name }) => ({ id, name }))
)

type ScheduleRead = { readonly rows: readonly ScheduleRow[]; readonly unavailable: readonly string[] }

const schedulesQuery = useQuery<ScheduleRead>({
  queryKey: computed(() => ['kitman', 'team-schedules', ...shownTeams.value.map(team => team.id)]),
  enabled: useHydratedQueryEnabled(() => !routeTeam.pending.value && shownTeams.value.length > 0),
  queryFn: async ({ signal }) => {
    const teams = shownTeams.value

    const reads = await Promise.allSettled(
      teams.map(async team =>
        (
          await browserFetchJson<readonly ListedSchedule[]>(
            'listTeamSchedules',
            api(`/teams/${encodeURIComponent(team.id)}/schedules`),
            { credentials: 'include', signal }
          )
        ).map(schedule => ({ ...schedule, ...(team.name === undefined ? undefined : { teamName: team.name }) }))
      )
    )

    const failed = reads.flatMap((read, index) => (read.status === 'rejected' ? [{ read, team: teams[index] }] : []))

    if (failed.length === reads.length && failed[0] !== undefined) throw failed[0].read.reason

    return {
      rows: reads.flatMap(read => (read.status === 'fulfilled' ? read.value : [])),
      unavailable: failed.map(({ team }) => team?.name ?? team?.id ?? '')
    }
  }
})

const now = useNow({ interval: 60_000 })

const schedules = computed(() =>
  (schedulesQuery.data.value?.rows ?? []).map(schedule => ({ ...schedule, times: scheduleTimes(schedule, { now: now.value }) }))
)

const noSchedules = computed(() => schedulesQuery.isSuccess.value && schedules.value.length === 0)

const loopsQuery = useQuery<ProgramLoopList>({
  queryKey: computed(() => ['kitman', 'program-loops', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => noSchedules.value && Boolean(workspaceId.value)),
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramLoopList>(
      'listProgramLoops',
      api(programCatalogPath('program-loops', workspaceId.value, teamId.value || undefined)),
      { credentials: 'include', signal }
    )
})

const scheduledLoops = computed(() =>
  (loopsQuery.data.value?.items ?? []).flatMap(loop => (loop.schedule === undefined ? [] : [{ ...loop, times: scheduleTimes(loop.schedule, { now: now.value }) }]))
)

const unavailableTeams = computed(() => schedulesQuery.data.value?.unavailable ?? [])

const editing = ref<string>()

const draftName = ref('')

const saving = ref(false)

const error = ref('')

const startRename = (schedule: ListedSchedule) => {
  editing.value = schedule.scheduleId
  draftName.value = schedule.name ?? ''
  error.value = ''
}

const rename = async (schedule: ListedSchedule) => {
  saving.value = true
  error.value = ''

  try {
    await browserFetchJson<ScheduleVersion>(
      'publishScheduleVersion',
      api(`/schedules/${encodeURIComponent(schedule.scheduleId)}/versions`),
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json', 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify(scheduleRenameBody(schedule, draftName.value.trim()))
      }
    )

    editing.value = undefined
    await queryClient.invalidateQueries({ queryKey: ['kitman', 'team-schedules'] })
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : 'The Schedule could not be renamed.'
  } finally {
    saving.value = false
  }
}

useSeoMeta({ title: 'Schedules' })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div><h1>Schedules</h1></div>
          <TeamScopeSelect :teams="routeTeam.teams.value" :team-key="routeTeam.team.value?.key" :pending="routeTeam.pending.value" workspace-label="All Teams" @choose="routeTeam.choose" />
        </header>
        <ShellSectionTabs />
        <div v-if="routeTeam.pending.value || (shownTeams.length > 0 && schedulesQuery.isPending.value)" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <p v-else-if="shownTeams.length === 0" class="text-sm text-muted">Join a Team to see its Schedules.</p>
        <UAlert v-else-if="schedulesQuery.isError.value" color="error" variant="soft" title="Schedules are unavailable" :description="schedulesQuery.error.value?.message" />
        <template v-else>
        <UAlert v-if="unavailableTeams.length > 0" color="warning" variant="soft" title="Some Schedules are unavailable" :description="`Could not load the Schedules of ${unavailableTeams.join(', ')}.`" />
        <ol class="kitman-resource-ledger">
          <li v-for="schedule in schedules" :key="schedule.scheduleId" class="kitman-resource-row">
            <div class="kitman-resource-copy">
              <p class="kitman-resource-kicker">
                <template v-if="schedule.teamName">{{ schedule.teamName }} · </template>{{ schedule.loopId ?? 'no Loop' }} · <span :title="schedule.times.utc">{{ schedule.times.shown }}</span> · {{ schedule.status }}
                <UBadge v-if="schedule.kit" color="neutral" variant="subtle" :label="`from ${schedule.kit}`" />
              </p>
              <form v-if="editing === schedule.scheduleId" class="flex gap-2" @submit.prevent="rename(schedule)">
                <UInput v-model="draftName" aria-label="Display name" :disabled="saving" />
                <UButton type="submit" label="Save" :loading="saving" :disabled="draftName.trim().length === 0" :title="draftName.trim().length === 0 ? 'Name the Schedule first' : undefined" />
                <UButton label="Cancel" color="neutral" variant="ghost" @click="editing = undefined" />
              </form>
              <h3 v-else class="kitman-resource-title">{{ schedule.name ?? schedule.scheduleId }}</h3>
              <p v-if="schedule.kit" class="kitman-resource-description">
                Kit {{ schedule.kit }} owns this Schedule. An edit lasts until the Kit's next deploy resets it.
              </p>
              <p v-if="error && editing === schedule.scheduleId" class="text-sm text-error">{{ error }}</p>
            </div>
            <div class="kitman-resource-actions">
              <UButton v-if="editing !== schedule.scheduleId" icon="i-lucide-pencil" label="Rename" color="neutral" variant="soft" @click="startRename(schedule)" />
            </div>
          </li>
          <li v-if="schedules.length === 0" class="py-4 text-sm">
            <p class="text-muted">{{ teamId ? 'This Team has no Schedules yet.' : 'No Team has a Schedule yet.' }}</p>
            <p>
              Schedules come from Kits: a Kit can declare Schedules, and a Loop can offer one that you turn on from its page, under Starts when.
              <ULink to="/knowledge/docs/loop-operations#schedules" class="text-primary">How Schedules work</ULink>
            </p>
            <ul v-if="scheduledLoops.length > 0" aria-label="Loops that offer a Schedule" class="space-y-1">
              <li v-for="loop in scheduledLoops" :key="loop.id">
                <ULink :to="linkKeepingRouteTeam(`/loops/${encodeURIComponent(loop.id)}`, route.query)" class="text-primary">{{ loop.title }}</ULink>
                <span class="text-muted"> · <span :title="loop.times.utc">{{ loop.times.shown }}</span></span>
              </li>
            </ul>
          </li>
        </ol>
        </template>
      </main>
    </template>
  </UDashboardPanel>
</template>
