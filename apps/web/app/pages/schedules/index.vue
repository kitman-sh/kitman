<script setup lang="ts">
import type { ScheduleVersion } from '@kitman/core'
import { scheduleRenameBody, scheduleRuleLabel } from '~~/shared/types/schedule'
import { browserFetchJson } from '~/utils/browser-request'
import TeamScopeSelect from '~/components/shell/TeamScopeSelect.vue'

type ListedSchedule = ScheduleVersion & { readonly kit?: string }

const config = useRuntimeConfig()

const routeTeam = useRouteTeam(useSelectedWorkspaceId())

const teamId = routeTeam.teamId

const queryClient = useQueryClient()

const api = (path: string) => `${config.public.kitmanApiBaseUrl}/v1${path}`

const schedulesQuery = useQuery<readonly ListedSchedule[]>({
  queryKey: computed(() => ['kitman', 'team-schedules', teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(teamId.value)),
  queryFn: ({ signal }) =>
    browserFetchJson<readonly ListedSchedule[]>(
      'listTeamSchedules',
      api(`/teams/${encodeURIComponent(teamId.value)}/schedules`),
      { credentials: 'include', signal }
    )
})

const schedules = computed(() => schedulesQuery.data.value ?? [])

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
          <TeamScopeSelect :teams="routeTeam.teams.value" :team-key="routeTeam.team.value?.key" :pending="routeTeam.pending.value" @choose="routeTeam.choose" />
        </header>
        <ShellSectionTabs />
        <div v-if="routeTeam.pending.value || (teamId && schedulesQuery.isPending.value)" class="space-y-2" aria-busy="true"><USkeleton v-for="index in 3" :key="index" class="h-16" /></div>
        <p v-else-if="!teamId" class="text-sm text-muted">Choose a Team to see its Schedules.</p>
        <UAlert v-else-if="schedulesQuery.isError.value" color="error" variant="soft" title="Schedules are unavailable" :description="schedulesQuery.error.value?.message" />
        <ol v-else class="kitman-resource-ledger">
          <li v-for="schedule in schedules" :key="schedule.scheduleId" class="kitman-resource-row">
            <div class="kitman-resource-copy">
              <p class="kitman-resource-kicker">
                {{ schedule.loopId ?? 'no Loop' }} · {{ scheduleRuleLabel(schedule.rule) }} · {{ schedule.timezone }} · {{ schedule.status }}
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
          <li v-if="schedules.length === 0" class="py-4 text-sm text-muted">This Team has no Schedules yet.</li>
        </ol>
      </main>
    </template>
  </UDashboardPanel>
</template>
