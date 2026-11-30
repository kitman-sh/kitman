<script setup lang="ts">
import type {
  ChangeRequestFiles,
  ChangeRequestReviewCommentList,
  ChangeRequestReviewSubmitted,
  ChangeRequestReviewComment
} from '@kitman/core'
import { browserFetchJson, refusedForBlockers } from '~/utils/browser-request'
import { diffView, isCollapsed, type DiffFile } from '~/utils/change-request-diff'
import {
  anchorFor,
  awaitingAgent,
  isOutdated,
  type CommentAnchor,
  type FileComment,
  type SelectedLines
} from '~/utils/review-comments'

const props = withDefaults(
  defineProps<{
    readonly changeRequestId: string
    /** The head a person acts on, which the diff warns it differs from. */
    readonly head?: string | undefined
    readonly commentable?: boolean
  }>(),
  { head: undefined, commentable: true }
)

const emit = defineEmits<{ submitted: [submitted: ChangeRequestReviewSubmitted] }>()

const config = useRuntimeConfig()

const filesQuery = useQuery<ChangeRequestFiles>({
  queryKey: computed(() => ['kitman', 'change-request', props.changeRequestId, 'files']),
  enabled: useHydratedQueryEnabled(() => props.changeRequestId.length > 0),
  retry: false,
  queryFn: ({ signal }) =>
    browserFetchJson<ChangeRequestFiles>(
      'listChangeRequestFiles',
      `${config.public.kitmanApiBaseUrl}/v1/change-requests/${encodeURIComponent(props.changeRequestId)}/files`,
      { credentials: 'include', signal }
    )
})

const listed = computed(() => filesQuery.data.value)

const api = (path: string) =>
  `${config.public.kitmanApiBaseUrl}/v1/change-requests/${encodeURIComponent(props.changeRequestId)}${path}`

const commentsQuery = useQuery<ChangeRequestReviewCommentList>({
  queryKey: computed(() => ['kitman', 'change-request', props.changeRequestId, 'review-comments']),
  enabled: useHydratedQueryEnabled(() => props.changeRequestId.length > 0),
  retry: false,
  // A note waiting on an agent, or a Run yet to push, changes as the Run works.
  refetchInterval: query => (query.state.data?.items.some(comment => awaitingAgent(comment.status)) ? 15_000 : false),
  queryFn: ({ signal }) =>
    browserFetchJson<ChangeRequestReviewCommentList>('listChangeRequestReviewComments', api('/review-comments'), {
      credentials: 'include',
      signal
    })
})

type PendingComment = CommentAnchor & { readonly key: string; readonly body: string }

const reviewer = useSignedInPersonId(useSelectedWorkspaceId())

/** The signed-in reviewer's comments until they submit the review, kept in this browser under their id. */
const pending = useLocalStorage<PendingComment[]>(
  () => `kitman:review-pending:${reviewer.value ?? 'nobody'}:${props.changeRequestId}`,
  []
)

/** The lines selected to comment on, and the file they are in. */
const selection = ref<{ readonly reviewKey: string; readonly anchor: CommentAnchor }>()

const view = computed(() => (listed.value?.files === undefined ? undefined : diffView(listed.value)))

const layout = useLocalStorage<'split' | 'unified'>('kitman:diff-layout', 'unified')

const layouts = [
  { label: 'Unified', value: 'unified' },
  { label: 'Split', value: 'split' }
] as const

const reviewedKeys = useLocalStorage<string[]>(() => `kitman:diff-reviewed:${props.changeRequestId}`, [])

const reviewed = computed(() => new Set(reviewedKeys.value))

/** Files the reader opened or closed by hand, by review key; the rest follow their defaults. */
const opened = ref<Record<string, boolean>>({})

const collapsed = (file: DiffFile) =>
  isCollapsed(file, { reviewed: reviewed.value.has(file.reviewKey), opened: opened.value[file.reviewKey] })

function toggle(file: DiffFile) {
  opened.value = { ...opened.value, [file.reviewKey]: collapsed(file) }
}

function review(file: DiffFile, value: boolean) {
  const { [file.reviewKey]: _, ...others } = opened.value

  opened.value = others
  reviewedKeys.value = value
    ? [...reviewedKeys.value.filter(key => key !== file.reviewKey), file.reviewKey]
    : reviewedKeys.value.filter(key => key !== file.reviewKey)
}

const otherHead = computed(() => {
  const rendered = view.value?.head?.sha

  return props.head === undefined || rendered === undefined || rendered.toLowerCase() === props.head.toLowerCase()
    ? undefined
    : props.head.slice(0, 7)
})

const canComment = computed(() => props.commentable && view.value?.head !== undefined && reviewer.value !== undefined)

function select(file: DiffFile, selected: SelectedLines | null) {
  const head = view.value?.head?.sha
  const anchor = selected === null || head === undefined ? undefined : anchorFor(file, selected, head)

  if (anchor !== undefined) selection.value = { reviewKey: file.reviewKey, anchor }
  else if (selection.value?.reviewKey === file.reviewKey) selection.value = undefined
}

function addComment(body: string) {
  const selected = selection.value

  if (selected === undefined || submitting.value !== undefined) return
  pending.value = [...pending.value, { ...selected.anchor, key: crypto.randomUUID(), body }]
  selection.value = undefined
}

function discard(key: string) {
  if (submitting.value !== undefined) return
  pending.value = pending.value.filter(comment => comment.key !== key)
}

const submittedComments = computed(() =>
  Array.isArray(commentsQuery.data.value?.items) ? commentsQuery.data.value.items : []
)

const shownComments = (file: DiffFile | undefined, matches: (path: string) => boolean): FileComment[] => {
  const head = view.value?.head?.sha

  const shown = (comment: ChangeRequestReviewComment): FileComment => ({
    ...comment,
    key: comment.id,
    outdated: isOutdated(comment, file, head)
  })

  return [
    ...submittedComments.value.filter(comment => matches(comment.path)).map(shown),
    ...pending.value
      .filter(comment => matches(comment.path))
      .map(comment => ({ ...comment, outdated: isOutdated(comment, file, head) }))
  ]
}

const commentsOf = (file: DiffFile) => shownComments(file, path => path === file.path)

/** Comments, pending or submitted, on files this diff no longer shows. */
const elsewhere = computed(() => {
  const paths = new Set(view.value?.files.map(file => file.path))

  return shownComments(undefined, path => !paths.has(path))
})

const summary = ref('')

const submitting = ref<'commented' | 'changes_requested' | 'approved'>()

const approveVariant = useMainActionVariant(canComment)

const waitForOther = (outcome: NonNullable<typeof submitting.value>) =>
  submitting.value === undefined || submitting.value === outcome ? undefined : 'Wait for your review to be sent'

const commentBlocked = computed(() =>
  !pending.value.length && !summary.value.trim() ? 'Comment on lines in the diff or write a summary first' : undefined
)

const submitFailed = ref('')

const blocked = ref(false)

/** What Start anyway does after a refusal for open blockers. */
const startAnyway = ref<() => void>()

const submitted = ref<ChangeRequestReviewSubmitted>()

async function submit(outcome: 'commented' | 'changes_requested' | 'approved', overrideBlockers = false) {
  const head = view.value?.head?.sha

  if (head === undefined || submitting.value !== undefined) return
  submitting.value = outcome
  submitFailed.value = ''
  blocked.value = false
  const sending = pending.value
  const words = summary.value.trim()

  try {
    const sent = await browserFetchJson<ChangeRequestReviewSubmitted>('submitChangeRequestReview', api('/review-submissions'), {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        outcome,
        headCommitSha: head,
        ...(words ? { summary: words } : undefined),
        comments: sending.map(({ key: _, ...comment }) => comment),
        ...(overrideBlockers ? { overrideBlockers } : undefined)
      })
    })

    const sentKeys = new Set(sending.map(comment => comment.key))
    pending.value = pending.value.filter(comment => !sentKeys.has(comment.key))

    if (summary.value.trim() === words) summary.value = ''
    submitted.value = sent
    emit('submitted', sent)
  } catch (error) {
    blocked.value = refusedForBlockers(error)
    startAnyway.value = () => void submit(outcome, true)
    submitFailed.value = error instanceof Error ? error.message : 'The review was not submitted. Try again.'
  } finally {
    submitting.value = undefined
    void commentsQuery.refetch()
  }
}

const deliveryText = computed(() => {
  const sent = submitted.value

  if (sent === undefined) return undefined

  if (sent.delivery === undefined)
    return sent.review.outcome === 'approved' ? 'You approved the change.' : 'Your comments are recorded on the ChangeRequest.'

  if (sent.delivery.state === 'not_delivered')
    return `Recorded, but not delivered to a Run: ${sent.delivery.reason ?? 'Kitman could not send it'}`

  const where = sent.delivery.started ? 'a new Run on the ChangeRequest’s branch' : 'the Run working on the change'

  return sent.delivery.state === 'sent' ? `Sent to ${where}.` : `Queued for ${where}; the agent reads it in its next Step.`
})

async function resolve(id: string, resolved: boolean) {
  try {
    await browserFetchJson('resolveChangeRequestReviewComment', api(`/review-comments/${encodeURIComponent(id)}/resolve`), {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ resolved })
    })
  } catch (error) {
    submitFailed.value = error instanceof Error ? error.message : 'Kitman could not resolve the comment.'
  } finally {
    void commentsQuery.refetch()
  }
}

/** Requests for changes whose note reached no agent, with comments or without, each sent again in one go. */
const notDelivered = computed(() => commentsQuery.data.value?.notDelivered ?? [])

const undelivered = computed(() => [...new Set(notDelivered.value.map(review => review.reviewId))])

const undeliveredReasons = computed(() => [
  ...new Set(notDelivered.value.flatMap(review => (review.reason === undefined ? [] : [review.reason])))
])

const redelivering = ref(false)

async function redeliver(overrideBlockers = false) {
  if (redelivering.value) return
  redelivering.value = true
  submitFailed.value = ''
  blocked.value = false

  try {
    for (const reviewId of undelivered.value)
      submitted.value = await browserFetchJson<ChangeRequestReviewSubmitted>(
        'redeliverChangeRequestReview',
        api(`/reviews/${encodeURIComponent(reviewId)}/deliveries`),
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(overrideBlockers ? { overrideBlockers } : {})
        }
      )
  } catch (error) {
    blocked.value = refusedForBlockers(error)
    startAnyway.value = () => void redeliver(true)
    submitFailed.value = error instanceof Error ? error.message : 'Kitman could not send it again.'
  } finally {
    redelivering.value = false
    void commentsQuery.refetch()
  }
}

function readAgain() {
  void filesQuery.refetch()
  void commentsQuery.refetch()
}

const reviewedCount = computed(() => view.value?.files.filter(file => reviewed.value.has(file.reviewKey)).length ?? 0)

/** Two viewers can show the same files on one page, so anchors carry the viewer's own id. */
const viewerId = useId()

const anchorOf = (file: DiffFile) => `${viewerId}-${file.anchor}`

const root = useTemplateRef<HTMLElement>('root')

function jump(file: DiffFile) {
  if (collapsed(file)) opened.value = { ...opened.value, [file.reviewKey]: true }
  void nextTick(() => root.value?.querySelector(`[id="${anchorOf(file)}"]`)?.scrollIntoView({ block: 'start' }))
}
</script>

<template>
  <div ref="root" class="kitman-diff">
    <p v-if="filesQuery.isError.value" class="text-sm text-muted">{{ filesQuery.error.value?.message }}</p>
    <USkeleton v-else-if="listed === undefined" class="h-20" />
    <p v-else-if="view === undefined" class="text-sm text-muted">
      Kitman could not list them here.
      <ULink class="text-primary hover:underline" :to="listed.url" target="_blank">Open on {{ listed.forge }}<span class="sr-only"> (opens in a new tab)</span></ULink>
    </p>
    <template v-else>
      <div class="kitman-diff-toolbar">
        <span v-if="view.head" class="text-sm text-muted">
          Rendered from <code :title="view.head.sha">{{ view.head.short }}</code>
        </span>
        <span v-else class="text-sm text-muted">Kitman couldn’t tell which head commit this diff is of.</span>
        <span class="text-sm text-muted">{{ reviewedCount }} of {{ view.files.length }}{{ listed.more ? '+' : '' }} reviewed</span>
        <UTabs v-model="layout" :items="[...layouts]" :content="false" size="xs" variant="pill" aria-label="Diff layout" />
        <UButton
          icon="i-lucide-refresh-cw"
          label="Read again"
          color="neutral"
          variant="ghost"
          size="xs"
          :loading="filesQuery.isFetching.value || commentsQuery.isFetching.value"
          @click="readAgain"
        />
        <ULink class="text-sm text-primary hover:underline" :to="listed.url" target="_blank">Open on {{ listed.forge }}<span class="sr-only"> (opens in a new tab)</span></ULink>
      </div>
      <UAlert
        v-if="otherHead"
        color="warning"
        variant="soft"
        icon="i-lucide-git-commit-horizontal"
        :title="`This diff is of ${view.head?.short}, not ${otherHead}`"
        description="The branch moved since one of them was read. Read the diff again before you act on it."
      />
      <p v-if="view.files.length === 0" class="text-sm text-muted">This ChangeRequest changes no files.</p>
      <div v-else class="kitman-diff-grid">
        <nav class="kitman-diff-list" aria-label="Changed files">
          <ul>
            <li v-for="file in view.files" :key="file.anchor">
              <button type="button" :class="{ 'kitman-diff-list-reviewed': reviewed.has(file.reviewKey) }" @click="jump(file)">
                <UIcon :name="reviewed.has(file.reviewKey) ? 'i-lucide-circle-check' : 'i-lucide-file'" aria-hidden="true" />
                <span class="kitman-diff-list-path" :title="file.path">{{ file.path }}</span>
                <span v-if="file.additions !== undefined" class="kitman-review-added">+{{ file.additions }}</span>
                <span v-if="file.deletions !== undefined" class="kitman-review-removed">−{{ file.deletions }}</span>
                <span v-if="reviewed.has(file.reviewKey)" class="sr-only">, reviewed</span>
              </button>
            </li>
          </ul>
          <p v-if="listed.more" class="text-xs text-muted">
            The forge lists more files.
            <ULink class="text-primary hover:underline" :to="listed.url" target="_blank">See them all on {{ listed.forge }}</ULink>
          </p>
        </nav>
        <div class="kitman-diff-files">
          <RunsChangeRequestDiffFile
            v-for="file in view.files"
            :key="file.anchor"
            :file="file"
            :anchor="anchorOf(file)"
            :layout="layout"
            :collapsed="collapsed(file)"
            :reviewed="reviewed.has(file.reviewKey)"
            :commentable="canComment"
            :comments="commentsOf(file)"
            :commenting="selection?.reviewKey === file.reviewKey ? selection.anchor : undefined"
            :locked="submitting !== undefined"
            @toggle="toggle(file)"
            @review="value => review(file, value)"
            @select="selected => select(file, selected)"
            @comment="addComment"
            @cancel="selection = undefined"
            @discard="discard"
            @resolve="resolve"
          />
        </div>
      </div>
      <RunsChangeRequestReviewComments
        v-if="elsewhere.length"
        :comments="elsewhere"
        label="Comments on files this diff no longer shows"
        show-path
        :locked="submitting !== undefined"
        @discard="discard"
        @resolve="resolve"
      />
      <section v-if="canComment" class="kitman-diff-review" :aria-label="'Your review'">
        <p class="text-sm text-highlighted">
          <template v-if="pending.length">Pending review: {{ pending.length }} comment{{ pending.length === 1 ? '' : 's' }}, not sent until you submit.</template>
          <template v-else>Select lines in the diff to comment on them.</template>
        </p>
        <label :for="`${viewerId}-review-summary`" class="sr-only">Your review’s summary</label>
        <UTextarea
          :id="`${viewerId}-review-summary`"
          v-model="summary"
          :rows="2"
          autoresize
          :disabled="submitting !== undefined"
          placeholder="Anything to say about the change as a whole (optional)"
        />
        <div class="flex flex-wrap items-center gap-2">
          <UButton
            label="Comment"
            icon="i-lucide-message-square"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="submitting === 'commented'"
            :disabled="submitting !== undefined || commentBlocked !== undefined"
            :title="commentBlocked ?? waitForOther('commented')"
            @click="submit('commented')"
          />
          <UButton
            label="Request changes"
            icon="i-lucide-send"
            color="neutral"
            variant="outline"
            size="sm"
            :loading="submitting === 'changes_requested'"
            :disabled="submitting !== undefined || commentBlocked !== undefined"
            :title="commentBlocked ?? waitForOther('changes_requested')"
            @click="submit('changes_requested')"
          />
          <UButton
            :label="`Approve ${view.head?.short ?? ''}`.trim()"
            icon="i-lucide-check"
            size="sm"
            :variant="approveVariant"
            :loading="submitting === 'approved'"
            :disabled="submitting !== undefined"
            :title="waitForOther('approved')"
            @click="submit('approved')"
          />
        </div>
        <UAlert
          v-if="undelivered.length"
          color="warning"
          variant="soft"
          icon="i-lucide-send"
          :title="undelivered.length === 1 ? 'A request for changes reached no agent.' : `${undelivered.length} requests for changes reached no agent.`"
          :description="undeliveredReasons.join(' ')"
        >
          <template #actions>
            <UButton label="Send again" color="neutral" variant="outline" size="sm" :loading="redelivering" @click="redeliver()" />
          </template>
        </UAlert>
        <div role="status" aria-live="polite">
          <UAlert
            v-if="deliveryText"
            :color="submitted?.delivery?.state === 'not_delivered' ? 'warning' : 'success'"
            variant="soft"
            icon="i-lucide-send"
            :title="deliveryText"
          >
            <template v-if="submitted?.delivery?.runId" #actions>
              <UButton :to="`/runs/${encodeURIComponent(submitted.delivery.runId)}`" label="Open the Run" color="neutral" variant="outline" size="sm" />
            </template>
          </UAlert>
        </div>
        <UAlert
          v-if="submitFailed"
          color="error"
          variant="soft"
          title="Not submitted"
          :description="submitFailed"
          role="alert"
          :actions="blocked ? [{ label: 'Start anyway', color: 'neutral', variant: 'outline', onClick: () => startAnyway?.() }] : []"
        />
      </section>
    </template>
  </div>
</template>
