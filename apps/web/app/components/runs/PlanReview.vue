<script setup lang="ts">
import { Markdown } from '@comark/vue'
import type { ReadQuestion, RunArtifact } from '@kitman/core'
import {
  planQuotePlace,
  planReviewAnswer,
  planReviewNotesAnswer,
  PlanReviewComment,
  type PlanReview
} from '@kitman/core/plan-review'
import * as RuntimeType from '@kitman/core/runtime-type'
import security from 'comark/plugins/security'
import taskList from 'comark/plugins/task-list'
import * as Schema from 'effect/Schema'
import MarkdownLink from '~/components/MarkdownLink.vue'
import { browserFetchJson } from '~/utils/browser-request'
import { commentStatuses, planApprovalAnswer, planReviewState, planRevisions, reviewFits } from '~/utils/plan-review'
import { sourceLines } from '~/utils/plan-source-lines'
import { rangeOf, selectionIn, selectionLine, type PlanSelection } from '~/utils/plan-selection'

const props = defineProps<{
  readonly runId: string
  readonly status: string
  readonly artifacts: readonly RunArtifact[]
  readonly questions: readonly ReadQuestion[]
}>()

const emit = defineEmits<{ answered: [] }>()

const config = useRuntimeConfig()

// The planner writes this Markdown, so it renders without raw HTML or components.
const markdownOptions = { registerDefaultPlugins: false } as const

const markdownPlugins = [taskList(), security(), sourceLines()]

const markdownComponents = { a: MarkdownLink }

const revisions = computed(() => planRevisions(props.artifacts))

const state = computed(() => planReviewState(props))

const route = useRoute()

const router = useRouter()

const chosen = computed(() => (RuntimeType.isString(route.query.revision) ? Number(route.query.revision) : undefined))

const shown = computed(() => revisions.value.find(entry => entry.revision === chosen.value) ?? revisions.value.at(-1))

const previous = computed(() => {
  const revision = shown.value?.revision

  return revision === undefined ? undefined : revisions.value.find(entry => entry.revision === revision - 1)
})

const view = computed<'document' | 'changes'>({
  get: () => (route.query.plan === 'changes' ? 'changes' : 'document'),
  set: value => router.replace({ query: { ...route.query, plan: value === 'changes' ? value : undefined } })
})

const statuses = computed(() => (shown.value === undefined ? [] : commentStatuses(shown.value)))

const reviewable = computed(
  () => state.value.kind === 'reviewing' && shown.value !== undefined && shown.value.revision === state.value.revision
)

const revisionItems = computed(() =>
  revisions.value.map(entry => ({ label: `Revision ${entry.revision}`, value: String(entry.revision) }))
)

const revisionTab = computed({
  get: () => String(shown.value?.revision ?? ''),
  set: (value: string) => {
    const latest = String(revisions.value.at(-1)?.revision)

    void router.replace({ query: { ...route.query, revision: value === latest ? undefined : value, plan: undefined } })
    selected.value = undefined
  }
})

const draftKey = computed(() =>
  shown.value === undefined ? undefined : `kitman:plan-review:${props.runId}:${shown.value.revision}`
)

const drafts = ref<PlanReviewComment[]>([])

const overall = ref('')

const decodeDrafts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(PlanReviewComment)))

const readDrafts = (key: string | undefined) => {
  if (key === undefined || import.meta.server) return []

  const stored = decodeDrafts(window.localStorage.getItem(key) ?? '[]')

  return stored._tag === 'Some' ? [...stored.value] : []
}

watch(draftKey, key => (drafts.value = readDrafts(key)), { immediate: true })

const keepDrafts = () => {
  if (draftKey.value === undefined) return

  if (drafts.value.length === 0) window.localStorage.removeItem(draftKey.value)
  else window.localStorage.setItem(draftKey.value, JSON.stringify(drafts.value))
}

const review = computed<PlanReview>(() => ({
  revision: shown.value?.revision ?? 1,
  comments: [...drafts.value, ...(overall.value.trim() === '' ? [] : [{ id: 'overall', body: overall.value.trim() }])]
}))

const fits = computed(() =>
  reviewFits(review.value, state.value.kind === 'reviewing' ? state.value.question : undefined)
)

const doc = useTemplateRef<HTMLElement>('doc')

const composer = useTemplateRef<HTMLFormElement>('composer')

const selected = ref<
  PlanSelection & { readonly line?: number; readonly from?: number; readonly to?: number; readonly top: number }
>()

const commentBody = ref('')

const commentBlocked = computed(() => (commentBody.value.trim() === '' ? 'Write the comment first' : undefined))

function captureSelection() {
  const root = doc.value
  const selection = window.getSelection()

  if (!reviewable.value || root === null || shown.value === undefined || selection === null || selection.isCollapsed)
    return

  if (selection.rangeCount === 0) return

  const range = selection.getRangeAt(0)
  const picked = selectionIn(root, range)

  if (picked === undefined) return

  const line = selectionLine(root, picked.start)
  const position = line === undefined ? undefined : { line, ...planQuotePlace(shown.value.text, picked.quote, line) }

  const bottom = range.getBoundingClientRect().bottom - root.getBoundingClientRect().top

  selected.value = { ...picked, ...position, top: Math.max(bottom, 0) + 8 }
  commentBody.value = ''
  void nextTick(() => composer.value?.querySelector('textarea')?.focus())
}

function addComment() {
  const picked = selected.value
  const body = commentBody.value.trim()

  if (picked === undefined || body === '') return

  drafts.value = [
    ...drafts.value,
    {
      id: crypto.randomUUID().slice(0, 8),
      body,
      quote: picked.quote,
      start: picked.start,
      end: picked.end,
      ...(picked.line === undefined ? undefined : { line: picked.line }),
      ...(picked.from === undefined || picked.to === undefined ? undefined : { from: picked.from, to: picked.to })
    }
  ]
  keepDrafts()
  selected.value = undefined
  window.getSelection()?.removeAllRanges()
}

function removeComment(id: string) {
  drafts.value = drafts.value.filter(comment => comment.id !== id)
  keepDrafts()
}

/** Marks each drafted comment's quote on the page, where the browser can highlight a range. */
function markComments() {
  const root = doc.value
  const highlights = typeof CSS === 'undefined' ? undefined : CSS.highlights

  if (highlights === undefined || typeof Highlight === 'undefined') return

  if (root === null || !reviewable.value) return void highlights.delete('kitman-plan-comment')

  const ranges = drafts.value.flatMap(comment =>
    comment.start === undefined || comment.end === undefined ? [] : (rangeOf(root, comment.start, comment.end) ?? [])
  )

  highlights.set('kitman-plan-comment', new Highlight(...ranges))
}

useMutationObserver(doc, markComments, { childList: true, subtree: true, characterData: true })

watch([drafts, reviewable], markComments, { flush: 'post' })

onBeforeUnmount(() => (typeof CSS === 'undefined' ? undefined : CSS.highlights?.delete('kitman-plan-comment')))

const sending = ref(false)

const approveVariant = useMainActionVariant(() => reviewable.value)

const failure = ref('')

async function answer(value: string) {
  const question = state.value.kind === 'reviewing' ? state.value.question : undefined

  if (question === undefined || sending.value) return

  sending.value = true
  failure.value = ''

  try {
    await browserFetchJson('answerRun', `${config.public.kitmanApiBaseUrl}/v1/runs/${encodeURIComponent(props.runId)}/answer`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value, question: question.id, idempotencyKey: crypto.randomUUID() })
    })

    drafts.value = []
    overall.value = ''
    keepDrafts()
    emit('answered')
  } catch (error) {
    failure.value = error instanceof Error ? error.message : 'The review was not sent.'
  } finally {
    sending.value = false
  }
}

const requestChanges = () => {
  if (state.value.kind !== 'reviewing' || review.value.comments.length === 0 || !fits.value) return

  const encoded =
    state.value.question.decision !== undefined
      ? planReviewNotesAnswer(review.value)
      : planReviewAnswer(review.value)

  return answer(encoded)
}

const approve = () => (state.value.kind === 'reviewing' ? answer(planApprovalAnswer(state.value.question)) : undefined)

const commentCount = (count: number) => `${count} comment${count === 1 ? '' : 's'}`
</script>

<template>
  <section v-if="shown" class="kitman-plan-review" aria-label="Plan review">
    <header class="kitman-plan-review-header">
      <h2 class="text-base font-semibold text-highlighted">{{ shown.title }}</h2>
      <UTabs
        v-if="revisionItems.length > 1"
        v-model="revisionTab"
        :items="revisionItems"
        :content="false"
        variant="pill"
        size="xs"
        aria-label="Plan revisions"
      />
    </header>

    <UAlert
      v-if="state.kind === 'reviewing'"
      color="primary"
      variant="soft"
      icon="i-lucide-message-square-quote"
      :title="`Revision ${state.revision} waits for your review`"
      description="Select any text, down to a single word, to comment on it. Request changes sends every comment to the planner; Approve plan lets the Plan carry on. Until then the Run waits."
    />
    <UAlert
      v-else-if="state.kind === 'revising'"
      color="neutral"
      variant="soft"
      icon="i-lucide-loader-circle"
      role="status"
      :title="`The planner is revising revision ${state.revision}`"
      description="It has your comments. The next revision shows here with what changed and which comments it addressed."
    />
    <UAlert
      v-else-if="state.kind === 'approved'"
      color="success"
      variant="soft"
      icon="i-lucide-check"
      role="status"
      :title="`Revision ${state.revision} is approved`"
      description="The Plan carries on from it."
    />

    <div class="kitman-plan-review-body">
      <div class="kitman-plan-review-main">
        <CommonFilterChips
          v-if="previous"
          v-model="view"
          label="Show"
          :items="[
            { value: 'document', label: 'Plan' },
            { value: 'changes', label: `Changes since revision ${previous.revision}` }
          ]"
        />

        <RunsPlanRevisionDiff v-if="view === 'changes' && previous" :before="previous" :after="shown" />

        <div v-else class="kitman-plan-document-frame">
          <article
            ref="doc"
            class="kitman-guide kitman-plan-document"
            :class="{ 'kitman-plan-document-reviewable': reviewable }"
            :aria-label="`Revision ${shown.revision} of the plan`"
            @mouseup="captureSelection"
            @keyup.shift="captureSelection"
          >
            <Markdown :key="shown.revision" :value="shown.text" :options="markdownOptions" :plugins="markdownPlugins" :components="markdownComponents" />
          </article>
          <form
            v-if="selected"
            ref="composer"
            class="kitman-plan-comment-composer"
            :style="{ top: `${selected.top}px` }"
            aria-label="New comment"
            @submit.prevent="addComment"
          >
            <blockquote class="kitman-plan-quote">{{ selected.quote }}</blockquote>
            <UTextarea v-model="commentBody" class="w-full" :rows="2" autoresize placeholder="What should change here?" aria-label="Comment" @keydown.meta.enter="addComment" @keydown.ctrl.enter="addComment" />
            <div class="flex justify-end gap-2">
              <UButton label="Cancel" size="xs" color="neutral" variant="ghost" @click="selected = undefined" />
              <UButton type="submit" label="Comment" size="xs" variant="soft" :disabled="commentBlocked !== undefined" :title="commentBlocked" />
            </div>
          </form>
        </div>
      </div>

      <aside class="kitman-plan-review-side" aria-label="Review">
        <section v-if="statuses.length" aria-labelledby="plan-answered-heading">
          <h3 id="plan-answered-heading" class="text-sm font-semibold text-highlighted">Review of revision {{ shown.revision - 1 }}</h3>
          <ul class="kitman-plan-comments">
            <li v-for="entry in statuses" :key="entry.comment.id">
              <blockquote v-if="entry.comment.quote" class="kitman-plan-quote">{{ entry.comment.quote }}</blockquote>
              <p class="text-sm">{{ entry.comment.body }}</p>
              <UBadge
                :color="entry.status === 'addressed' ? 'success' : 'warning'"
                variant="subtle"
                size="sm"
                :label="entry.status === 'addressed' ? 'Addressed' : 'Open'"
              />
              <p v-if="entry.status === 'addressed'" class="text-xs text-muted">{{ entry.how }}</p>
              <p v-else-if="entry.why" class="text-xs text-muted">{{ entry.why }}</p>
            </li>
          </ul>
        </section>

        <section v-if="reviewable" aria-labelledby="plan-review-heading">
          <h3 id="plan-review-heading" class="text-sm font-semibold text-highlighted">Your review · {{ commentCount(drafts.length) }}</h3>
          <p v-if="drafts.length === 0" class="text-sm text-muted">No comments yet. Select text in the plan to comment on it.</p>
          <ul v-else class="kitman-plan-comments">
            <li v-for="comment in drafts" :key="comment.id">
              <blockquote class="kitman-plan-quote">{{ comment.quote }}</blockquote>
              <p class="text-sm">{{ comment.body }}</p>
              <p v-if="comment.line" class="text-xs text-muted">Line {{ comment.line }}</p>
              <UButton label="Remove" size="xs" color="neutral" variant="ghost" :aria-label="`Remove the comment on “${comment.quote}”`" @click="removeComment(comment.id)" />
            </li>
          </ul>
          <UTextarea v-model="overall" class="w-full" :rows="2" autoresize placeholder="A comment on the whole plan (optional)" aria-label="Comment on the whole plan" />
          <p v-if="!fits" class="text-sm text-error">This review is longer than one answer holds; shorten or remove a comment.</p>
          <UAlert v-if="failure" color="error" variant="soft" title="The review was not sent" :description="failure" role="alert" />
          <div class="flex flex-wrap gap-2">
            <UButton
              icon="i-lucide-message-square"
              :label="review.comments.length === 0 ? 'Request changes' : `Request changes (${review.comments.length})`"
              color="neutral"
              variant="outline"
              :loading="sending"
              :disabled="sending || review.comments.length === 0 || !fits"
              :title="review.comments.length === 0 ? 'Comment on the plan first' : !fits ? 'Shorten the review first' : undefined"
              @click="requestChanges"
            />
            <UButton
              icon="i-lucide-check"
              label="Approve plan"
              color="success"
              :variant="approveVariant"
              :disabled="sending || review.comments.length > 0"
              :title="review.comments.length > 0 ? 'Send or remove your comments first' : sending ? 'Wait for your answer to be sent' : undefined"
              @click="approve"
            />
          </div>
          <p v-if="review.comments.length > 0" class="text-xs text-muted">Send or remove your comments before you approve.</p>
        </section>
      </aside>
    </div>
  </section>
</template>
