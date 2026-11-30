<script setup lang="ts">
import type { ChangeRequest, ChangeRequestReadiness, ChangeRequestReview, ChangeRequestReviewList } from '@kitman/core'
import { browserFetchJson } from '~/utils/browser-request'
import { approvalView } from '~/utils/change-request-approval'

const props = defineProps<{
  readonly changeRequestId: string
  readonly workspaceId: string
  /** The head the Run waits on a person to approve. */
  readonly awaitedHead?: string
}>()

const emit = defineEmits<{ recorded: [outcome: 'approved' | 'changes_requested'] }>()

const config = useRuntimeConfig()

const api = (path = '') =>
  `${config.public.kitmanApiBaseUrl}/v1/change-requests/${encodeURIComponent(props.changeRequestId)}${path}`

const read = <A,>(operation: string, path: string, signal: AbortSignal) =>
  browserFetchJson<A>(operation, api(path), { credentials: 'include', signal })

const enabled = useHydratedQueryEnabled(() => props.changeRequestId.length > 0)

const changeRequestQuery = useQuery<ChangeRequest>({
  queryKey: computed(() => ['kitman', 'change-request', props.changeRequestId]),
  enabled,
  queryFn: ({ signal }) => read<ChangeRequest>('getChangeRequest', '', signal)
})

const readinessQuery = useQuery<ChangeRequestReadiness>({
  queryKey: computed(() => ['kitman', 'change-request', props.changeRequestId, 'readiness']),
  enabled,
  queryFn: ({ signal }) => read<ChangeRequestReadiness>('getChangeRequestReadiness', '/readiness', signal)
})

const reviewsQuery = useQuery<ChangeRequestReviewList>({
  queryKey: computed(() => ['kitman', 'change-request', props.changeRequestId, 'reviews']),
  enabled,
  queryFn: ({ signal }) => read<ChangeRequestReviewList>('listChangeRequestReviews', '/reviews?limit=20', signal)
})

const personId = useSignedInPersonId(toRef(() => props.workspaceId))

/** The head the forge reported on refresh, and the head the Run awaited then. */
const refreshedAt = ref<{ readonly head?: string; readonly awaitedHead?: string }>()

const refreshed = computed(() => {
  const at = refreshedAt.value
  const head = readinessQuery.data.value?.headCommitSha

  return (
    at !== undefined &&
    at.awaitedHead === props.awaitedHead &&
    at.head !== undefined &&
    head !== undefined &&
    at.head.toLowerCase() === head.toLowerCase()
  )
})

const showingChange = ref(false)

const refreshing = ref(false)

const view = computed(() =>
  changeRequestQuery.data.value === undefined
    ? undefined
    : approvalView({
        changeRequest: changeRequestQuery.data.value,
        ...(readinessQuery.data.value === undefined ? undefined : { readiness: readinessQuery.data.value }),
        reviews: reviewsQuery.data.value?.items ?? [],
        ...(personId.value === undefined ? undefined : { personId: personId.value }),
        ...(props.awaitedHead === undefined ? undefined : { awaitedHead: props.awaitedHead }),
        refreshed: refreshed.value
      })
)

const pending = ref<'approved' | 'changes_requested'>()

const approveVariant = useMainActionVariant(() => view.value?.open === true)

provideMainAction(() => view.value?.open === true)

const waitFor = (outcome: 'approved' | 'changes_requested' | undefined) =>
  outcome === 'approved'
    ? 'Wait for your approval to be recorded'
    : outcome === 'changes_requested'
      ? 'Wait for your request for changes to be recorded'
      : undefined

const failed = ref('')

const recorded = ref('')

const requesting = ref(false)

const changes = ref('')

const changesField = useTemplateRef<{ textareaRef?: HTMLTextAreaElement }>('changesField')

function refresh() {
  void changeRequestQuery.refetch()
  void readinessQuery.refetch()
  void reviewsQuery.refetch()
}

async function readForge() {
  if (refreshing.value) return
  refreshing.value = true
  failed.value = ''

  try {
    const awaitedHead = props.awaitedHead

    const read = await browserFetchJson<ChangeRequest>('refreshChangeRequest', api('/refresh'), {
      method: 'POST',
      credentials: 'include'
    })

    const head = read.providerMetadata?.headCommitSha

    refreshedAt.value = {
      ...(head === undefined ? undefined : { head }),
      ...(awaitedHead === undefined ? undefined : { awaitedHead })
    }
  } catch (error) {
    failed.value = error instanceof Error ? error.message : 'Kitman could not read the ChangeRequest from the forge.'
  } finally {
    refreshing.value = false
    refresh()
  }
}

async function record(outcome: 'approved' | 'changes_requested', summary: string, headCommitSha?: string) {
  if (pending.value !== undefined) return
  pending.value = outcome
  failed.value = ''
  recorded.value = ''

  try {
    await browserFetchJson<ChangeRequestReview>('recordChangeRequestReview', api('/reviews'), {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ outcome, summary, ...(headCommitSha === undefined ? undefined : { headCommitSha }) })
    })
    emit('recorded', outcome)

    return true
  } catch (error) {
    failed.value = error instanceof Error ? error.message : 'That did not go through. Try again.'

    return false
  } finally {
    pending.value = undefined
    refresh()
  }
}

async function approve() {
  const head = view.value?.head

  if (head === undefined || !view.value?.open || !view.value.approve.enabled) return

  const awaited = view.value?.awaited

  if (await record('approved', `Approved ${head.short} in Kitman.`, head.sha))
    recorded.value =
      awaited === undefined
        ? `You approved ${head.short}.`
        : awaited.atHead
          ? `You approved ${head.short}. The Run waiting on its approval resumes now.`
          : `You approved ${head.short}. The Run waits on approval of ${awaited.short}, so this approval does not resume it.`
}

async function openChanges() {
  if (!view.value?.open || !view.value.requestChanges.enabled || pending.value !== undefined) return
  requesting.value = true
  await nextTick()
  changesField.value?.textareaRef?.focus()
}

async function sendChanges() {
  const text = changes.value.trim()

  if (!text) return

  if (await record('changes_requested', text, view.value?.head?.sha)) {
    requesting.value = false
    changes.value = ''
    recorded.value = 'Recorded your request for changes on the ChangeRequest.'
  }
}

defineExpose({ approve, requestChanges: openChanges })
</script>

<template>
  <section class="kitman-review-card space-y-3" aria-labelledby="change-request-approval-heading">
    <div v-if="changeRequestQuery.isPending.value" class="space-y-2" aria-busy="true" aria-label="Loading the ChangeRequest">
      <USkeleton class="h-10" />
    </div>
    <UAlert
      v-else-if="changeRequestQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-circle-alert"
      title="The ChangeRequest could not be read"
      :description="changeRequestQuery.error.value?.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: refresh }]"
    />
    <template v-else-if="view && changeRequestQuery.data.value">
      <div class="flex flex-wrap items-center gap-2">
        <h2 id="change-request-approval-heading" class="font-semibold text-highlighted">
          {{ view.open ? 'Waiting on your approval' : 'ChangeRequest' }}
        </h2>
        <ULink class="text-primary hover:underline" :to="changeRequestQuery.data.value.url" target="_blank">
          {{ changeRequestQuery.data.value.title }}<span class="sr-only"> (opens in a new tab)</span>
        </ULink>
        <UBadge :label="changeRequestQuery.data.value.status" color="neutral" variant="subtle" />
      </div>

      <dl class="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]">
        <dt class="text-muted">Head to approve</dt>
        <dd>
          <code v-if="view.head" :title="view.head.sha">{{ view.head.short }}</code>
          <span v-else class="text-muted">Kitman has not seen its head yet</span>
        </dd>
        <template v-if="view.awaited && !view.awaited.atHead">
          <dt class="text-muted">The Run waits on</dt>
          <dd><code :title="view.awaited.sha">{{ view.awaited.short }}</code></dd>
        </template>
        <dt class="text-muted">AI Review</dt>
        <dd>
          <template v-if="view.aiReview">
            <UBadge :label="view.aiReview.verdict" :color="view.aiReview.tone" variant="subtle" size="sm" />
            <span v-if="!view.aiReview.atHead" class="ms-2 text-muted">of an earlier head</span>
            <NuxtLink
              v-if="view.aiReview.runId"
              class="ms-2 text-primary hover:underline"
              :to="`/runs/${encodeURIComponent(view.aiReview.runId)}`"
            >
              Open the Review
            </NuxtLink>
            <p class="text-muted">{{ view.aiReview.summary }}</p>
          </template>
          <span v-else class="text-muted">No AI Review has reviewed this ChangeRequest</span>
        </dd>
      </dl>

      <div>
        <UButton
          :icon="showingChange ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'"
          :label="showingChange ? 'Hide the change' : 'Show the change'"
          color="neutral"
          variant="ghost"
          size="sm"
          :aria-expanded="showingChange"
          @click="showingChange = !showingChange"
        />
        <RunsChangeRequestDiff v-if="showingChange" class="mt-2" :change-request-id="changeRequestId" :head="view.head?.sha" @submitted="refresh" />
      </div>

      <div>
        <h3 class="text-sm font-semibold text-highlighted">Readiness</h3>
        <USkeleton v-if="readinessQuery.isPending.value" class="h-16" />
        <p v-else-if="readinessQuery.isError.value" class="text-sm text-muted">{{ readinessQuery.error.value?.message }}</p>
        <ul v-else class="text-sm" aria-label="Readiness gates">
          <li v-for="gate in view.gates" :key="gate.key" class="flex items-start gap-2 py-0.5">
            <UIcon
              :name="gate.ready ? 'i-lucide-circle-check' : 'i-lucide-circle-x'"
              :class="['mt-0.5 shrink-0', gate.ready ? 'text-success' : 'text-error']"
              aria-hidden="true"
            />
            <span>
              <span class="sr-only">{{ gate.ready ? 'Ready:' : 'Not ready:' }}</span>
              {{ gate.label }}<span v-if="!gate.ready && gate.reason" class="text-muted"> · {{ gate.reason }}</span>
            </span>
          </li>
        </ul>
        <p v-if="view.delivery" class="mt-1 text-sm text-muted">{{ view.delivery.label }}</p>
      </div>

      <div v-if="view.open" class="flex flex-wrap items-center gap-2">
        <UButton
          icon="i-lucide-check"
          :label="view.head ? `Approve ${view.head.short}` : 'Approve'"
          size="sm"
          :variant="approveVariant"
          :loading="pending === 'approved'"
          :disabled="!view.approve.enabled || pending !== undefined"
          :title="view.approve.enabled ? waitFor(pending === 'approved' ? undefined : pending) : view.approve.reason"
          :aria-describedby="view.approve.enabled ? undefined : 'change-request-approve-refusal'"
          @click="approve"
        />
        <UButton
          v-if="view.lagging"
          icon="i-lucide-refresh-cw"
          label="Read the head from the forge"
          color="neutral"
          variant="outline"
          size="sm"
          :loading="refreshing"
          :disabled="pending !== undefined"
          :title="waitFor(pending)"
          @click="readForge"
        />
        <UButton
          v-if="!requesting"
          icon="i-lucide-message-square"
          label="Request changes"
          color="neutral"
          variant="outline"
          size="sm"
          :disabled="!view.requestChanges.enabled || pending !== undefined"
          :title="view.requestChanges.enabled ? waitFor(pending) : view.requestChanges.reason"
          @click="openChanges"
        />
      </div>
      <p v-if="view.open && !view.approve.enabled" id="change-request-approve-refusal" class="text-sm text-muted">
        {{ view.approve.reason }}
      </p>
      <p v-else-if="view.open && !view.requestChanges.enabled" class="text-sm text-muted">{{ view.requestChanges.reason }}</p>

      <form v-if="requesting" class="kitman-review-form space-y-2" @submit.prevent="sendChanges">
        <label for="change-request-changes" class="text-sm font-semibold text-highlighted">What should change?</label>
        <UTextarea id="change-request-changes" ref="changesField" v-model="changes" :rows="3" autoresize />
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            type="submit"
            label="Request changes"
            icon="i-lucide-send"
            size="sm"
            variant="soft"
            :loading="pending === 'changes_requested'"
            :disabled="!changes.trim() || pending !== undefined"
            :title="!changes.trim() ? 'Say what should change first' : waitFor(pending === 'approved' ? pending : undefined)"
          />
          <UButton label="Cancel" color="neutral" variant="ghost" size="sm" @click="requesting = false" />
        </div>
      </form>

      <div role="status" aria-live="polite">
        <UAlert v-if="recorded" color="success" variant="soft" icon="i-lucide-check" :title="recorded" />
      </div>
      <UAlert v-if="failed" color="error" variant="soft" title="Not recorded" :description="failed" role="alert" />
    </template>
  </section>
</template>
