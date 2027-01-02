<script setup lang="ts">
import type {
  ClassifierList,
  Experiment,
  ExperimentHistory,
  ExperimentShow,
  ModelProfileList,
  ProgramAgentList,
  ProgramLoopList,
  Proposal
} from '@kitman/core'
import { experimentCurrentShares, ExperimentErrorRateHelp } from '@kitman/core/browser'
import ExperimentEditorModal from '~/components/loops/ExperimentEditorModal.vue'
import { browserFetchJson, BrowserRequestError, kitmanRequest } from '~/utils/browser-request'
import {
  canaryCurrentStepIndex,
  experimentErrorMessage,
  experimentRevisionActionColor,
  experimentStatusColor,
  formatErrorRateDisplay,
  formatExcludedCounts,
  formatExperimentArmSetFacts,
  formatExperimentMatchSummary,
  formatExperimentTrafficSummary,
  formatExperimentVetoSummary,
  formatMeasureFloor,
  formatMeasureLabel,
  formatPerIntervalDisplay,
  formatVerdictInterval,
  guardrailMarginRangeLabel,
  isCanaryAtLastStep,
  isExperimentAARequiredError,
  sortExperimentRevisionsNewestFirst,
  verdictBadgeMeta
} from '~/utils/experiments'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam, routeTeamKey, routeTeamQuery } from '~/utils/route-team'
import { agentsPath } from '~~/shared/types/route-contract'
import { isWorkspaceAdmin } from '~~/shared/types/settings'

const route = useRoute()

const router = useRouter()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

const workspaceId = useSelectedWorkspaceId()

const { teamId, team, pending: teamPending } = useRouteTeam(workspaceId)

const experimentId = computed(() => String(route.params.id ?? ''))

const authSession = useAuthSessionQuery(workspaceId)

const canEdit = computed(() =>
  teamId.value ? authSession.data.value?.workspaceRole !== undefined : isWorkspaceAdmin(authSession.data.value)
)

const experimentsTabLink = computed(() => ({
  path: agentsPath,
  query: routeTeamQuery({ tab: 'experiments' }, routeTeamKey(route.query))
}))

const proposalLink = computed(() => ({
  path: '/knowledge',
  query: routeTeamQuery({ tab: 'proposals' }, routeTeamKey(route.query))
}))

const detailQuery = useQuery<ExperimentShow | null>({
  queryKey: computed(() => ['kitman', 'experiments', workspaceId.value, 'detail', teamId.value, experimentId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && Boolean(experimentId.value) && !teamPending.value),
  retry: false,
  queryFn: async ({ signal }) => {
    try {
      return await kitmanRequest(
        'showExperiment',
        createKitmanClient(apiBaseUrl).showExperiment(
          workspaceId.value,
          experimentId.value,
          teamId.value ? { teamId: teamId.value } : {}
        ),
        signal
      )
    } catch (error) {
      if (error instanceof BrowserRequestError && error.kind === 'not_found') return null

      throw error
    }
  }
})

const historyQuery = useQuery<ExperimentHistory>({
  queryKey: computed(() => ['kitman', 'experiments', workspaceId.value, 'history', teamId.value, experimentId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && Boolean(experimentId.value) && !teamPending.value),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'experimentHistory',
      createKitmanClient(apiBaseUrl).experimentHistory(
        workspaceId.value,
        experimentId.value,
        teamId.value ? { teamId: teamId.value } : {}
      ),
      signal
    )
})

const profilesQuery = useQuery<ModelProfileList>({
  queryKey: computed(() => ['kitman', 'model-profiles', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && !teamPending.value),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listModelProfiles',
      createKitmanClient(apiBaseUrl).listModelProfiles(
        workspaceId.value,
        teamId.value ? { teamId: teamId.value } : {}
      ),
      signal
    )
})

const classifiersQuery = useQuery<ClassifierList>({
  queryKey: computed(() => ['kitman', 'classifiers', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && !teamPending.value),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listClassifiers',
      createKitmanClient(apiBaseUrl).listClassifiers(
        workspaceId.value,
        teamId.value ? { teamId: teamId.value } : {}
      ),
      signal
    )
})

const agentsQuery = useQuery<ProgramAgentList>({
  queryKey: computed(() => ['kitman', 'program-agents', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && !teamPending.value),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramAgentList>(
      'listProgramAgents',
      `${apiBaseUrl}/v1${programCatalogPath('program-agents', workspaceId.value, teamId.value || undefined)}`,
      { credentials: 'include', signal }
    )
})

const loopsQuery = useQuery<ProgramLoopList>({
  queryKey: computed(() => ['kitman', 'program-loops', workspaceId.value, teamId.value]),
  enabled: useHydratedQueryEnabled(() => Boolean(workspaceId.value) && !teamPending.value),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramLoopList>(
      'listProgramLoops',
      `${apiBaseUrl}/v1${programCatalogPath('program-loops', workspaceId.value, teamId.value || undefined)}`,
      { credentials: 'include', signal }
    )
})

const experiment = computed(() => detailQuery.data.value ?? undefined)

const revisions = computed(() => sortExperimentRevisionsNewestFirst(historyQuery.data.value?.items ?? []))

const profileNames = computed(() => (profilesQuery.data.value?.items ?? []).map(profile => profile.name))

const classifiers = computed(() => classifiersQuery.data.value?.items ?? [])

const agentIds = computed(() => (agentsQuery.data.value?.items ?? []).map(agent => agent.id))

const loopIds = computed(() => (loopsQuery.data.value?.items ?? []).map(loop => loop.id))

const replayProgressByArm = computed(() => {
  const map = new Map<string, { readonly done: number; readonly total: number }>()

  for (const row of experiment.value?.replay?.arms ?? []) {
    map.set(row.arm, { done: row.done, total: row.total })
  }

  return map
})

const effectiveAAFloor = computed(() => {
  const exp = experiment.value

  if (!exp) return undefined

  if (exp.verdicts?.aaFloor !== undefined) return exp.verdicts.aaFloor

  if (exp.aaFloor !== undefined && exp.aaErrorRate !== undefined) {
    return {
      ...(exp.aaExperimentId === undefined ? undefined : { experimentId: exp.aaExperimentId }),
      floor: exp.aaFloor,
      errorRate: exp.aaErrorRate,
      nClusters: undefined
    }
  }

  return undefined
})

const editorOpen = ref(false)

const actionError = ref('')

const actionErrorIsAA = ref(false)

const actionNotice = ref('')

const openedProposal = shallowRef<Proposal | undefined>(undefined)

const currentShares = computed(() => (experiment.value ? experimentCurrentShares(experiment.value) : undefined))

const trafficSummary = computed(() => (experiment.value ? formatExperimentTrafficSummary(experiment.value) : undefined))

const canarySteps = computed(() => (experiment.value?.design === 'canary' ? (experiment.value.steps ?? []) : []))

const activeCanaryStepIndex = computed(() => (experiment.value ? canaryCurrentStepIndex(experiment.value) : 0))

const atLastCanaryStep = computed(() => (experiment.value ? isCanaryAtLastStep(experiment.value) : true))

const actingKind = ref<'start' | 'advance' | 'stop' | 'delete' | ''>('')

const proposingArm = ref('')

const advanceDisabled = computed(
  () =>
    actingKind.value !== '' ||
    !experiment.value ||
    experiment.value.veto !== undefined ||
    atLastCanaryStep.value
)

const advanceDisabledReason = computed(() => {
  if (experiment.value?.veto !== undefined) return 'Cannot advance a vetoed canary Experiment'

  if (canarySteps.value.length === 0) return 'No canary steps configured'

  if (atLastCanaryStep.value) return 'Already at the last canary step'

  if (actingKind.value !== '' && actingKind.value !== 'advance') {
    return 'Wait until the other Experiment action finishes'
  }

  return undefined
})

let targetEpoch = 0

watch(
  () => [workspaceId.value, teamId.value, experimentId.value],
  () => {
    targetEpoch += 1
    editorOpen.value = false
    actionError.value = ''
    actionErrorIsAA.value = false
    actionNotice.value = ''
    openedProposal.value = undefined
    actingKind.value = ''
    proposingArm.value = ''
  }
)

const invalidateAll = (targetWorkspaceId = workspaceId.value) =>
  queryClient.invalidateQueries({ queryKey: ['kitman', 'experiments', targetWorkspaceId] })

const onSaved = async (saved: Experiment) => {
  if (
    saved.owner.workspaceId === workspaceId.value &&
    (saved.owner.teamId ?? '') === teamId.value &&
    saved.id === experimentId.value
  ) {
    actionNotice.value = `Updated draft "${saved.name}" (r${saved.revision}).`
  }

  await invalidateAll(saved.owner.workspaceId)
}

const runLifecycle = async (kind: 'start' | 'advance' | 'stop' | 'delete') => {
  const current = experiment.value

  if (!current) return

  actionError.value = ''
  actionErrorIsAA.value = false
  actionNotice.value = ''
  actingKind.value = kind

  const targetWorkspaceId = workspaceId.value
  const targetTeamId = teamId.value
  const targetExperimentId = current.id
  const startEpoch = targetEpoch
  const teamQuery = targetTeamId ? { teamId: targetTeamId } : {}

  const isSameTarget = () =>
    targetEpoch === startEpoch &&
    workspaceId.value === targetWorkspaceId &&
    teamId.value === targetTeamId &&
    experimentId.value === targetExperimentId

  try {
    const client = createKitmanClient(apiBaseUrl)

    if (kind === 'start') {
      const started = await kitmanRequest(
        'startExperiment',
        client.startExperiment(targetWorkspaceId, targetExperimentId, teamQuery)
      )

      if (isSameTarget()) actionNotice.value = `Started "${started.name}".`
      await invalidateAll(targetWorkspaceId)
    } else if (kind === 'advance') {
      const advanced = await kitmanRequest(
        'advanceExperiment',
        client.advanceExperiment(targetWorkspaceId, targetExperimentId, teamQuery)
      )

      if (isSameTarget()) {
        const nextIndex = canaryCurrentStepIndex(advanced)
        const nextPercent = advanced.steps?.[nextIndex]

        actionNotice.value =
          nextPercent === undefined
            ? `Advanced "${advanced.name}".`
            : `Advanced "${advanced.name}" to step ${nextIndex + 1} (${nextPercent}%).`
      }

      await invalidateAll(targetWorkspaceId)
    } else if (kind === 'stop') {
      const stopped = await kitmanRequest(
        'stopExperiment',
        client.stopExperiment(targetWorkspaceId, targetExperimentId, teamQuery)
      )

      if (isSameTarget()) actionNotice.value = `Stopped "${stopped.name}".`
      await invalidateAll(targetWorkspaceId)
    } else {
      await kitmanRequest(
        'deleteExperiment',
        client.deleteExperiment(targetWorkspaceId, targetExperimentId, teamQuery)
      )
      await invalidateAll(targetWorkspaceId)

      if (isSameTarget()) await router.push(experimentsTabLink.value)
    }
  } catch (error) {
    if (isSameTarget()) {
      actionErrorIsAA.value = kind === 'start' && isExperimentAARequiredError(error)
      actionError.value = experimentErrorMessage(error, `Could not ${kind} Experiment "${current.name}".`)
    }
  } finally {
    if (isSameTarget()) actingKind.value = ''
  }
}

const onProposeArm = async (armName: string) => {
  const current = experiment.value

  if (!current) return

  actionError.value = ''
  actionErrorIsAA.value = false
  actionNotice.value = ''
  openedProposal.value = undefined
  proposingArm.value = armName

  const targetWorkspaceId = workspaceId.value
  const targetTeamId = teamId.value
  const targetExperimentId = current.id
  const startEpoch = targetEpoch

  const isSameTarget = () =>
    targetEpoch === startEpoch &&
    workspaceId.value === targetWorkspaceId &&
    teamId.value === targetTeamId &&
    experimentId.value === targetExperimentId

  try {
    const proposal = await kitmanRequest(
      'proposeExperiment',
      createKitmanClient(apiBaseUrl).proposeExperiment(targetWorkspaceId, targetExperimentId, {
        ...(targetTeamId ? { teamId: targetTeamId } : undefined),
        arm: armName
      })
    )

    if (isSameTarget()) {
      openedProposal.value = proposal
      actionNotice.value = `Opened Proposal ${proposal.id} for arm "${armName}".`
    }

    await invalidateAll(targetWorkspaceId)
  } catch (error) {
    if (isSameTarget()) {
      actionError.value = experimentErrorMessage(error, `Could not open Proposal for arm "${armName}".`)
    }
  } finally {
    if (isSameTarget()) proposingArm.value = ''
  }
}

const progressPercent = (done: number, total: number): number =>
  total <= 0 ? 0 : Math.min(100, Math.round((done / total) * 100))

useSeoMeta({ title: () => (experiment.value ? `Experiment ${experiment.value.name}` : 'Experiment') })

definePageMeta({ layout: 'dashboard' })
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <main class="kitman-page kitman-control-page">
        <header class="kitman-page-head">
          <CommonBreadcrumbs
            :items="[
              { label: 'Loops', to: linkKeepingRouteTeam('/loops', route.query) },
              { label: 'Agents', to: linkKeepingRouteTeam(agentsPath, route.query) },
              { label: 'Experiments', to: experimentsTabLink },
              { label: experiment?.name ?? experimentId }
            ]"
          />
          <div class="kitman-page-heading">
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <h1>{{ experiment?.name ?? 'Experiment' }}</h1>
                <UBadge v-if="experiment" :color="experimentStatusColor(experiment.status)" variant="subtle" size="sm">
                  {{ experiment.status }}
                </UBadge>
                <UBadge v-if="experiment" color="neutral" variant="subtle" size="sm">
                  {{ experiment.design }}
                </UBadge>
                <UBadge v-if="experiment?.veto" color="error" variant="subtle" size="sm">
                  vetoed
                </UBadge>
              </div>
              <p v-if="experiment" class="text-sm text-muted">
                {{ experiment.id }} · r{{ experiment.revision }} · unit {{ experiment.unit }} ·
                {{ experiment.owner.teamId ? (team?.name ? `Team ${team.name}` : `Team ${experiment.owner.teamId}`) : 'Workspace' }}
              </p>
            </div>

            <div v-if="experiment && canEdit" class="kitman-page-actions flex flex-wrap gap-2">
              <UButton
                v-if="experiment.status === 'draft'"
                icon="i-lucide-pencil"
                label="Edit"
                color="neutral"
                variant="outline"
                @click="editorOpen = true"
              />
              <UButton
                v-if="experiment.status === 'draft'"
                icon="i-lucide-play"
                label="Start"
                color="primary"
                variant="soft"
                :loading="actingKind === 'start'"
                :disabled="actingKind !== ''"
                :title="actingKind !== '' && actingKind !== 'start' ? 'Wait until the other Experiment action finishes' : undefined"
                @click="runLifecycle('start')"
              />
              <UButton
                v-if="experiment.design === 'canary' && experiment.status === 'running'"
                icon="i-lucide-chevrons-right"
                label="Advance"
                color="primary"
                variant="soft"
                :loading="actingKind === 'advance'"
                :disabled="advanceDisabled"
                :title="advanceDisabledReason"
                @click="runLifecycle('advance')"
              />
              <UButton
                v-if="experiment.status === 'running'"
                icon="i-lucide-square"
                label="Stop"
                color="warning"
                variant="soft"
                :loading="actingKind === 'stop'"
                :disabled="actingKind !== ''"
                :title="actingKind !== '' && actingKind !== 'stop' ? 'Wait until the other Experiment action finishes' : undefined"
                @click="runLifecycle('stop')"
              />
              <CommonConfirmAction
                v-if="experiment.status === 'draft'"
                label="Delete"
                confirm-label="Delete"
                icon="i-lucide-trash-2"
                color="error"
                variant="ghost"
                :aria-label="`Delete experiment ${experiment.name}`"
                :loading="actingKind === 'delete'"
                @confirm="runLifecycle('delete')"
              />
            </div>
          </div>
        </header>

        <ShellSectionTabs />

        <UAlert
          v-if="actionNotice"
          color="success"
          variant="soft"
          icon="i-lucide-circle-check"
          :title="actionNotice"
          close
          role="status"
          @update:open="actionNotice = ''"
        >
          <template v-if="openedProposal" #description>
            <NuxtLink :to="proposalLink" class="font-medium underline">
              Open Proposal {{ openedProposal.id }} in Proposals
            </NuxtLink>
          </template>
        </UAlert>

        <UAlert
          v-if="actionError"
          color="error"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :title="actionErrorIsAA ? 'A/A Experiment required first' : 'Experiment action failed'"
          :description="actionError"
          close
          role="alert"
          @update:open="actionError = ''; actionErrorIsAA = false"
        />

        <div v-if="teamPending || detailQuery.isPending.value" class="space-y-3" aria-busy="true">
          <USkeleton v-for="index in 4" :key="index" class="h-20" />
        </div>

        <UAlert
          v-else-if="detailQuery.isError.value"
          color="error"
          variant="soft"
          icon="i-lucide-shield-alert"
          title="Experiment failed to load"
          :description="detailQuery.error.value?.message"
          role="alert"
          :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => detailQuery.refetch() }]"
        />

        <p v-else-if="!experiment" class="text-sm text-muted">
          No Experiment with id <code>{{ experimentId }}</code> was found in this scope.
        </p>

        <div v-else class="space-y-8">
          <UAlert
            v-if="experiment.veto"
            color="error"
            variant="soft"
            icon="i-lucide-shield-ban"
            :title="`Challenger &quot;${experiment.veto.challenger}&quot; vetoed by guardrail ${experiment.veto.signal}`"
            role="alert"
            data-experiment-veto
          >
            <template #description>
              <div class="space-y-1 text-xs">
                <p>
                  Guardrail <code>{{ experiment.veto.signal }}</code> (margin {{ experiment.veto.margin }}) vetoed
                  <strong>{{ experiment.veto.challenger }}</strong> vs <strong>{{ experiment.veto.baseline }}</strong>
                  with interval <code class="font-mono">{{ formatVerdictInterval(experiment.veto.interval) }}</code>
                  (n={{ experiment.veto.nPairs }}, errorRate {{ experiment.veto.errorRate }}<template v-if="experiment.veto.stepIndex !== undefined">, step {{ experiment.veto.stepIndex + 1 }}<template v-if="canarySteps[experiment.veto.stepIndex] !== undefined"> ({{ canarySteps[experiment.veto.stepIndex] }}%)</template></template>).
                </p>
                <p>
                  Vetoed at <CommonTimestamp :at="experiment.veto.vetoedAt" />
                </p>
              </div>
            </template>
          </UAlert>

          <section class="kitman-record-section space-y-3" aria-label="Configuration and error rate" data-experiment-config>
            <h2 class="text-base font-semibold text-highlighted">Configuration &amp; error rate</h2>
            <dl class="kitman-loop-facts">
              <dt>Match</dt>
              <dd>{{ formatExperimentMatchSummary(experiment.match) }}</dd>
              <dt>Error rate</dt>
              <dd data-experiment-error-rate>
                <strong>{{ formatErrorRateDisplay(experiment.errorRate) }}</strong>
                <span class="mt-0.5 block text-xs text-muted">{{ ExperimentErrorRateHelp }}</span>
              </dd>
              <dt>Per-interval rate</dt>
              <dd data-experiment-per-interval><strong>{{ formatPerIntervalDisplay(experiment.perInterval) }}</strong></dd>
              <dt>Stop policy</dt>
              <dd>{{ experiment.stop }}</dd>
              <dt>Measures</dt>
              <dd>
                {{
                  [
                    ...experiment.measure.signals.map(formatMeasureLabel),
                    ...(experiment.measure.quality ? [formatMeasureLabel(experiment.measure.quality)] : [])
                  ].join(', ') || 'None'
                }}
              </dd>
              <template v-if="trafficSummary">
                <dt>{{ experiment.design === 'canary' ? 'Canary step' : 'Traffic shares' }}</dt>
                <dd data-experiment-traffic class="space-y-1.5">
                  <div><strong>{{ trafficSummary }}</strong></div>
                  <ol v-if="experiment.design === 'canary' && canarySteps.length > 0" class="flex flex-wrap gap-1.5 text-xs">
                    <li v-for="(percent, index) in canarySteps" :key="`${index}-${percent}`">
                      <UBadge
                        :color="index === activeCanaryStepIndex ? 'primary' : 'neutral'"
                        :variant="index === activeCanaryStepIndex ? 'solid' : 'subtle'"
                        size="xs"
                      >
                        Step {{ index + 1 }}: {{ percent }}%
                      </UBadge>
                    </li>
                  </ol>
                </dd>
              </template>
              <template v-if="experiment.guardrails && experiment.guardrails.length > 0">
                <dt>Guardrails</dt>
                <dd data-experiment-guardrails>
                  <ul class="space-y-1 text-xs">
                    <li v-for="guardrail in experiment.guardrails" :key="guardrail.signal">
                      <code>{{ guardrail.signal }}</code>
                      — margin <strong>{{ guardrail.margin }}</strong>
                      <span class="text-muted">(allowed range {{ guardrailMarginRangeLabel(guardrail.signal) }})</span>
                    </li>
                  </ul>
                </dd>
              </template>
              <template v-if="experiment.sample">
                <dt>Replay sample</dt>
                <dd>
                  since <CommonTimestamp :at="experiment.sample.since" />
                  <template v-if="experiment.sample.until"> · until <CommonTimestamp :at="experiment.sample.until" /></template>
                  · limit {{ experiment.sample.limit }}
                </dd>
              </template>
              <template v-if="effectiveAAFloor">
                <dt>A/A noise floor</dt>
                <dd data-experiment-aa-floor>
                  <strong>{{ effectiveAAFloor.floor.toFixed(4) }}</strong>
                  (aaErrorRate {{ effectiveAAFloor.errorRate }}<template v-if="effectiveAAFloor.nClusters !== undefined">, n={{ effectiveAAFloor.nClusters }}</template><template v-if="effectiveAAFloor.experimentId">, from <code>{{ effectiveAAFloor.experimentId }}</code></template>)
                </dd>
              </template>
              <template v-if="experiment.concludedReason">
                <dt>Concluded reason</dt>
                <dd>{{ experiment.concludedReason }}</dd>
              </template>
              <template v-if="experiment.verdicts?.proposalId">
                <dt>Opened Proposal</dt>
                <dd data-experiment-proposal>
                  <NuxtLink :to="proposalLink" class="font-medium text-primary hover:underline">
                    Proposal {{ experiment.verdicts.proposalId }}
                  </NuxtLink>
                </dd>
              </template>
            </dl>
          </section>

          <section class="kitman-record-section space-y-3" aria-label="Arms" data-experiment-arms>
            <h2 class="text-base font-semibold text-highlighted">Arms</h2>
            <div class="kitman-resource-ledger">
              <article
                v-for="arm in experiment.arms"
                :key="arm.name"
                class="kitman-resource-row"
                :data-experiment-arm="arm.name"
              >
                <div class="kitman-resource-copy space-y-2">
                  <div class="flex flex-wrap items-center gap-2">
                    <h3 class="kitman-resource-title m-0">{{ arm.name }}</h3>
                    <UBadge v-if="arm.name === experiment.baseline" color="info" variant="subtle" size="xs">
                      Baseline
                    </UBadge>
                    <UBadge v-else color="neutral" variant="subtle" size="xs">Challenger</UBadge>
                    <UBadge v-if="currentShares && currentShares[arm.name] !== undefined" color="primary" variant="subtle" size="xs">
                      {{ currentShares[arm.name] }}% share
                    </UBadge>
                  </div>

                  <div class="kitman-resource-facts">
                    <span v-for="fact in formatExperimentArmSetFacts(arm.set)" :key="fact.label" class="kitman-resource-fact">
                      {{ fact.label }} <strong>{{ fact.value }}</strong>
                    </span>
                    <span v-if="formatExperimentArmSetFacts(arm.set).length === 0" class="kitman-resource-fact text-muted">
                      No field patches set
                    </span>
                  </div>

                  <div v-if="arm.pinnedProfiles && arm.pinnedProfiles.length > 0" class="text-xs text-muted">
                    Pinned Profiles:
                    {{ arm.pinnedProfiles.map(p => `${p.name}@r${p.revision} (${p.harness} · ${p.model})`).join(', ') }}
                  </div>

                  <div v-if="replayProgressByArm.has(arm.name)" class="space-y-1">
                    <div class="flex items-center justify-between text-xs text-muted">
                      <span>Replay progress</span>
                      <span>
                        <strong>{{ replayProgressByArm.get(arm.name)?.done }}</strong>
                        / {{ replayProgressByArm.get(arm.name)?.total }}
                      </span>
                    </div>
                    <div class="h-1.5 w-full overflow-hidden rounded-full bg-elevated">
                      <div
                        class="h-full rounded-full bg-primary transition-all"
                        :style="{ width: `${progressPercent(replayProgressByArm.get(arm.name)?.done ?? 0, replayProgressByArm.get(arm.name)?.total ?? 0)}%` }"
                      />
                    </div>
                  </div>
                </div>

                <div v-if="canEdit" class="kitman-resource-actions">
                  <UButton
                    icon="i-lucide-file-plus"
                    :label="`Propose ${arm.name}`"
                    size="xs"
                    color="neutral"
                    variant="outline"
                    :loading="proposingArm === arm.name"
                    :disabled="proposingArm !== '' || arm.name === experiment.baseline"
                    :title="arm.name === experiment.baseline ? 'Baseline arm is already active' : undefined"
                    @click="onProposeArm(arm.name)"
                  />
                </div>
              </article>
            </div>
          </section>

          <section v-if="experiment.replay || experiment.pairs || experiment.servedModes?.length" class="kitman-record-section space-y-4" aria-label="Progress and skips" data-experiment-progress>
            <h2 class="text-base font-semibold text-highlighted">Progress &amp; skips</h2>

            <template v-if="experiment.replay">
              <div class="space-y-2">
                <h3 class="text-sm font-medium text-highlighted">Replay progress</h3>
                <div class="overflow-x-auto">
                  <table class="w-full text-left text-sm">
                    <thead class="border-b border-default text-xs text-muted">
                      <tr>
                        <th class="py-2 pr-4 font-medium">Arm</th>
                        <th class="py-2 pr-4 font-medium">Done</th>
                        <th class="py-2 font-medium">Total</th>
                      </tr>
                    </thead>
                    <tbody class="divide-y divide-default">
                      <tr v-for="row in experiment.replay.arms" :key="row.arm">
                        <td class="py-2 pr-4 font-medium text-highlighted">{{ row.arm }}</td>
                        <td class="py-2 pr-4">{{ row.done }}</td>
                        <td class="py-2">{{ row.total }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>

              <div class="space-y-2" data-experiment-skips>
                <h3 class="text-sm font-medium text-highlighted">Skips</h3>
                <p v-if="experiment.replay.skips.length === 0" class="text-xs text-muted">No skipped attempts.</p>
                <ul v-else class="flex flex-wrap gap-2 text-xs">
                  <li
                    v-for="skip in experiment.replay.skips"
                    :key="skip.reason"
                    class="rounded-md border border-default bg-default px-2.5 py-1"
                  >
                    <code>{{ skip.reason }}</code>: <strong>{{ skip.count }}</strong>
                  </li>
                </ul>
              </div>
            </template>

            <template v-if="experiment.pairs">
              <div class="kitman-resource-facts">
                <span class="kitman-resource-fact">Open <strong>{{ experiment.pairs.open }}</strong></span>
                <span class="kitman-resource-fact">Complete <strong>{{ experiment.pairs.complete }}</strong></span>
                <span class="kitman-resource-fact">Incomplete <strong>{{ experiment.pairs.incomplete }}</strong></span>
                <span class="kitman-resource-fact">Arm unavailable <strong>{{ experiment.pairs.armUnavailable }}</strong></span>
                <span class="kitman-resource-fact">Skipped <strong>{{ experiment.pairs.skipped }}</strong></span>
              </div>

              <div class="space-y-2" data-experiment-skips>
                <h3 class="text-sm font-medium text-highlighted">Skips</h3>
                <p v-if="experiment.pairs.skips.length === 0" class="text-xs text-muted">No skipped pair elements.</p>
                <ul v-else class="flex flex-wrap gap-2 text-xs">
                  <li
                    v-for="skip in experiment.pairs.skips"
                    :key="skip.reason"
                    class="rounded-md border border-default bg-default px-2.5 py-1"
                  >
                    <code>{{ skip.reason }}</code>: <strong>{{ skip.count }}</strong>
                  </li>
                </ul>
              </div>
            </template>

            <div v-if="experiment.servedModes && experiment.servedModes.length > 0" class="space-y-2">
              <h3 class="text-sm font-medium text-highlighted">Served retrieval modes</h3>
              <div class="overflow-x-auto">
                <table class="w-full text-left text-sm">
                  <thead class="border-b border-default text-xs text-muted">
                    <tr>
                      <th class="py-2 pr-4 font-medium">Arm</th>
                      <th class="py-2 pr-4 font-medium">Assigned</th>
                      <th class="py-2 pr-4 font-medium">Served</th>
                      <th class="py-2 pr-4 font-medium">Reason</th>
                      <th class="py-2 font-medium">Count</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-default">
                    <tr v-for="(entry, index) in experiment.servedModes" :key="index">
                      <td class="py-2 pr-4">{{ entry.arm }}</td>
                      <td class="py-2 pr-4">{{ entry.assignedMode }}</td>
                      <td class="py-2 pr-4">{{ entry.servedMode }}</td>
                      <td class="py-2 pr-4">{{ entry.lexicalReason ?? '—' }}</td>
                      <td class="py-2">{{ entry.count }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <section class="kitman-record-section space-y-3" aria-label="Verdicts" data-experiment-verdicts>
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h2 class="text-base font-semibold text-highlighted">Verdicts</h2>
              <NuxtLink
                v-if="experiment.verdicts?.proposalId"
                :to="proposalLink"
                class="text-sm font-medium text-primary hover:underline"
              >
                View Proposal {{ experiment.verdicts.proposalId }}
              </NuxtLink>
            </div>

            <p v-if="!experiment.verdicts || experiment.verdicts.measures.length === 0" class="text-sm text-muted">
              No measure verdicts recorded yet.
            </p>

            <template v-else>
              <UAlert
                v-if="experiment.verdicts.proposalMessage"
                color="info"
                variant="soft"
                icon="i-lucide-info"
                :title="experiment.verdicts.proposalOutcome === 'proposed' ? 'Proposal opened' : 'Verdict summary'"
                :description="experiment.verdicts.proposalMessage"
                role="status"
              />

              <div class="overflow-x-auto">
                <table class="w-full text-left text-sm">
                  <thead class="border-b border-default text-xs text-muted">
                    <tr>
                      <th class="py-2 pr-4 font-medium">Measure</th>
                      <th class="py-2 pr-4 font-medium">Comparison</th>
                      <th class="py-2 pr-4 font-medium">Verdict</th>
                      <th class="py-2 pr-4 font-medium">Interval</th>
                      <th class="py-2 pr-4 font-medium">n</th>
                      <th class="py-2 pr-4 font-medium">A/A floor</th>
                      <th class="py-2 font-medium">Excluded</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-default">
                    <tr
                      v-for="entry in experiment.verdicts.measures"
                      :key="`${entry.challenger}:${entry.measure}`"
                      :data-verdict-measure="entry.measure"
                    >
                      <td class="py-2 pr-4 font-medium text-highlighted">{{ formatMeasureLabel(entry.measure) }}</td>
                      <td class="py-2 pr-4">{{ entry.challenger }} vs {{ entry.baseline }}</td>
                      <td class="py-2 pr-4">
                        <UBadge :color="verdictBadgeMeta(entry.verdict).color" variant="subtle" size="xs">
                          {{ verdictBadgeMeta(entry.verdict).label }}
                        </UBadge>
                      </td>
                      <td class="py-2 pr-4 font-mono text-xs">{{ formatVerdictInterval(entry.interval) }}</td>
                      <td class="py-2 pr-4">{{ entry.nClusters }}</td>
                      <td class="py-2 pr-4 text-xs">{{ formatMeasureFloor(entry) }}</td>
                      <td class="py-2 text-xs text-muted">{{ formatExcludedCounts(entry.excluded) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </template>
          </section>

          <section class="kitman-record-section space-y-3" aria-label="History" data-experiment-history>
            <h2 class="text-base font-semibold text-highlighted">History</h2>

            <UAlert
              v-if="historyQuery.isError.value"
              color="error"
              variant="soft"
              icon="i-lucide-shield-alert"
              title="History failed to load"
              :description="historyQuery.error.value?.message"
              role="alert"
              :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => historyQuery.refetch() }]"
            />

            <div v-else-if="historyQuery.isPending.value" class="space-y-2" aria-busy="true">
              <USkeleton v-for="index in 2" :key="index" class="h-12" />
            </div>

            <p v-else-if="revisions.length === 0" class="text-sm text-muted">No revisions recorded yet.</p>

            <ol v-else class="divide-y divide-default border-y border-default" aria-label="Experiment revisions">
              <li
                v-for="item in revisions"
                :key="item.id"
                class="flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm"
                :data-revision="item.revision"
              >
                <div class="flex flex-wrap items-center gap-2">
                  <strong class="font-semibold">r{{ item.revision }}</strong>
                  <UBadge :color="experimentRevisionActionColor(item.action)" variant="subtle" size="xs">
                    {{ item.action }}
                  </UBadge>
                  <span class="text-xs text-muted">status {{ item.status }}</span>
                  <span v-if="item.action === 'advanced' && item.currentStepIndex !== undefined" class="text-xs text-muted">
                    step {{ item.currentStepIndex + 1 }}<template v-if="item.steps?.[item.currentStepIndex] !== undefined"> ({{ item.steps[item.currentStepIndex] }}%)</template>
                  </span>
                  <span class="text-xs text-muted">errorRate {{ formatErrorRateDisplay(item.errorRate) }}</span>
                  <span class="text-xs text-muted">by {{ item.createdBy }}</span>
                  <span v-if="item.action === 'vetoed' && item.veto" class="w-full text-xs text-error" data-revision-veto>
                    {{ formatExperimentVetoSummary(item.veto) }}
                  </span>
                </div>
                <span class="text-xs text-muted"><CommonTimestamp :at="item.createdAt" /></span>
              </li>
            </ol>
          </section>
        </div>

        <ExperimentEditorModal
          v-model:open="editorOpen"
          :workspace-id="workspaceId"
          :team-id="teamId"
          :team-name="team?.name"
          :experiment="experiment"
          :profile-names="profileNames"
          :agent-ids="agentIds"
          :loop-ids="loopIds"
          :classifiers="classifiers"
          :classifiers-unavailable="classifiersQuery.isError.value"
          @saved="onSaved"
        />
      </main>
    </template>
  </UDashboardPanel>
</template>
