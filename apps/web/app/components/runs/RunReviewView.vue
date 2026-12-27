<script setup lang="ts">
import type {
  ChangeRequest,
  ChangeRequestFiles,
  RunChangesRequested,
  RunShow,
  RunSteerSent,
  Task
} from '@kitman/core'
import { runMiniGraph } from '@kitman/core/run-graph'
import { browserFetchJson, refusedForBlockers } from '~/utils/browser-request'
import { reviewView, trustGlyphs } from '~/utils/review-page'
import { runStatus } from '~/utils/run-status'

const props = defineProps<{ readonly runId: string }>()

const config = useRuntimeConfig()

const api = (path: string) => `${config.public.kitmanApiBaseUrl}/v1${path}`

const read = <A,>(operation: string, path: string, signal: AbortSignal) =>
  browserFetchJson<A>(operation, api(path), { credentials: 'include', signal })

const refetchInTurn = useRefetchInTurn()

const showQuery = useQuery<RunShow>({
  queryKey: computed(() => ['kitman', 'run', props.runId, 'overview']),
  enabled: useHydratedQueryEnabled(() => props.runId.length > 0),
  queryFn: ({ signal }) => read<RunShow>('showRun', `/runs/${encodeURIComponent(props.runId)}/overview`, signal)
})

const shown = computed(() => showQuery.data.value)

provideMainAction(() => view.value?.actions.merge !== undefined)

const taskId = computed(() => shown.value?.run.taskId)

const teamId = computed(() => shown.value?.run.teamId)

const changeRequestId = computed(() => shown.value?.header.changeRequest?.id)

const taskQuery = useQuery<Task>({
  queryKey: computed(() => ['kitman', 'task', taskId.value]),
  enabled: useHydratedQueryEnabled(() => taskId.value !== undefined),
  queryFn: ({ signal }) => read<Task>('getTask', `/tasks/${encodeURIComponent(taskId.value ?? '')}`, signal)
})

const teamQuery = useQuery<{ readonly name: string }>({
  queryKey: computed(() => ['kitman', 'team', teamId.value]),
  enabled: useHydratedQueryEnabled(() => teamId.value !== undefined),
  queryFn: ({ signal }) =>
    read(
      'getTeam',
      `/workspaces/${encodeURIComponent(shown.value?.run.workspaceId ?? '')}/teams/${encodeURIComponent(teamId.value ?? '')}`,
      signal
    )
})

const changeRequestQuery = useQuery<ChangeRequest>({
  queryKey: computed(() => ['kitman', 'change-request', changeRequestId.value]),
  enabled: useHydratedQueryEnabled(() => changeRequestId.value !== undefined),
  queryFn: ({ signal }) =>
    read<ChangeRequest>('getChangeRequest', `/change-requests/${encodeURIComponent(changeRequestId.value ?? '')}`, signal)
})

const filesQuery = useQuery<ChangeRequestFiles>({
  queryKey: computed(() => ['kitman', 'change-request', changeRequestId.value, 'files']),
  enabled: useHydratedQueryEnabled(() => changeRequestId.value !== undefined),
  retry: false,
  queryFn: ({ signal }) =>
    read<ChangeRequestFiles>(
      'listChangeRequestFiles',
      `/change-requests/${encodeURIComponent(changeRequestId.value ?? '')}/files`,
      signal
    )
})

const view = computed(() =>
  shown.value === undefined
    ? undefined
    : reviewView({
        shown: shown.value,
        ...(taskQuery.data.value === undefined ? undefined : { task: taskQuery.data.value }),
        ...(changeRequestQuery.data.value === undefined ? undefined : { changeRequest: changeRequestQuery.data.value }),
        ...(filesQuery.data.value === undefined ? undefined : { files: filesQuery.data.value })
      })
)

const status = computed(() => runStatus(shown.value?.display.state ?? 'queued'))

const mini = computed(() => (shown.value === undefined ? [] : runMiniGraph(shown.value.graph)))

/** The last agent Step, whose pane holds the Transcript. */
const transcriptStep = computed(() =>
  shown.value?.graph.columns
    .flat()
    .findLast(node => node.kind === 'agent')
)

useRunLiveRefresh({
  workspaceId: computed(() => shown.value?.run.workspaceId ?? ''),
  teamId,
  runIds: computed(() => [props.runId]),
  refresh: () => {
    void refetchInTurn({ queryKey: ['kitman', 'run', props.runId, 'overview'] })
    void refetchInTurn({ queryKey: ['kitman', 'change-request', changeRequestId.value], exact: true })
    void refetchInTurn({ queryKey: ['kitman', 'change-request', changeRequestId.value, 'review-comments'] })
  }
})

const severityColor = { blocker: 'error', major: 'warning', minor: 'neutral' } as const

const requesting = ref(false)

const changes = ref('')

const ask = ref('')

const pending = ref(false)

const announced = ref<{ readonly text: string; readonly to?: string }>()

const failed = ref('')

const blocked = ref(false)

const changesField = useTemplateRef<{ textareaRef?: HTMLTextAreaElement }>('changesField')

const post = <A,>(operation: string, path: string, body: Record<string, string | boolean>) =>
  browserFetchJson<A>(operation, api(path), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })

async function act(request: () => Promise<void>) {
  if (pending.value) return
  pending.value = true
  failed.value = ''
  blocked.value = false

  try {
    await request()
  } catch (error) {
    failed.value = error instanceof Error ? error.message : 'That did not go through. Try again.'
  } finally {
    pending.value = false
  }
}

async function openChanges() {
  requesting.value = true
  announced.value = undefined
  await nextTick()
  changesField.value?.textareaRef?.focus()
}

function sendChanges(overrideBlockers = false) {
  const text = changes.value.trim()

  if (!text) return

  return act(async () => {
    const sent = await post<RunChangesRequested>('requestRunChanges', `/runs/${encodeURIComponent(props.runId)}/request-changes`, {
      text,
      ...(overrideBlockers ? { overrideBlockers } : undefined)
    }).catch(error => {
      blocked.value = refusedForBlockers(error)

      throw error
    })

    requesting.value = false
    changes.value = ''
    announced.value = {
      text: `Sent. ${shown.value?.header.loopTitle ?? 'The Loop'} started its next Run from your review.`,
      to: `/runs/${encodeURIComponent(sent.next.run.id)}`
    }
  })
}

function askAgent() {
  const text = ask.value.trim()

  if (!text) return

  return act(async () => {
    const sent = await post<RunSteerSent>('steerRun', `/runs/${encodeURIComponent(props.runId)}/steer`, {
      text,
      idempotencyKey: crypto.randomUUID()
    })

    ask.value = ''
    announced.value = {
      text: sent.target === 'session' ? 'Sent to the agent working now.' : 'Queued for the agent’s next Step.'
    }
  })
}
</script>

<template>
  <div v-if="showQuery.isPending.value" class="space-y-3" aria-busy="true" aria-label="Loading the review">
    <USkeleton class="h-24" />
    <USkeleton class="h-64" />
  </div>
  <UAlert
    v-else-if="showQuery.isError.value"
    color="error"
    variant="soft"
    icon="i-lucide-circle-alert"
    title="The review is unavailable"
    :description="showQuery.error.value?.message"
  >
    <template #actions><UButton label="Retry" color="error" variant="outline" @click="showQuery.refetch()" /></template>
  </UAlert>
  <div v-else-if="shown && view" class="kitman-review-page">
    <header class="kitman-run-head">
      <p class="kitman-review-context">
        <span v-if="view.header.taskKey" class="font-semibold">{{ view.header.taskKey }}</span>
        <span><UIcon name="i-lucide-bot" aria-hidden="true" /> {{ view.header.agent }}</span>
        <span v-if="teamQuery.data.value"><UIcon name="i-lucide-folder-git-2" aria-hidden="true" /> {{ teamQuery.data.value.name }}</span>
      </p>
      <div class="kitman-run-titlerow">
        <h1>{{ view.header.title }}</h1>
        <div class="kitman-run-actions">
          <RunsRunStatusPill v-if="!view.merged" :status="status" />
          <span v-else :class="['kitman-status-pill', 'kitman-status-done']"><RunsRunStatusGlyph glyph="check" />Merged</span>
          <UButton
            v-if="view.actions.requestChanges && !requesting"
            label="Request changes"
            icon="i-lucide-message-square"
            color="neutral"
            variant="outline"
            @click="openChanges"
          />
          <UButton
            v-if="view.actions.merge"
            :to="view.actions.merge.href"
            target="_blank"
            rel="noopener"
            icon="i-lucide-external-link"
            :aria-label="`${view.actions.merge.label}. ${view.actions.merge.description} in a new tab.`"
            :label="view.actions.merge.label"
          />
        </div>
      </div>
      <p v-if="view.header.taskTitle" class="text-sm text-muted">{{ view.header.taskTitle }}</p>
    </header>

    <div role="status" aria-live="polite">
      <UAlert v-if="announced" color="success" variant="soft" icon="i-lucide-send" :title="announced.text">
        <template v-if="announced.to" #actions><UButton :to="announced.to" label="Open the new Run" color="success" variant="outline" size="sm" /></template>
      </UAlert>
    </div>
    <UAlert
      v-if="failed"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="Not sent"
      :description="failed"
      role="alert"
      :actions="blocked ? [{ label: 'Start anyway', color: 'neutral', variant: 'outline', onClick: () => sendChanges(true) }] : []"
    />

    <div v-if="view.merged" class="kitman-review-banner kitman-status-done" role="status">
      <CommonKitman class="kitman-review-dog wag" />
      <RunsRunStatusGlyph glyph="check" />
      <p><strong>Merged on the forge.</strong> Kitman saw the ChangeRequest merge and moves the Task on from here.</p>
    </div>

    <form v-if="requesting" class="kitman-review-card kitman-review-form" @submit.prevent="sendChanges()">
      <label for="review-changes" class="font-semibold text-highlighted">What should change?</label>
      <UTextarea
        id="review-changes"
        ref="changesField"
        v-model="changes"
        :rows="4"
        autoresize
        aria-describedby="review-changes-help"
        placeholder="e.g. Show given-up deliveries on the Task timeline, not only in the log."
      />
      <div class="kitman-review-form-row">
        <p id="review-changes-help" class="text-sm text-muted">
          Recorded as your review of the ChangeRequest. {{ shown.header.loopTitle }} starts its next Run on the Task from it.
        </p>
        <UButton label="Cancel" color="neutral" variant="ghost" @click="requesting = false" />
        <UButton type="submit" label="Send to the agent" icon="i-lucide-send" variant="soft" :loading="pending" :disabled="!changes.trim()" :title="!changes.trim() ? 'Say what should change first' : undefined" />
      </div>
    </form>

    <div class="kitman-review-grid">
      <div class="kitman-review-main">
        <section class="kitman-review-section" aria-labelledby="review-said">
          <h2 id="review-said">What the agent says it did <span class="kitman-review-claims-tag">claims</span></h2>
          <div class="kitman-review-card">
            <p v-for="summary in view.said.summaries" :key="summary">{{ summary }}</p>
            <ul v-if="view.said.claims.length" class="kitman-review-claims">
              <li v-for="claim in view.said.claims" :key="claim">{{ claim }}</li>
            </ul>
            <p v-if="!view.said.summaries.length && !view.said.claims.length" class="text-sm text-muted">The agent's Output says nothing yet.</p>
          </div>
        </section>

        <section v-if="view.gaps.length" class="kitman-review-section" aria-labelledby="review-gaps">
          <h2 id="review-gaps">Open</h2>
          <ul class="kitman-run-findings">
            <li v-for="gap in view.gaps" :key="gap">
              <UBadge color="warning" variant="subtle" label="open" />
              <span class="text-highlighted">{{ gap }}</span>
            </li>
          </ul>
        </section>

        <section class="kitman-review-section" aria-labelledby="review-files">
          <h2 id="review-files">
            Files changed <span v-if="view.files.kind === 'listed'" class="text-muted">{{ view.files.files.length }}{{ view.files.more ? '+' : '' }}</span>
          </h2>
          <RunsChangeRequestDiff v-if="changeRequestId" :change-request-id="changeRequestId" @submitted="showQuery.refetch()" />
          <p v-else class="text-sm text-muted">The agent has opened no ChangeRequest yet.</p>
        </section>

        <section class="kitman-review-section" aria-labelledby="review-findings">
          <h2 id="review-findings">Findings</h2>
          <ul v-if="view.findings.length" class="kitman-run-findings">
            <li v-for="finding in view.findings" :key="finding.key">
              <UBadge :color="finding.outOfScope ? 'neutral' : severityColor[finding.severity]" variant="subtle" :label="finding.outOfScope ? `${finding.severity}, out of scope` : finding.severity" />
              <span class="text-highlighted">{{ finding.detail }}</span>
              <span class="kitman-run-finding-where"><code>{{ finding.where }}</code><span v-if="finding.seats.length">{{ finding.seats.join(', ') }}</span></span>
            </li>
          </ul>
          <p v-else class="text-sm text-muted">No reviewer raised a finding.</p>
        </section>

        <section class="kitman-review-section" aria-labelledby="review-history">
          <h2 id="review-history">How it got here</h2>
          <div class="kitman-review-history">
            <RunsRunMiniGraph :states="mini" />
            <UButton :to="`/runs/${encodeURIComponent(runId)}`" label="Open the Run" icon="i-lucide-workflow" color="neutral" variant="ghost" size="sm" />
            <UButton
              v-if="transcriptStep"
              :to="`/runs/${encodeURIComponent(runId)}?step=${encodeURIComponent(transcriptStep.id)}`"
              label="Read the Transcript"
              icon="i-lucide-terminal"
              color="neutral"
              variant="ghost"
              size="sm"
            />
          </div>
        </section>
      </div>

      <aside class="kitman-review-aside">
        <section class="kitman-review-card kitman-review-trust" role="region" aria-labelledby="review-trust">
          <h2 id="review-trust">Why you can trust this</h2>
          <ul>
            <li v-for="row in view.trust.rows" :key="row.kind" :class="`kitman-status-${trustGlyphs[row.status].role}`">
              <RunsRunStatusGlyph :glyph="trustGlyphs[row.status].glyph" />
              <div>
                <p><strong>{{ row.label }}</strong> · <span class="kitman-review-word">{{ row.word }}</span></p>
                <p class="text-sm text-muted">{{ row.detail }}</p>
              </div>
              <span class="kitman-review-source">{{ row.source }}</span>
            </li>
          </ul>
        </section>

        <section v-if="view.actions.ask" class="kitman-review-card" aria-labelledby="review-ask">
          <h2 id="review-ask">Ask the agent</h2>
          <form class="kitman-review-ask" @submit.prevent="askAgent">
            <label for="review-ask-input" class="sr-only">Ask the {{ view.header.agent }}</label>
            <UInput id="review-ask-input" v-model="ask" class="grow" placeholder="e.g. Why per delivery and not per endpoint?" />
            <UButton type="submit" icon="i-lucide-send" aria-label="Send to the agent" variant="soft" :loading="pending" :disabled="!ask.trim()" :title="!ask.trim() ? 'Write your question first' : undefined" />
          </form>
          <p class="text-sm text-muted">Steers the Run while it works. The agent reads it in its session, or in its next Step.</p>
        </section>
      </aside>
    </div>
  </div>
</template>
