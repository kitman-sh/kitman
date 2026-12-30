<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { useAtomSet } from '@effect/atom-vue'
import {
  branchSyncWords,
  changeRequestReference,
  deliveryStateWords,
  inputSourceWords,
  missionBranchWords,
  releasePlanDeployWords,
  releasePlanShipWords,
  releasePlanTagWords,
  type BranchSyncState,
  type DeliveryState,
  type MissionReleaseRequest,
  type MissionReleaseResult,
  type MissionRepository
} from '@kitman/core/browser'
import type { ProjectDetail } from '@kitman-sh/sdk/effect'
import * as Exit from 'effect/Exit'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { failureMessage } from '~/utils/kitman-atoms'
import { isMissionReleaseRunChange, missionAtom, releaseMissionAtom } from '~/utils/missions'

const props = defineProps<{
  workspaceId: string
  projectId: string
  project: Pick<ProjectDetail, 'milestones' | 'repositories'>
}>()

const release = useAtomSet(() => releaseMissionAtom, { mode: 'promiseExit' })

const toast = useToast()

const shownRunIds = computed(() => [
  ...props.project.repositories.flatMap(repository => (repository.latestRun === undefined ? [] : [repository.latestRun.runId])),
  ...props.project.repositories.flatMap(repository => repository.branchSyncs?.flatMap(sync => sync.runId ?? []) ?? []),
  ...(outcome.value?.repositories.flatMap(plan => (plan.runId === undefined ? [] : [plan.runId])) ?? [])
])

useRunScopeLive({
  workspaceId: computed(() => props.workspaceId),
  teamId: computed(() => undefined),
  changed: event => isMissionReleaseRunChange(event, shownRunIds.value),
  refresh: useReadInTurn(() => missionAtom(props.workspaceId)(props.projectId))
})

const projectScope = 'project'

const scope = ref(projectScope)

const scopes = computed(() => [
  { label: `The ${missionCopy.noun}'s close`, value: projectScope },
  ...props.project.milestones.map(milestone => ({ label: `Milestone ${milestone.name}'s close`, value: milestone.id }))
])

const anyWhen = ''

const when = ref(anyWhen)

/** The preview shown, with the request it answered, which Start sends again with its plan. */
const preview = ref<{ readonly request: MissionReleaseRequest; readonly result: MissionReleaseResult }>()

/** What the last start did in each repository, kept until the next preview. */
const outcome = ref<MissionReleaseResult>()

const busy = ref(false)

/** Each preview's number: an answer to an earlier one, for a scope since changed, is dropped. */
let asked = 0

const failure = ref<string>()

const formatTime = (time: string) => formatKitmanDate(time, 'dateTime')

const stateColor = (state: DeliveryState) =>
  state === 'level' ? 'success' : state === 'behind' ? 'warning' : state === 'conflicted' ? 'error' : 'neutral'

const needsPerson = (state: BranchSyncState) => state === 'asks' || state === 'left'

/** The ChangeRequest delivering the repository's target branch, as a list of none or one. */
const delivered = (repository: MissionRepository) =>
  repository.targetBranch === null || repository.targetBranch === repository.defaultBranch || repository.delivering === undefined
    ? []
    : [repository.delivering]

/** Who builds on an integration branch, and what it was made from, around its name. */
const integrationWords = (integration: NonNullable<MissionRepository['integrationBranches']>[number]) => ({
  before: `${integration.taskKey === undefined ? 'A plan' : `${integration.taskKey}'s plan`} builds on `,
  after: `, made from ${integration.baseBranch}${integration.baseRevision === undefined ? '' : ` at ${integration.baseRevision.slice(0, 9)}`}, not yet delivered into it.`
})

const latestRunWords = (run: NonNullable<MissionRepository['latestRun']>) =>
  !run.failed
    ? ''
    : run.published === undefined
      ? '; it published nothing, so Release now starts again'
      : `; Release now deploys ${run.published.tag} again, cutting nothing`

const request = (): MissionReleaseRequest => ({
  ...(scope.value === projectScope ? undefined : { milestoneId: scope.value }),
  ...(when.value === anyWhen ? undefined : { when: when.value })
})

/** Release's When Clauses the scope's previews found that apply. */
const knownWhen = ref<readonly string[]>([])

/** The When Clauses to pick from, once a preview found more than one that applies. */
const whenChoices = computed(() =>
  knownWhen.value.length > 1
    ? [{ label: 'The only one that applies', value: anyWhen }, ...knownWhen.value.map(name => ({ label: name, value: name }))]
    : []
)

const startable = computed(() => preview.value?.result.repositories.some(plan => plan.blocked === undefined) === true)

const startVariant = useMainActionVariant(startable)

const showPlan = async () => {
  const asking = ++asked
  const requested = request()

  busy.value = true
  failure.value = undefined
  outcome.value = undefined

  try {
    const exit = await release({ workspaceId: props.workspaceId, projectId: props.projectId, request: { ...requested, preview: true } })

    if (asking !== asked) return

    if (Exit.isFailure(exit)) failure.value = failureMessage(exit.cause)
    else {
      preview.value = { request: requested, result: exit.value }
      knownWhen.value = [...new Set([...knownWhen.value, ...exit.value.repositories.flatMap(plan => plan.whenClauses)])]
    }
  } finally {
    if (asking === asked) busy.value = false
  }
}

const start = async () => {
  const shown = preview.value

  if (shown === undefined) return

  busy.value = true

  try {
    const exit = await release({
      workspaceId: props.workspaceId,
      projectId: props.projectId,
      request: { ...shown.request, confirm: shown.result.plan }
    })

    if (Exit.isFailure(exit)) {
      failure.value = failureMessage(exit.cause)

      return
    }

    const started = exit.value.repositories.filter(plan => plan.runId !== undefined)
    const refused = exit.value.repositories.filter(plan => plan.runId === undefined)

    toast.add({
      title: started.length === 0 ? 'Release did not start' : refused.length === 0 ? 'Release started' : 'Release started in some repositories',
      description: exit.value.repositories
        .map(plan => `${plan.repository}: ${plan.runId === undefined ? (plan.blocked ?? 'nothing to release') : `Run ${plan.runId}`}`)
        .join(' '),
      color: started.length === 0 ? 'warning' : refused.length === 0 ? 'success' : 'warning',
      icon: started.length === 0 ? 'i-lucide-circle-alert' : 'i-lucide-rocket'
    })
    preview.value = undefined
    outcome.value = exit.value
  } finally {
    busy.value = false
  }
}

watch(scope, () => {
  when.value = anyWhen
  knownWhen.value = []
})

watch([scope, when], () => {
  asked++
  busy.value = false
  preview.value = undefined
  failure.value = undefined
})
</script>

<template>
  <div class="space-y-4">
    <p v-if="project.repositories.length === 0" class="text-sm text-muted">No repository has work of this {{ missionCopy.noun }} yet.</p>
    <div v-for="repository in project.repositories" :key="repository.repoBindingId" class="space-y-2" data-project-repository>
      <h3 class="text-sm font-semibold">
        <NuxtLink :to="`/releases/${encodeURIComponent(repository.repoBindingId)}`">{{ repository.repository }}</NuxtLink>
      </h3>
      <p class="text-sm [overflow-wrap:anywhere]" data-target-branch>
        {{ missionBranchWords(repository) }}
        <template v-for="delivering in delivered(repository)" :key="delivering.id">
          <a :href="delivering.url" class="underline">{{ changeRequestReference(delivering) }} {{ delivering.title }}</a>
          <UBadge
            :color="stateColor(delivering.state)"
            variant="subtle"
            class="ms-1"
            :label="`${deliveryStateWords[delivering.state]} ${delivering.targetBranch}`"
            data-delivery-state
          />
        </template>
      </p>
      <ul v-if="repository.integrationBranches?.length" class="text-sm [overflow-wrap:anywhere]" data-integration-branches>
        <li v-for="integration in repository.integrationBranches" :key="integration.runId">
          {{ integrationWords(integration).before }}<NuxtLink :to="`/runs/${encodeURIComponent(integration.runId)}`" class="font-mono underline">{{ integration.branch }}</NuxtLink>{{ integrationWords(integration).after }}
        </li>
      </ul>
      <ul v-if="repository.branchSyncs?.length" class="text-sm [overflow-wrap:anywhere]" data-branch-syncs>
        <li v-for="sync in repository.branchSyncs" :key="sync.branch" :class="needsPerson(sync.state) ? 'text-warning' : undefined">
          <NuxtLink v-if="sync.runId" :to="`/runs/${encodeURIComponent(sync.runId)}`" class="font-mono underline">{{ sync.branch }}</NuxtLink>
          <span v-else class="font-mono">{{ sync.branch }}</span>
          {{ branchSyncWords(sync) }}<span v-if="sync.syncedAt" class="text-muted">, last level {{ formatTime(sync.syncedAt) }}</span>
        </li>
      </ul>
      <div>
        <p class="text-sm text-muted">
          {{ repository.unreleased.length === 0 ? `Nothing merged into ${repository.branch} waits for a Release.` : `Merged into ${repository.branch}, not yet released:` }}
        </p>
        <ul v-if="repository.unreleased.length > 0" class="text-sm" data-unreleased>
          <li v-for="task in repository.unreleased" :key="task.id">
            <NuxtLink :to="`/work/tasks/${encodeURIComponent(task.key)}`" class="font-mono">{{ task.key }}</NuxtLink>
            {{ task.title }}
            <span class="text-muted">{{ task.changeRequests.map(changeRequest => changeRequestReference(changeRequest)).join(', ') }}</span>
          </li>
        </ul>
      </div>
      <div>
        <p v-if="repository.releases.length === 0" class="text-sm text-muted">No Releases yet.</p>
        <ul v-else class="text-sm" aria-label="Releases" data-releases>
          <li v-for="entry in repository.releases" :key="entry.id">
            {{ entry.tag }}
            <UBadge v-if="entry.prerelease" color="warning" variant="subtle" label="Prerelease" />
            <span class="text-muted">published {{ formatTime(entry.publishedAt) }}</span>
          </li>
          <li v-if="repository.releasesTruncated" class="text-muted">and older Releases</li>
        </ul>
      </div>
      <p v-if="repository.latestRun" class="text-sm" data-latest-run>
        Latest Release:
        <NuxtLink :to="`/runs/${encodeURIComponent(repository.latestRun.runId)}`">{{ repository.latestRun.published?.tag ?? 'Run' }}</NuxtLink>
        {{ repository.latestRun.outcome?.replaceAll('_', ' ') ?? repository.latestRun.status }}{{ latestRunWords(repository.latestRun) }}
      </p>
      <p v-if="repository.releaseRefused" class="text-sm text-muted" data-release-refused>{{ repository.releaseRefused }}</p>
      <div v-for="entry in repository.inputDefaults" :key="entry.when" class="text-sm" data-release-defaults>
        <p class="text-muted">Input when {{ entry.when }} starts Release:{{ entry.defaults.length === 0 ? ' no Input Defaults' : '' }}</p>
        <ul v-if="entry.defaults.length > 0">
          <li v-for="value in entry.defaults" :key="value.field">
            <code>{{ value.field }} = {{ JSON.stringify(value.value) }}</code>
            <span class="text-muted"> from {{ inputSourceWords(value) }}</span>
          </li>
        </ul>
      </div>
    </div>

    <div class="space-y-2" role="group" aria-label="Release now">
      <div class="flex flex-wrap items-center gap-2">
        <USelect v-model="scope" :items="scopes" :disabled="busy" aria-label="Release as" class="min-w-56" />
        <USelect v-if="whenChoices.length > 0" v-model="when" :items="whenChoices" :disabled="busy" aria-label="When Clause" class="min-w-48" data-release-when />
        <UButton
          size="sm"
          color="neutral"
          variant="soft"
          icon="i-lucide-rocket"
          label="Release now"
          :loading="busy && preview === undefined"
          data-release-now
          @click="showPlan"
        />
      </div>
      <UAlert v-if="failure" color="error" variant="soft" icon="i-lucide-circle-alert" :description="failure" role="alert" />
      <div v-if="preview" class="space-y-2" data-release-plan>
        <p v-if="preview.result.repositories.length === 0" class="text-sm text-muted">No repository has merged work of it to release.</p>
        <div v-for="plan in preview.result.repositories" :key="plan.repoBindingId" class="text-sm">
          <p class="font-medium">{{ plan.repository }}<span v-if="plan.when" class="text-muted">, as When Clause {{ plan.when }}</span></p>
          <p>Tags {{ releasePlanTagWords(plan) }} on {{ plan.branch }}<template v-if="plan.base">, which delivers into {{ plan.base }}</template></p>
          <p>{{ releasePlanShipWords(plan) }}</p>
          <p>{{ releasePlanDeployWords(plan).replace(/^d/u, 'D') }}</p>
          <p v-if="plan.inputSources.length > 0" class="text-muted">
            Input: {{ plan.inputSources.map(source => `${source.field} from ${inputSourceWords(source)}`).join('; ') }}
          </p>
          <p v-if="plan.blocked" class="text-warning">Starts nothing: {{ plan.blocked }}</p>
        </div>
        <div class="flex gap-2">
          <UButton v-if="startable" size="sm" color="primary" :variant="startVariant" icon="i-lucide-rocket" label="Start Release" :loading="busy" data-release-start @click="start" />
          <UButton size="sm" color="neutral" variant="ghost" label="Cancel" @click="preview = undefined" />
        </div>
      </div>
      <ul v-if="outcome" class="text-sm" aria-label="Release now started" data-release-outcome>
        <li v-for="plan in outcome.repositories" :key="plan.repoBindingId">
          {{ plan.repository }}:
          <NuxtLink v-if="plan.runId" :to="`/runs/${encodeURIComponent(plan.runId)}`">Run {{ plan.runId }}</NuxtLink>
          <span v-else class="text-warning">started nothing: {{ plan.blocked ?? 'nothing to release' }}</span>
        </li>
      </ul>
    </div>
  </div>
</template>
