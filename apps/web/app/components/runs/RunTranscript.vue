<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { TranscriptPage } from '@kitman/core'
import { formatKitmanDate, formatKitmanExactDate } from '~~/shared/types/date-format'
import { browserFetchJson } from '~/utils/browser-request'
import { readValue, readView } from '~/utils/kitman-atoms'
import { teamsAtom } from '~/utils/team-atoms'
import { useMarkdownRendered } from '~/composables/use-markdown-rendered'
import { liveFetchAfter, scrolled, transcriptRefusal, transcriptRows } from '~/utils/transcript'

const props = defineProps<{
  readonly runId: string
  readonly stepAttemptId: string
  readonly stepName: string
  readonly agentId?: string
  readonly workspaceId: string
  readonly teamId?: string
  /** Whether the agent is working now, so new entries keep arriving. */
  readonly live: boolean
  /** The entry to open at instead of the newest, as a search result links it. */
  readonly at?: number
  /** Opens at the first entry instead of the newest. */
  readonly fromStart?: boolean
}>()

const config = useRuntimeConfig()

const pageSize = 50

const shown = () => ({ runId: props.runId, stepAttemptId: props.stepAttemptId, at: props.at, fromStart: props.fromStart })

const { model, previous, later, loading, loadingOlder, failure, ...pages } = useTranscriptPages({
  shown,
  read: (attempt, query) =>
    browserFetchJson<TranscriptPage>(
      'readTranscript',
      `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(attempt.runId)}/step-attempts/${encodeURIComponent(attempt.stepAttemptId)}/transcript?${new URLSearchParams(
        Object.entries({ ...query, limit: pageSize }).map(([key, value]) => [key, String(value)])
      )}`,
      { credentials: 'include' }
    ),
  appended: () => {
    if (model.value.following) void toNewest()
  }
})

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const repository = computed(
  () => readValue(readView(teams.value))?.items.find(team => team.id === props.teamId)?.name
)

const refusal = computed(() => transcriptRefusal(failure.value, repository.value))

const rows = computed(() => transcriptRows(model.value.entries))

const openedKey = computed(() => (props.at === undefined ? undefined : rows.value.findLast(row => row.key <= (props.at ?? 0))?.key))

const rowId = (key: number) => `transcript-${props.stepAttemptId}-${key}`

const log = useTemplateRef<HTMLElement>('log')

const expanded = ref(new Set<number>())

const toggleTool = (key: number) => {
  const next = new Set(expanded.value)

  if (!next.delete(key)) next.add(key)
  expanded.value = next
}

const rendered = useMarkdownRendered()

async function toNewest() {
  await rendered()

  if (log.value) log.value.scrollTop = log.value.scrollHeight
}

async function toStart() {
  await rendered()

  if (log.value === null) return
  log.value.scrollTop = 0
  model.value = scrolled(model.value, atNewest(log.value))
}

/** Whether the newest entry is in sight, with nothing newer left to read. */
const atNewest = (element: HTMLElement) =>
  later.value === undefined && element.scrollHeight - element.scrollTop - element.clientHeight < 24

async function loadNewest() {
  expanded.value = new Set()

  if (!(await pages.loadNewest())) return

  if (openedKey.value === undefined) {
    if (props.fromStart) await toStart()
    else await toNewest()
  } else {
    const opened = openedKey.value
    await rendered()
    document.getElementById(rowId(opened))?.scrollIntoView({ block: 'center' })
  }
}

async function loadOlder() {
  const element = log.value

  if (element === null) return
  const fromBottom = element.scrollHeight - element.scrollTop

  if (!(await pages.loadOlder())) return
  await rendered()
  element.scrollTop = element.scrollHeight - fromBottom
}

onMounted(loadNewest)

watch(() => [props.runId, props.stepAttemptId, props.at, props.fromStart], loadNewest)

useRunScopeLive({
  workspaceId: computed(() => (props.live ? props.workspaceId : '')),
  teamId: computed(() => props.teamId),
  changed: event => liveFetchAfter(model.value, event, shown()) !== undefined,
  refresh: () => void pages.loadNewer()
})

function onScroll() {
  const element = log.value

  if (element === null) return

  const following = atNewest(element)

  if (following !== model.value.following) model.value = scrolled(model.value, following)

  if (element.scrollTop < 48) void loadOlder()

  if (element.scrollHeight - element.scrollTop - element.clientHeight < 240) void loadLater()
}

async function loadLater() {
  if (!(await pages.loadLater())) return
  await rendered()

  if (log.value) model.value = scrolled(model.value, atNewest(log.value))
}

async function jump() {
  if (!(await pages.loadLatest())) return
  await toNewest()
}

const fileVerb = { read: 'Read', changed: 'Changed' } as const

</script>

<template>
  <div class="kitman-transcript">
    <USkeleton v-if="loading" class="h-24" aria-label="Loading the Transcript" />
    <div v-else-if="refusal" class="kitman-transcript-refusal" role="note">
      <UIcon name="i-lucide-lock" class="size-4 shrink-0" aria-hidden="true" />
      <p>{{ refusal }}</p>
    </div>
    <UAlert
      v-else-if="failure"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The Transcript could not be read"
      :description="failure.message"
      :actions="[{ label: 'Retry', color: 'neutral', variant: 'outline', onClick: () => void loadNewest() }]"
    />
    <template v-else>
      <div
        ref="log"
        class="kitman-transcript-log"
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        :aria-busy="loadingOlder"
        :aria-label="`Transcript of ${stepName}`"
        tabindex="0"
        @scroll.passive="onScroll"
      >
        <p v-if="previous !== undefined" class="kitman-transcript-older">
          {{ loadingOlder ? 'Loading older entries…' : 'Scroll up for older entries' }}
        </p>
        <p v-if="rows.length === 0" class="text-sm text-muted">
          {{ live ? 'The agent has not recorded anything yet.' : 'This Step recorded no Transcript.' }}
        </p>
        <div
          v-for="row in rows"
          :id="rowId(row.key)"
          :key="row.key"
          class="kitman-transcript-entry"
          :class="{ 'kitman-transcript-entry-opened': row.key === openedKey }"
          :aria-current="row.key === openedKey ? 'true' : undefined"
        >
          <time :datetime="row.at" :title="formatKitmanExactDate(row.at)">{{ formatKitmanDate(row.at, 'time') }}</time>
          <div class="kitman-transcript-body">
            <div v-if="row.kind === 'message'">
              <p v-if="row.role === 'user'" class="font-semibold">Prompt</p>
              <MarkdownText :text="row.text" />
            </div>
            <template v-else-if="row.kind === 'tool'">
              <button
                type="button"
                class="kitman-transcript-toggle"
                :aria-expanded="expanded.has(row.key)"
                :aria-controls="`transcript-tool-${stepAttemptId}-${row.key}`"
                @click="toggleTool(row.key)"
              >
                <UIcon name="i-lucide-chevron-right" class="kitman-transcript-chevron" aria-hidden="true" />
                <strong>{{ row.name }}</strong>
                <code>{{ row.summary }}</code>
                <span v-if="row.result === undefined" class="kitman-transcript-meta">running</span>
                <span v-else-if="row.result.isError" class="kitman-transcript-meta text-error">failed</span>
              </button>
              <div v-if="expanded.has(row.key)" :id="`transcript-tool-${stepAttemptId}-${row.key}`" class="kitman-transcript-detail">
                <pre>{{ row.detail }}</pre>
                <pre v-if="row.result" :class="{ 'text-error': row.result.isError }">{{ row.result.output }}</pre>
              </div>
            </template>
            <pre v-else-if="row.kind === 'output'" :class="{ 'text-error': row.isError }">{{ row.output }}</pre>
            <p v-else-if="row.kind === 'file'">
              <strong>{{ fileVerb[row.change] }}</strong> <code>{{ row.path }}</code>
            </p>
            <div v-else-if="row.kind === 'question'" class="kitman-transcript-question">
              <p><strong>Asked:</strong> {{ row.text }}</p>
              <p v-if="row.answer !== undefined"><strong>Answered:</strong> {{ row.answer }}</p>
            </div>
            <p v-else-if="row.kind === 'answer'"><strong>Answered:</strong> {{ row.text }}</p>
            <p v-else-if="row.kind === 'steer'" class="kitman-transcript-steer">
              <UIcon name="i-lucide-send" class="size-3.5" aria-hidden="true" />
              <span><strong>Steer:</strong> {{ row.text }}</span>
            </p>
            <p v-else-if="row.kind === 'secret_refused'" class="kitman-transcript-steer text-error">
              <UIcon name="i-lucide-shield-x" class="size-3.5" aria-hidden="true" />
              <span><strong>Refused {{ row.reference ?? 'a tunnel' }}</strong> for {{ row.host }}: {{ row.reason }}</span>
            </p>
            <p v-else-if="row.kind === 'command_out_of_memory'" class="kitman-transcript-steer text-error">
              <UIcon name="i-lucide-memory-stick" class="size-3.5" aria-hidden="true" />
              <span>{{ row.text }}</span>
            </p>
            <p
              v-else-if="
                row.kind === 'network_host_refused' ||
                row.kind === 'no_web_search' ||
                row.kind === 'private_hosts_ignored' ||
                row.kind === 'open_network_ignored' ||
                row.kind === 'login_only_providers_ignored'
              "
              class="kitman-transcript-steer"
            >
              <UIcon name="i-lucide-globe-lock" class="size-3.5" aria-hidden="true" />
              <span>{{ row.text }}</span>
            </p>
            <p v-else-if="row.kind === 'login_removed'" class="kitman-transcript-steer text-error">
              <UIcon name="i-lucide-key-round" class="size-3.5" aria-hidden="true" />
              <span>{{ row.text }}</span>
            </p>
            <p v-else-if="row.kind === 'terminal_opened'" class="kitman-transcript-steer">
              <UIcon name="i-lucide-terminal" class="size-3.5" aria-hidden="true" />
              <span>{{ row.text }}</span>
            </p>
            <div v-else-if="row.kind === 'harness_error'" class="text-error">
              <p><strong>The Harness said of its error:</strong></p>
              <pre>{{ row.text }}</pre>
            </div>
            <p v-else class="kitman-transcript-lifecycle">{{ row.label }}</p>
          </div>
        </div>
        <p v-if="later !== undefined" class="kitman-transcript-older">Scroll down for newer entries</p>
      </div>
      <p v-if="live" class="kitman-transcript-working" aria-hidden="true">
        <span class="kitman-run-live-dot" />{{ agentId ?? 'The agent' }} is working
      </p>
      <UButton
        v-if="!model.following"
        class="kitman-transcript-jump"
        label="Jump to latest"
        icon="i-lucide-arrow-down"
        size="xs"
        color="neutral"
        variant="outline"
        @click="jump"
      />
    </template>
  </div>
</template>
