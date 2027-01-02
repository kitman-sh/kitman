<script setup lang="ts">
import type {
  ClassifierList,
  Experiment,
  ExperimentList,
  ModelProfileList,
  ProgramAgentList,
  ProgramLoopList
} from '@kitman/core'
import ExperimentEditorModal from '~/components/loops/ExperimentEditorModal.vue'
import { browserFetchJson, kitmanRequest } from '~/utils/browser-request'
import {
  experimentErrorMessage,
  experimentStatusColor,
  formatErrorRateDisplay,
  formatExperimentMatchSummary,
  formatExperimentTrafficSummary,
  isExperimentAARequiredError
} from '~/utils/experiments'
import { programCatalogPath } from '~/utils/program-catalog'
import { linkKeepingRouteTeam } from '~/utils/route-team'
import { experimentPath } from '~~/shared/types/route-contract'
import { isWorkspaceAdmin } from '~~/shared/types/settings'

const props = defineProps<{
  workspaceId: string
  teamId: string
  teamName?: string | undefined
}>()

const route = useRoute()

const apiBaseUrl = useKitmanApiBaseUrl()

const queryClient = useQueryClient()

const authSession = useAuthSessionQuery(computed(() => props.workspaceId))

/**
 * Edit permissions match the API (ADR-0145):
 * - Workspace Experiments require Workspace owner or admin.
 * - Team Experiments require Team content access (any member who can open the Team).
 */
const canEdit = computed(() =>
  props.teamId ? authSession.data.value?.workspaceRole !== undefined : isWorkspaceAdmin(authSession.data.value)
)

const experimentsQuery = useQuery<ExperimentList>({
  queryKey: computed(() => ['kitman', 'experiments', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listExperiments',
      createKitmanClient(apiBaseUrl).listExperiments(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const profilesQuery = useQuery<ModelProfileList>({
  queryKey: computed(() => ['kitman', 'model-profiles', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listModelProfiles',
      createKitmanClient(apiBaseUrl).listModelProfiles(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const classifiersQuery = useQuery<ClassifierList>({
  queryKey: computed(() => ['kitman', 'classifiers', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listClassifiers',
      createKitmanClient(apiBaseUrl).listClassifiers(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const agentsQuery = useQuery<ProgramAgentList>({
  queryKey: computed(() => ['kitman', 'program-agents', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramAgentList>(
      'listProgramAgents',
      `${apiBaseUrl}/v1${programCatalogPath('program-agents', props.workspaceId, props.teamId || undefined)}`,
      { credentials: 'include', signal }
    )
})

const loopsQuery = useQuery<ProgramLoopList>({
  queryKey: computed(() => ['kitman', 'program-loops', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ProgramLoopList>(
      'listProgramLoops',
      `${apiBaseUrl}/v1${programCatalogPath('program-loops', props.workspaceId, props.teamId || undefined)}`,
      { credentials: 'include', signal }
    )
})

const items = computed(() => experimentsQuery.data.value?.items ?? [])

const profileNames = computed(() => (profilesQuery.data.value?.items ?? []).map(profile => profile.name))

const classifiers = computed(() => classifiersQuery.data.value?.items ?? [])

const agentIds = computed(() => (agentsQuery.data.value?.items ?? []).map(agent => agent.id))

const loopIds = computed(() => (loopsQuery.data.value?.items ?? []).map(loop => loop.id))

const scopeDescription = computed(() =>
  props.teamId
    ? `Experiments owned by ${props.teamName ? `Team ${props.teamName}` : 'this Team'}. Verdicts open Proposals; nothing promotes itself.`
    : 'Experiments owned by the Workspace. Verdicts open Proposals; nothing promotes itself.'
)

const editorOpen = ref(false)

const editorExperiment = shallowRef<Experiment | undefined>(undefined)

const editorInvoker = shallowRef<HTMLElement>()

const actionError = ref('')

const actionErrorIsAA = ref(false)

const actionNotice = ref('')

const actingId = ref('')

const actingKind = ref<'start' | 'stop' | 'delete' | ''>('')

watch(
  () => [props.workspaceId, props.teamId],
  () => {
    editorOpen.value = false
    editorExperiment.value = undefined
    editorInvoker.value = undefined
    actionError.value = ''
    actionErrorIsAA.value = false
    actionNotice.value = ''
    actingId.value = ''
    actingKind.value = ''
  }
)

const invalidateExperiments = (workspaceId = props.workspaceId) =>
  queryClient.invalidateQueries({ queryKey: ['kitman', 'experiments', workspaceId] })

const openCreate = (event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorExperiment.value = undefined
  actionError.value = ''
  actionErrorIsAA.value = false
  actionNotice.value = ''
  editorOpen.value = true
}

const openEdit = (experiment: Experiment, event: MouseEvent) => {
  editorInvoker.value = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined
  editorExperiment.value = experiment
  actionError.value = ''
  actionErrorIsAA.value = false
  actionNotice.value = ''
  editorOpen.value = true
}

const restoreEditorFocus = () => {
  nextTick(() => editorInvoker.value?.focus())
}

const detailLinkFor = (id: string) => linkKeepingRouteTeam(experimentPath(id), route.query)

const onSaved = async (experiment: Experiment, mode: 'create' | 'edit') => {
  const targetWorkspaceId = experiment.owner.workspaceId

  if (targetWorkspaceId === props.workspaceId && (experiment.owner.teamId ?? '') === props.teamId) {
    actionNotice.value =
      mode === 'edit'
        ? `Updated draft "${experiment.name}" (r${experiment.revision}).`
        : `Created draft "${experiment.name}" (r${experiment.revision}).`
  }

  await invalidateExperiments(targetWorkspaceId)
}

const runLifecycle = async (experiment: Experiment, kind: 'start' | 'stop' | 'delete') => {
  actionError.value = ''
  actionErrorIsAA.value = false
  actionNotice.value = ''
  actingId.value = experiment.id
  actingKind.value = kind

  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const isSameScope = () => props.workspaceId === targetWorkspaceId && props.teamId === targetTeamId

  try {
    const client = createKitmanClient(apiBaseUrl)
    const teamQuery = targetTeamId ? { teamId: targetTeamId } : {}

    if (kind === 'start') {
      const started = await kitmanRequest('startExperiment', client.startExperiment(targetWorkspaceId, experiment.id, teamQuery))

      if (isSameScope()) actionNotice.value = `Started "${started.name}".`
    } else if (kind === 'stop') {
      const stopped = await kitmanRequest('stopExperiment', client.stopExperiment(targetWorkspaceId, experiment.id, teamQuery))

      if (isSameScope()) actionNotice.value = `Stopped "${stopped.name}".`
    } else {
      await kitmanRequest('deleteExperiment', client.deleteExperiment(targetWorkspaceId, experiment.id, teamQuery))

      if (isSameScope()) actionNotice.value = `Deleted draft "${experiment.name}".`
    }

    await invalidateExperiments(targetWorkspaceId)
  } catch (error) {
    if (isSameScope()) {
      actionErrorIsAA.value = kind === 'start' && isExperimentAARequiredError(error)
      actionError.value = experimentErrorMessage(error, `Could not ${kind} Experiment "${experiment.name}".`)
    }
  } finally {
    if (isSameScope()) {
      actingId.value = ''
      actingKind.value = ''
    }
  }
}
</script>

<template>
  <section class="space-y-4" aria-label="Experiments">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <p class="text-sm text-muted">{{ scopeDescription }}</p>
      <UButton v-if="canEdit" icon="i-lucide-plus" label="New experiment" @click="openCreate" />
    </div>

    <UAlert
      v-if="actionNotice && !editorOpen"
      color="success"
      variant="soft"
      icon="i-lucide-circle-check"
      :title="actionNotice"
      close
      role="status"
      @update:open="actionNotice = ''"
    />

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

    <UAlert
      v-if="experimentsQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Experiments failed to load"
      :description="experimentsQuery.error.value?.message"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => experimentsQuery.refetch() }]"
    />

    <div v-if="experimentsQuery.isPending.value" class="space-y-3" aria-label="Loading Experiments" aria-busy="true">
      <USkeleton v-for="index in 3" :key="index" class="h-24" />
    </div>

    <div
      v-else-if="!experimentsQuery.isError.value && items.length === 0"
      class="kitman-empty-ledger"
      role="status"
    >
      <div>
        <UIcon name="i-lucide-flask-conical" />
        <strong>No Experiments yet</strong>
        <p v-if="canEdit">Create a draft Experiment to compare arms with an error rate you choose.</p>
        <p v-else>No Experiments apply at this scope.</p>
      </div>
    </div>

    <div
      v-else-if="!experimentsQuery.isError.value && items.length > 0"
      id="experiment-results"
      class="kitman-resource-ledger"
    >
      <article
        v-for="experiment in items"
        :key="experiment.id"
        class="kitman-resource-row"
        :data-experiment-id="experiment.id"
      >
        <div class="kitman-resource-copy">
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="kitman-resource-title m-0">
              <NuxtLink :to="detailLinkFor(experiment.id)" class="hover:underline">
                {{ experiment.name }}
              </NuxtLink>
            </h2>
            <UBadge :color="experimentStatusColor(experiment.status)" variant="subtle" size="xs">
              {{ experiment.status }}
            </UBadge>
            <UBadge color="neutral" variant="subtle" size="xs">{{ experiment.design }}</UBadge>
            <UBadge v-if="experiment.veto" color="error" variant="subtle" size="xs">vetoed</UBadge>
            <span class="text-xs text-muted">{{ experiment.id }} · r{{ experiment.revision }}</span>
          </div>

          <div class="kitman-resource-facts">
            <span class="kitman-resource-fact">Match <strong>{{ formatExperimentMatchSummary(experiment.match) }}</strong></span>
            <span class="kitman-resource-fact">Unit <strong>{{ experiment.unit }}</strong></span>
            <span class="kitman-resource-fact">
              Arms <strong>{{ experiment.arms.map(arm => (arm.name === experiment.baseline ? `${arm.name} (baseline)` : arm.name)).join(', ') }}</strong>
            </span>
            <span v-if="formatExperimentTrafficSummary(experiment)" class="kitman-resource-fact">
              Traffic <strong>{{ formatExperimentTrafficSummary(experiment) }}</strong>
            </span>
            <span v-if="experiment.veto" class="kitman-resource-fact">
              Veto <strong>{{ experiment.veto.signal }}</strong>
            </span>
            <span class="kitman-resource-fact">
              Error rate <strong>{{ formatErrorRateDisplay(experiment.errorRate) }}</strong>
            </span>
          </div>
        </div>

        <div class="kitman-resource-actions">
          <UButton
            v-if="canEdit && experiment.status === 'draft'"
            icon="i-lucide-pencil"
            label="Edit"
            size="xs"
            color="neutral"
            variant="outline"
            @click="openEdit(experiment, $event)"
          />
          <UButton
            v-if="canEdit && experiment.status === 'draft'"
            icon="i-lucide-play"
            label="Start"
            size="xs"
            color="primary"
            variant="soft"
            :loading="actingId === experiment.id && actingKind === 'start'"
            :disabled="actingId !== ''"
            :title="actingId !== '' && !(actingId === experiment.id && actingKind === 'start') ? 'Wait until the other Experiment action finishes' : undefined"
            @click="runLifecycle(experiment, 'start')"
          />
          <UButton
            v-if="canEdit && experiment.status === 'running'"
            icon="i-lucide-square"
            label="Stop"
            size="xs"
            color="warning"
            variant="soft"
            :loading="actingId === experiment.id && actingKind === 'stop'"
            :disabled="actingId !== ''"
            :title="actingId !== '' && !(actingId === experiment.id && actingKind === 'stop') ? 'Wait until the other Experiment action finishes' : undefined"
            @click="runLifecycle(experiment, 'stop')"
          />
          <UButton
            :to="detailLinkFor(experiment.id)"
            icon="i-lucide-arrow-right"
            label="Details"
            size="xs"
            color="neutral"
            variant="ghost"
          />
          <CommonConfirmAction
            v-if="canEdit && experiment.status === 'draft'"
            label="Delete"
            confirm-label="Delete"
            icon="i-lucide-trash-2"
            size="xs"
            color="error"
            variant="ghost"
            :aria-label="`Delete experiment ${experiment.name}`"
            :loading="actingId === experiment.id && actingKind === 'delete'"
            @confirm="runLifecycle(experiment, 'delete')"
          />
        </div>
      </article>
    </div>

    <ExperimentEditorModal
      v-model:open="editorOpen"
      :workspace-id="workspaceId"
      :team-id="teamId"
      :team-name="teamName"
      :experiment="editorExperiment"
      :profile-names="profileNames"
      :agent-ids="agentIds"
      :loop-ids="loopIds"
      :classifiers="classifiers"
      :classifiers-unavailable="classifiersQuery.isError.value"
      @saved="onSaved"
      @after-leave="restoreEditorFocus"
    />
  </section>
</template>
