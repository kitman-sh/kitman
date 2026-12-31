<script setup lang="ts">
import type { ChoiceExplainResponse, RunShow, StepAttemptList } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { browserFetchJson } from '~/utils/browser-request'
import { queryReadView } from '~/utils/kitman-atoms'
import { elapsed, runFindings, runPipeline, stepLabel } from '~/utils/run-page'
import { runStatus } from '~/utils/run-status'
import { shownAnswer } from '~/utils/plan-review'
import { questionView } from '~/utils/questionnaire'
import { evidenceByStep, neverRanLabel, outputClaims, testsNeverRan } from '~/utils/run-timeline'
import {
  briefView,
  choiceExplanationView,
  firstAttempt,
  routingProvenanceBadges,
  routingProvenanceView,
  stepFacts,
  stepKindLine,
  stepSections,
  type StepSection
} from '~/utils/step-view'

const props = defineProps<{
  /** The Run the Step belongs to: the page's, or one of its Child Runs. */
  readonly runId: string
  readonly nodeId: string
  readonly now: Date
  readonly retryable: boolean
  readonly pending: boolean
  readonly retryError?: string
  /** The attempt, and the Transcript entry in it, a search result opens the Step at. */
  readonly opened?: { readonly attemptId: string; readonly at: number }
}>()

const emit = defineEmits<{ close: []; retry: []; answer: [question: string, value: string] }>()

const config = useRuntimeConfig()

const runUrl = (runId: string, path = '') =>
  `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(runId)}${path}`

function viewOf<A>(query: {
  readonly data: Ref<A | undefined>
  readonly error: Ref<Error | null>
  readonly isFetching: Ref<boolean>
}) {
  return computed(() => queryReadView({ data: query.data.value, error: query.error.value, isFetching: query.isFetching.value }))
}

const overview = useQuery<RunShow>({
  queryKey: computed(() => ['kitman', 'run', props.runId, 'overview']),
  queryFn: ({ signal }) =>
    browserFetchJson<RunShow>('showRun', runUrl(props.runId, '/overview'), { credentials: 'include', signal })
})

const overviewView = viewOf(overview)

const shown = computed(() => overview.data.value)

const node = computed(() => shown.value?.graph.columns.flat().find(candidate => candidate.id === props.nodeId))

const retryVariant = useMainActionVariant(() => node.value?.status === 'failed' && props.retryable)

const status = computed(() => (node.value === undefined ? undefined : runStatus(node.value.status)))

const isAgent = computed(() => node.value?.kind === 'agent')

const chosen = ref(props.opened?.attemptId)

const attempt = computed(() => {
  if (node.value === undefined || shown.value === undefined) return undefined

  return (
    node.value.attempts.find(candidate => candidate.id === chosen.value) ??
    firstAttempt(node.value.attempts, shown.value.display.state)
  )
})

const workspaceId = computed(() => shown.value?.run.workspaceId)

const teamId = computed(() => shown.value?.run.teamId)

const attemptId = computed(() => attempt.value?.id)

const whyModelOpen = ref(false)

const choiceExplainQuery = useQuery<ChoiceExplainResponse>({
  queryKey: computed(() => [
    'kitman',
    'choice-explain',
    workspaceId.value ?? null,
    teamId.value ?? null,
    props.runId,
    attemptId.value ?? null
  ]),
  enabled: computed(
    () => isAgent.value && whyModelOpen.value && workspaceId.value !== undefined && attemptId.value !== undefined
  ),
  retry: false,
  queryFn: ({ signal }) => {
    const id = attemptId.value

    if (id === undefined) throw new Error('No attempt selected')

    return browserFetchJson<ChoiceExplainResponse>(
      'explainChoice',
      `${config.public.kitmanApiBaseUrl}/v1/choices/${encodeURIComponent(id)}/explain`,
      { credentials: 'include', signal }
    )
  }
})

const choiceExplainView = computed(() => {
  const currentAttemptId = attemptId.value
  const raw = choiceExplainQuery.data.value

  const matchesCurrent =
    raw !== undefined &&
    currentAttemptId !== undefined &&
    raw.attemptId === currentAttemptId &&
    raw.runId === props.runId

  return queryReadView({
    data: matchesCurrent ? raw : undefined,
    error: choiceExplainQuery.error.value,
    isFetching: choiceExplainQuery.isFetching.value
  })
})

const choiceContent = computed(() => {
  const view = choiceExplainView.value

  return view.state === 'ready' || view.state === 'stale' ? choiceExplanationView(view.value.explanation) : undefined
})

const attemptChips = computed(() =>
  (node.value?.attempts ?? []).map(option => {
    const shownStatus = runStatus(option.status)

    return {
      value: option.id,
      label: `Attempt ${option.attempt} · ${shownStatus.label}`,
      role: shownStatus.role,
      glyph: shownStatus.glyph
    }
  })
)

const recorded = computed(() =>
  shown.value?.steps.flatMap(step => step.attempts).find(candidate => candidate.id === attempt.value?.id)
)

const claims = computed(() =>
  outputClaims(recorded.value?.output === undefined ? undefined : RuntimeType.toJsonValue(recorded.value.output))
)

const attemptsQuery = useQuery<StepAttemptList>({
  queryKey: computed(() => ['kitman', 'run', props.runId, 'step-attempts']),
  enabled: isAgent,
  queryFn: ({ signal }) =>
    browserFetchJson<StepAttemptList>('listRunStepAttempts', runUrl(props.runId, '/step-attempts'), {
      credentials: 'include',
      signal
    })
})

const attemptsView = viewOf(attemptsQuery)

const brief = computed(() => briefView(attemptsView.value, attempt.value?.id))

const skippedChoices = computed(() => skippedChoiceLines(attemptsView.value, attempt.value?.id))

const routingProvenance = computed(() => routingProvenanceView(attemptsView.value, attempt.value?.id))

const routingBadges = computed(() =>
  routingProvenance.value === undefined ? [] : routingProvenanceBadges(routingProvenance.value)
)

const checks = computed(() => evidenceByStep(shown.value?.evidence ?? []).findLast(group => group.step === node.value?.name))

const question = computed(() => shown.value?.questions.findLast(candidate => candidate.stepKey === node.value?.name))

const child = computed(() => node.value?.child)

const childOverview = useQuery<RunShow>({
  queryKey: computed(() => ['kitman', 'run', child.value?.runId, 'overview']),
  enabled: computed(() => child.value !== undefined),
  queryFn: ({ signal }) =>
    browserFetchJson<RunShow>('showRun', runUrl(child.value?.runId ?? '', '/overview'), { credentials: 'include', signal })
})

const childView = viewOf(childOverview)

const childColumns = computed(() =>
  childOverview.data.value === undefined ? [] : runPipeline(childOverview.data.value.graph, props.now)
)

const childStepCount = computed(() =>
  childColumns.value
    .flatMap(column => [column.nodes, ...column.tickets.map(ticket => ticket.steps)])
    .reduce((count, steps) => count + steps.length, 0)
)

const childFindings = computed(() => runFindings(childOverview.data.value?.findings ?? []))

const sections = computed(() => (node.value === undefined ? [] : stepSections(node.value, { brief: brief.value !== undefined })))

const facts = computed(() =>
  node.value === undefined ? [] : stepFacts(node.value, { revision: recorded.value?.revision ?? checks.value?.revision }, props.now)
)

const toggled = ref<Partial<Record<StepSection | 'findings', boolean>>>({})

const isOpen = (section: StepSection | 'findings') =>
  toggled.value[section] ?? (section === 'output' ? claims.value.length > 0 : section !== 'brief')

const toggle = (section: StepSection | 'findings') => {
  toggled.value = { ...toggled.value, [section]: !isOpen(section) }
}

const title = useTemplateRef<HTMLElement>('title')

watch(
  () => [props.runId, props.nodeId],
  () => {
    chosen.value = undefined
    toggled.value = {}
    whyModelOpen.value = false
  }
)

useFocusOnShow(title, () => node.value?.id)

const severityColor = { blocker: 'error', major: 'warning', minor: 'neutral' } as const

function answer(value: string) {
  if (question.value === undefined || !value.trim()) return
  emit('answer', question.value.id, value.trim())
}

const answered = computed(() => {
  const answer = question.value?.answer

  return answer === undefined || question.value === undefined ? undefined : shownAnswer(question.value, answer.value)
})
</script>

<template>
  <section class="kitman-step-view" aria-labelledby="step-view-title" @keydown.esc.stop="emit('close')">
    <div class="kitman-step-backbar">
      <UButton icon="i-lucide-arrow-left" label="Back to the Run" color="neutral" variant="ghost" size="sm" @click="emit('close')" />
    </div>
    <USkeleton v-if="overviewView.state === 'loading'" class="h-40" aria-label="Loading the Step" />
    <UAlert
      v-else-if="overviewView.state === 'failed'"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Step could not be read"
      :description="overviewView.message"
      :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void overview.refetch() }]"
    />
    <p v-else-if="node === undefined" class="text-sm text-muted">This Step is not in the Run.</p>
    <template v-else>
      <UAlert
        v-if="overviewView.state === 'stale'"
        color="warning"
        variant="soft"
        icon="i-lucide-cloud-off"
        title="Showing the Step as last read"
        :description="overviewView.message"
        :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void overview.refetch() }]"
      />
      <header class="kitman-step-head">
        <div class="kitman-step-top">
          <RunsRunStatusPill v-if="status" :status="status" />
          <UButton icon="i-lucide-x" color="neutral" variant="ghost" size="sm" aria-label="Close Step" @click="emit('close')" />
        </div>
        <h2 id="step-view-title" ref="title" tabindex="-1">{{ stepLabel(node.name) }}</h2>
        <p class="kitman-step-id">{{ node.id }}</p>
        <p class="kitman-step-kind">{{ stepKindLine(node) }}</p>
        <div v-if="(node.status === 'failed' && retryable) || child" class="flex flex-wrap gap-2">
          <UButton v-if="node.status === 'failed' && retryable" label="Retry" icon="i-lucide-rotate-ccw" :variant="retryVariant" :loading="pending" @click="emit('retry')" />
          <UButton
            v-if="child"
            :to="`/runs/${encodeURIComponent(child.runId)}`"
            :label="`Open ${child.loopTitle} Run`"
            icon="i-lucide-arrow-right"
            color="neutral"
            variant="outline"
          />
        </div>
        <UAlert v-if="retryError" color="error" variant="soft" icon="i-lucide-circle-alert" title="Not retried" :description="retryError" role="alert" />
        <dl class="kitman-step-facts">
          <template v-for="fact in facts" :key="fact.label">
            <dt>{{ fact.label }}</dt>
            <dd :class="{ 'font-mono': fact.label === 'Revision' }"><CommonTimestamp v-if="'at' in fact" :at="fact.at" /><template v-else>{{ fact.value }}</template></dd>
          </template>
        </dl>
        <div v-if="routingBadges.length > 0" class="mt-2 flex flex-wrap gap-1.5" aria-label="Routing provenance">
          <UBadge
            v-for="badge in routingBadges"
            :key="badge.label"
            :color="badge.color"
            variant="subtle"
            size="xs"
            :label="badge.label"
            :title="badge.title"
          />
        </div>
      </header>

      <div v-if="node.attempts.length > 1">
        <CommonFilterChips
          v-if="attempt"
          :model-value="attempt.id"
          label="Attempts"
          visible-label
          :items="attemptChips"
          @update:model-value="id => (chosen = id)"
        >
          <template #label="{ item }">
            <span :class="['kitman-filter-chip-status', `kitman-status-${item.role}`]"><RunsRunStatusGlyph :glyph="item.glyph" /></span>
            {{ item.label }}
          </template>
        </CommonFilterChips>
        <p v-if="attempt?.failureSummary" class="mt-2 text-sm text-muted">{{ attempt.failureSummary }}</p>
      </div>
      <p v-else-if="attempt?.failureSummary" class="text-sm text-muted">{{ attempt.failureSummary }}</p>

      <RunsRunStepSection
        v-if="isAgent && attempt"
        id="step-why-this-model"
        title="Why this model"
        :aside="`Attempt ${attempt.attempt}`"
        :open="whyModelOpen"
        @toggle="whyModelOpen = !whyModelOpen"
      >
        <template v-if="whyModelOpen">
          <USkeleton v-if="choiceExplainView.state === 'loading'" class="h-16" aria-label="Loading why this model was chosen" />
          <UAlert
            v-else-if="choiceExplainView.state === 'failed'"
            color="error"
            variant="soft"
            icon="i-lucide-circle-alert"
            title="Could not load why this model was chosen"
            :description="choiceExplainView.message"
            :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void choiceExplainQuery.refetch() }]"
          />
          <template v-else-if="choiceContent">
            <UAlert
              v-if="choiceExplainView.state === 'stale'"
              color="warning"
              variant="soft"
              icon="i-lucide-cloud-off"
              title="Showing why this model was chosen as last read"
              :description="choiceExplainView.message"
              :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void choiceExplainQuery.refetch() }]"
            />
            <p v-if="choiceContent.state === 'no_record'" class="text-sm text-muted">{{ choiceContent.note }}</p>
            <div v-else-if="choiceContent.sections.length > 0" class="kitman-step-choice-sections">
              <section
                v-for="(explanationSection, index) in choiceContent.sections"
                :key="`${explanationSection.kind}-${index}`"
                class="kitman-step-choice-section"
                :data-choice-section="explanationSection.kind"
              >
                <h4 class="kitman-step-choice-title">{{ explanationSection.title }}</h4>
                <ul class="kitman-step-choice-items">
                  <li v-for="(item, itemIndex) in explanationSection.items" :key="`${itemIndex}-${item.label}`">
                    <span class="font-medium text-highlighted">{{ item.label }}</span>
                    <span v-if="item.detail" class="text-xs text-muted">{{ item.detail }}</span>
                  </li>
                </ul>
              </section>
            </div>
            <p v-else class="text-sm text-muted">No explanation details were recorded.</p>
          </template>
        </template>
      </RunsRunStepSection>

      <template v-for="section in sections" :key="section">
        <div v-if="section === 'question' && question" :class="['kitman-run-banner', `kitman-status-${status?.role}`]">
          <RunsRunStatusGlyph v-if="status" :glyph="status.glyph" />
          <div class="kitman-run-banner-copy">
            <strong>{{ question.stepKey }} asks</strong>
            <QuestionsQuestionForm
              v-if="question.status === 'open' && answered === undefined"
              :key="question.id"
              :view="questionView(question)"
              :pending="pending"
              @answer="answer"
            />
            <template v-else>
              <QuestionsPromptMarkdown :text="question.prompt" />
              <QuestionsSplitProposal v-if="question.split" :split="question.split" />
              <p v-if="answered !== undefined"><strong>Answered:</strong> {{ answered }}</p>
              <p v-if="question.networkHostProposal" data-network-host-proposal>
                Proposed for this repository by
                <NuxtLink
                  v-if="question.networkHostProposal.changeRequest"
                  class="text-link hover:underline"
                  :to="question.networkHostProposal.changeRequest.url"
                  external
                >a ChangeRequest</NuxtLink>
                <NuxtLink v-else class="text-link hover:underline" :to="`/runs/${encodeURIComponent(question.networkHostProposal.runId)}`">another Run</NuxtLink>.
              </p>
            </template>
          </div>
        </div>

        <RunsRunStepFiles
          v-else-if="section === 'files' && shown"
          :run-id="runId"
          :workspace-id="shown.run.workspaceId"
          :team-id="shown.run.teamId"
          :step="node.name"
          :attempt-id="node.kind === 'agent' ? attempt?.id : undefined"
          :open="isOpen('files')"
          @toggle="toggle('files')"
        />

        <RunsRunStepSection
          v-else-if="section === 'progress'"
          id="step-transcript"
          title="Transcript"
          :aside="node.status === 'running' ? 'Live · kept' : 'Kept with the Run'"
          :open="isOpen('progress')"
          @toggle="toggle('progress')"
        >
          <p v-if="attempt === undefined" class="text-sm text-muted">Nothing yet: no Runner has claimed this Step.</p>
          <RunsRunTranscript
            v-else-if="shown"
            :run-id="runId"
            :step-attempt-id="attempt.id"
            :step-name="node.name"
            :agent-id="node.agent?.id"
            :workspace-id="shown.run.workspaceId"
            :team-id="shown.run.teamId"
            :live="node.status === 'running'"
            :at="attempt.id === opened?.attemptId ? opened.at : undefined"
            from-start
          />
        </RunsRunStepSection>

        <RunsRunStepSection
          v-else-if="section === 'output'"
          id="step-output"
          title="Output"
          :aside="claims.length ? 'Claims, not evidence' : 'Not submitted'"
          :open="isOpen('output')"
          @toggle="toggle('output')"
        >
          <dl v-if="claims.length" class="kitman-step-claims" aria-label="Claims">
            <div v-for="claim in claims" :key="claim.field">
              <UBadge color="warning" variant="subtle" size="sm" label="Claim" />
              <dt>{{ claim.field }}</dt>
              <dd>{{ claim.value }}</dd>
            </div>
          </dl>
          <p v-else class="text-sm text-muted">The agent has not submitted its Output.</p>
        </RunsRunStepSection>

        <RunsRunStepSection
          v-else-if="section === 'checks'"
          id="step-checks"
          title="Checks"
          :aside="checks ? `${checks.checks.filter(check => check.status === 'passed').length} of ${checks.checks.length} passed${checks.neverRan > 0 ? `, ${neverRanLabel(checks.neverRan)}` : ''}` : undefined"
          :open="isOpen('checks')"
          @toggle="toggle('checks')"
        >
          <ul v-if="checks" class="kitman-step-checks">
            <li v-for="check in checks.checks" :key="check.id">
              <div class="kitman-step-check">
                <span :class="`kitman-status-${runStatus(check.status === 'passed' ? 'succeeded' : 'failed').role}`">
                  <RunsRunStatusGlyph :glyph="check.status === 'passed' ? 'check' : 'cross'" />
                </span>
                <span class="font-semibold">{{ check.name }}</span>
                <span class="sr-only">{{ check.status }}</span>
                <UBadge v-if="check.preExisting" color="neutral" variant="outline" size="sm" label="Pre-existing" />
                <code class="text-xs text-muted">{{ check.command }}</code>
                <UBadge
                  v-if="testsNeverRan(check).length > 0"
                  color="warning"
                  variant="subtle"
                  size="sm"
                  :label="neverRanLabel(testsNeverRan(check).length)"
                />
                <span class="kitman-step-check-duration">{{ elapsed(check.durationMs) }}</span>
              </div>
              <div v-if="check.failedTests">
                <p class="text-xs text-muted">Failed tests</p>
                <ul class="mt-1 space-y-1 break-all font-mono text-xs">
                  <li v-for="test in check.failedTests" :key="test">{{ test }}</li>
                </ul>
              </div>
              <details v-if="testsNeverRan(check).length > 0">
                <summary class="cursor-pointer text-xs text-muted">Not verified: skipped, so passing says nothing about them</summary>
                <ul class="mt-1 space-y-1 break-all font-mono text-xs">
                  <li v-for="test in testsNeverRan(check)" :key="test">{{ test }}</li>
                </ul>
              </details>
              <pre
                v-if="check.outputTail && check.status === 'failed'"
                class="kitman-step-tail"
                tabindex="0"
                role="region"
                :aria-label="`Output tail of ${check.name}`"
              >{{ check.outputTail }}</pre>
              <details v-else-if="check.outputTail">
                <summary class="cursor-pointer text-xs text-muted">Output tail</summary>
                <pre class="kitman-step-tail" tabindex="0" role="region" :aria-label="`Output tail of ${check.name}`">{{ check.outputTail }}</pre>
              </details>
            </li>
          </ul>
          <p v-else class="text-sm text-muted">No check has reported yet.</p>
        </RunsRunStepSection>

        <template v-else-if="section === 'child' && child">
          <RunsRunStepSection
            id="step-child"
            title="Its Steps"
            :aside="String(childStepCount)"
            :open="isOpen('child')"
            @toggle="toggle('child')"
          >
            <USkeleton v-if="childView.state === 'loading'" class="h-12" aria-label="Loading the Child Run’s Steps" />
            <UAlert
              v-else-if="childView.state === 'failed'"
              color="error"
              variant="soft"
              icon="i-lucide-circle-alert"
              title="The Child Run’s Steps could not be read"
              :description="childView.message"
              :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void childOverview.refetch() }]"
            />
            <template v-else>
              <UAlert
                v-if="childView.state === 'stale'"
                color="warning"
                variant="soft"
                icon="i-lucide-cloud-off"
                title="Showing its Steps as last read"
                :description="childView.message"
                :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void childOverview.refetch() }]"
              />
              <ol v-if="childColumns.length" class="kitman-step-child">
                <template v-for="column in childColumns" :key="column.key">
                  <RunsRunStepRow v-for="view in column.nodes" :key="view.node.id" :view="view" />
                  <li v-if="column.tickets.length" class="kitman-step-child-wave">
                    <span class="text-xs text-muted">{{ column.label }}</span>
                    <ol :aria-label="column.label">
                      <li
                        v-for="ticket in column.tickets"
                        :key="ticket.ticket.key"
                        :class="`kitman-status-${ticket.status.role}`"
                      >
                        <RunsRunStatusGlyph :glyph="ticket.status.glyph" />
                        <span>{{ ticket.ticket.key }} {{ ticket.ticket.title }}</span>
                        <span class="text-xs text-muted">{{ ticket.meta }}</span>
                        <ol v-if="ticket.steps.length" :aria-label="`${ticket.ticket.key} Steps`">
                          <RunsRunStepRow v-for="step in ticket.steps" :key="step.node.id" :view="step" />
                        </ol>
                      </li>
                    </ol>
                  </li>
                </template>
              </ol>
              <p v-else class="text-sm text-muted">No Steps yet.</p>
            </template>
          </RunsRunStepSection>
          <RunsRunStepSection
            v-if="childFindings.length"
            id="step-child-findings"
            title="Findings"
            :aside="String(childFindings.length)"
            :open="isOpen('findings')"
            @toggle="toggle('findings')"
          >
            <ul class="kitman-run-findings">
              <li v-for="finding in childFindings" :key="finding.key">
                <UBadge :color="finding.outOfScope ? 'neutral' : severityColor[finding.severity]" variant="subtle" :label="finding.outOfScope ? `${finding.severity}, out of scope` : finding.severity" />
                <span class="text-highlighted">{{ finding.detail }}</span>
                <span class="kitman-run-finding-where"><code>{{ finding.where }}</code><span v-if="finding.seats.length">{{ finding.seats.join(', ') }}</span></span>
              </li>
            </ul>
          </RunsRunStepSection>
        </template>

        <RunsRunStepSection
          v-else-if="section === 'brief'"
          id="step-brief"
          title="Brief"
          aside="What the agent was told"
          :open="isOpen('brief')"
          @toggle="toggle('brief')"
        >
          <UAlert
            v-if="brief?.state === 'failed'"
            color="error"
            variant="soft"
            icon="i-lucide-circle-alert"
            title="The Brief could not be read"
            :description="brief.message"
            :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void attemptsQuery.refetch() }]"
          />
          <template v-else-if="brief?.state === 'ready' || brief?.state === 'stale'">
            <UAlert
              v-if="brief.state === 'stale'"
              color="warning"
              variant="soft"
              icon="i-lucide-cloud-off"
              title="Showing the Brief as last read"
              :description="brief.message"
              :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void attemptsQuery.refetch() }]"
            />
            <MarkdownText :text="brief.value.prompt" class="text-sm" />
            <p class="text-xs text-muted">{{ [brief.value.harness, brief.value.model, brief.value.effort].filter(Boolean).join(' · ') }}</p>
            <p v-for="line in skippedChoices" :key="line" class="text-xs text-muted">{{ line }}</p>
          </template>
        </RunsRunStepSection>

        <RunsRunSteerBox
          v-else-if="section === 'steer'"
          :run-id="runId"
          :step-attempt-id="attempt?.id"
          :step-name="node.name"
          :agent-id="node.agent?.id"
        />
      </template>
    </template>
  </section>
</template>
