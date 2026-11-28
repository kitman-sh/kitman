<script setup lang="ts">
import { injectRegistry, useAtomSet, useAtomValue } from '@effect/atom-vue'
import * as Exit from 'effect/Exit'
import type { LoopDetail } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { failureMessage, readValue, readView } from '~/utils/kitman-atoms'
import {
  loopHealth,
  loopRunsAtom,
  scheduleSwitch,
  setLoopScheduleAtom,
  setLoopWhenClauseAtom,
  startsWhen,
  whenSwitches
} from '~/utils/loop-page'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam } from '~/utils/route-team'
import { isRunListChange, runListRow } from '~/utils/run-list'

const props = defineProps<{ readonly workspaceId: string; readonly teamId: string; readonly loopId: string }>()

const config = useRuntimeConfig()

const loopQuery = useQuery<LoopDetail>({
  queryKey: computed(() => ['kitman', 'program-loop', props.workspaceId, props.teamId, props.loopId]),
  queryFn: ({ signal }) =>
    browserFetchJson<LoopDetail>(
      'showProgramLoop',
      `${config.public.kitmanApiBaseUrl}/v1${programCatalogPath('program-loops', props.workspaceId, props.teamId || undefined, props.loopId)}`,
      { credentials: 'include', signal }
    )
})

const resolved = computed(() => loopQuery.data.value?.resolved)

watchEffect(() => {
  if (loopQuery.isSuccess.value && resolved.value === undefined)
    showError({ statusCode: 404, statusMessage: `No Kit deployed here declares the Loop ${props.loopId}` })
})

const atom = () => loopRunsAtom(props.workspaceId)(props.teamId)(props.loopId)

const runs = useAtomValue(atom)

const view = computed(() => readView(runs.value))

const now = useNow({ interval: 30_000 })

const health = computed(() => {
  const value = readValue(view.value)

  return value === undefined ? undefined : loopHealth(value.week, now.value)
})

const recent = computed(() => (readValue(view.value)?.recent.items ?? []).map(item => runListRow(item, now.value)))

const typical = computed(() => {
  const item = readValue(view.value)?.typical

  return item === undefined ? undefined : runListRow(item, now.value)
})

const registry = injectRegistry()

const refresh = () => registry.refresh(atom())

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: isRunListChange,
  refresh
})

const newWork = useNewWork()

const newRun = () => (newWork.value = { what: 'run', loop: props.loopId })

const { copy, copied } = useClipboard()

const schedule = computed(() => (resolved.value?.schedule === undefined ? undefined : scheduleSwitch(resolved.value.schedule)))

const setSchedule = useAtomSet(() => setLoopScheduleAtom, { mode: 'promiseExit' })

const scheduling = ref(false)

const scheduleFailure = ref('')

const toggleSchedule = async (on: boolean) => {
  scheduling.value = true
  scheduleFailure.value = ''

  const exit = await setSchedule({ workspaceId: props.workspaceId, loopId: props.loopId, on })

  scheduling.value = false

  if (Exit.isFailure(exit)) scheduleFailure.value = failureMessage(exit.cause)
  else await loopQuery.refetch()
}

const switches = computed(() => whenSwitches(resolved.value?.when ?? []))

const setWhen = useAtomSet(() => setLoopWhenClauseAtom, { mode: 'promiseExit' })

const switching = ref('')

const switchFailure = ref('')

const toggleWhen = async (event: string, on: boolean) => {
  switching.value = event
  switchFailure.value = ''

  const exit = await setWhen({ teamId: props.teamId, loopId: props.loopId, event, on })

  switching.value = ''

  if (Exit.isFailure(exit)) switchFailure.value = failureMessage(exit.cause)
  else await loopQuery.refetch()
}
</script>

<template>
  <main class="kitman-page kitman-control-page kitman-loop-page">
    <header class="kitman-page-head kitman-loop-head">
      <CommonBreadcrumbs :items="[{ label: 'Loops', to: '/loops' }, { label: resolved?.title ?? loopId }]" />
      <div class="kitman-page-heading">
        <h1>{{ resolved?.title ?? loopId }}</h1>
        <UButton v-if="resolved" icon="i-lucide-play" label="Run" @click="newRun" />
      </div>
      <p v-if="resolved?.version || resolved?.outcome" class="text-sm text-muted">
        {{ [resolved.version, resolved.outcome].filter(Boolean).join(' · ') }}
      </p>
      <ul v-if="resolved && health" class="kitman-loop-health" aria-label="This week">
        <li><strong>{{ health.runs.figure }}</strong> {{ health.runs.label }}</li>
        <li><strong>{{ health.succeeded.figure }}</strong> {{ health.succeeded.label }}</li>
        <li><strong>{{ health.needYou.figure }}</strong> {{ health.needYou.label }}</li>
        <li v-if="health.usuallyTakes">Usually takes <strong>{{ health.usuallyTakes }}</strong></li>
      </ul>
      <USkeleton v-else-if="resolved && view.state === 'loading'" class="h-5 w-80 max-w-full" />
    </header>
    <ShellSectionTabs />

    <div v-if="loopQuery.isPending.value" class="space-y-2" aria-busy="true" aria-label="Loading the Loop">
      <USkeleton v-for="index in 3" :key="index" class="h-16" />
    </div>
    <UAlert
      v-else-if="loopQuery.isError.value"
      color="error"
      variant="soft"
      title="The Loop is unavailable"
      :description="loopQuery.error.value?.message"
    />
    <div v-else-if="resolved" class="kitman-loop-grid">
      <section class="kitman-loop-main" aria-labelledby="loop-recent-runs">
        <div class="kitman-loop-section-head">
          <h2 id="loop-recent-runs">Recent Runs</h2>
          <NuxtLink :to="`/runs?loop=${encodeURIComponent(loopId)}`" class="kitman-loop-more">All Runs of this Loop</NuxtLink>
        </div>
        <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading Runs">
          <USkeleton v-for="index in 4" :key="index" class="h-14" />
        </div>
        <UAlert
          v-else-if="view.state === 'failed'"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="Runs could not be read"
          :description="view.message"
          :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: refresh }]"
        />
        <template v-else>
          <UAlert
            v-if="view.state === 'stale'"
            color="warning"
            variant="soft"
            icon="i-lucide-cloud-off"
            title="Showing Runs as last read"
            :description="view.message"
            :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: refresh }]"
          />
          <UEmpty
            v-if="recent.length === 0"
            icon="i-lucide-play"
            title="No Runs of this Loop yet"
            description="Its Runs appear here when it starts."
            :actions="[{ label: 'Run', icon: 'i-lucide-play', onClick: newRun }]"
          />
          <RunsRunTable
            v-else
            :rows="recent"
            labelledby="loop-recent-runs"
            :busy="view.state === 'ready' && view.refreshing"
            :with-loop="false"
          />
        </template>
      </section>

      <div class="kitman-loop-side">
        <section v-if="typical" aria-labelledby="loop-typical-run">
          <h2 id="loop-typical-run">A typical Run</h2>
          <RunsRunMiniGraph :states="typical.miniGraph" />
          <NuxtLink :to="typical.to" class="kitman-loop-typical-link">
            <span v-if="typical.key" class="kitman-runs-key">{{ typical.key }}</span>{{ typical.title }}
          </NuxtLink>
        </section>
        <section aria-labelledby="loop-starts-when">
          <h2 id="loop-starts-when">Starts when</h2>
          <p>{{ startsWhen(resolved.when) }}</p>
          <div v-if="switches.length > 0" class="kitman-loop-schedule">
            <USwitch
              v-for="item in switches"
              :key="item.event"
              :model-value="item.on"
              :label="item.label"
              :description="item.description"
              :loading="switching === item.event"
              :disabled="switching !== ''"
              @update:model-value="on => toggleWhen(item.event, on)"
            />
            <p v-if="switchFailure" role="alert" class="text-sm text-error">{{ switchFailure }}</p>
          </div>
          <div v-if="schedule" class="kitman-loop-schedule">
            <USwitch
              :model-value="schedule.on"
              :label="schedule.label"
              :description="schedule.when"
              :loading="scheduling"
              :disabled="scheduling"
              @update:model-value="toggleSchedule"
            />
            <p v-if="schedule.nextRun" class="text-sm text-muted">{{ schedule.nextRun }}</p>
            <p v-if="scheduleFailure" role="alert" class="text-sm text-error">{{ scheduleFailure }}</p>
          </div>
        </section>
        <section aria-labelledby="loop-agents">
          <h2 id="loop-agents">Agents</h2>
          <dl v-if="Object.keys(resolved.agents).length > 0" class="kitman-loop-facts">
            <template v-for="(agent, role) in resolved.agents" :key="role">
              <dt>{{ role }}</dt>
              <dd><NuxtLink :to="linkKeepingRouteTeam(`/loops/agents/${encodeURIComponent(agent)}`, $route.query)">{{ agent }}</NuxtLink></dd>
            </template>
          </dl>
          <p v-else class="text-muted">This Loop uses no Agents.</p>
        </section>
        <section v-if="resolved.offers.length > 0" aria-labelledby="loop-offers">
          <h2 id="loop-offers">Offers</h2>
          <ul class="kitman-loop-offers">
            <li v-for="offer in resolved.offers" :key="offer.id">
              {{ offer.title }} <span class="text-muted">starts {{ offer.loop }}</span>
            </li>
          </ul>
        </section>
        <section aria-labelledby="loop-kit">
          <h2 id="loop-kit">Kit</h2>
          <dl class="kitman-loop-facts">
            <dt>From</dt>
            <dd>{{ resolved.kit }}</dd>
            <dt>Layer</dt>
            <dd class="capitalize">{{ resolved.layer }}</dd>
            <dt>Deployed</dt>
            <dd><CommonTimestamp :at="resolved.publishedAt" /></dd>
            <dt>Digest</dt>
            <dd class="kitman-loop-digest">
              <code>{{ resolved.digest.slice(0, 8) }}</code>
              <UButton
                :icon="copied ? 'i-lucide-check' : 'i-lucide-copy'"
                aria-label="Copy the full digest"
                color="neutral"
                variant="ghost"
                size="xs"
                @click="copy(resolved.digest)"
              />
              <span role="status" class="sr-only">{{ copied ? 'Digest copied' : '' }}</span>
            </dd>
          </dl>
        </section>
      </div>
    </div>
  </main>
</template>
