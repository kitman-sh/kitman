<script setup lang="ts">
import type { DiffFile } from '~/utils/change-request-diff'
import type { CommentAnnotation } from '~/utils/diff-renderer'
import { commentStatusLabel, linesLabel, type CommentAnchor, type FileComment, type SelectedLines } from '~/utils/review-comments'

const props = withDefaults(
  defineProps<{
    readonly file: DiffFile
    /** The element id the file list jumps to, unique to its viewer. */
    readonly anchor: string
    readonly layout: 'split' | 'unified'
    readonly collapsed: boolean
    readonly reviewed: boolean
    readonly commentable?: boolean
    readonly comments?: readonly FileComment[]
    /** The lines selected in this file, which the comment box is anchored to. */
    readonly commenting?: CommentAnchor | undefined
    /** A review is being submitted, so no comment is added or removed until it is. */
    readonly locked?: boolean
  }>(),
  { commentable: false, comments: () => [], commenting: undefined, locked: false }
)

const emit = defineEmits<{
  toggle: []
  review: [reviewed: boolean]
  select: [selected: SelectedLines | null]
  comment: [body: string]
  cancel: []
  discard: [key: string]
  resolve: [id: string, resolved: boolean]
}>()

const fileStatus = { added: 'Added', modified: 'Changed', removed: 'Deleted', renamed: 'Renamed', copied: 'Copied', changed: 'Changed' } as const

const colorMode = useColorMode()

const themeType = computed(() => (colorMode.value === 'dark' ? 'dark' : 'light'))

const host = useTemplateRef<HTMLElement>('host')

/** Rendering waits until the file nears the screen, so a long change renders only what is read. */
const near = ref(false)

const { stop } = useIntersectionObserver(
  host,
  ([entry]) => {
    if (entry?.isIntersecting !== true) return
    near.value = true
    stop()
  },
  { rootMargin: '600px 0px' }
)

const showing = computed(() => near.value && !props.collapsed)

const inlineText = (comment: FileComment) =>
  `${comment.status === undefined ? 'Pending' : commentStatusLabel(comment.status, comment.outdated)} · ${comment.body}`

/**
 * Comments on lines still in this diff show beside them. The renderer reuses an annotation whose side, line and
 * metadata are unchanged, so the metadata carries the shown text as well as the comment's key.
 */
const annotations = (): CommentAnnotation[] =>
  props.comments
    .filter(comment => !comment.outdated)
    .map(comment => ({
      side: comment.side === 'base' ? 'deletions' : 'additions',
      lineNumber: comment.endLine,
      metadata: `${comment.key}\n${inlineText(comment)}`
    }))

function renderAnnotation(annotation: CommentAnnotation) {
  const comment = props.comments.find(item => annotation.metadata === `${item.key}\n${inlineText(item)}`)

  if (comment === undefined) return undefined
  const element = document.createElement('div')

  element.className = 'kitman-diff-comment-inline'
  element.textContent = inlineText(comment)

  return element
}

const { failed, render, clear, restyle, reannotate, deselect } = useDiffRenderer(
  host,
  () => ({
    diffStyle: props.layout,
    themeType: themeType.value,
    disableFileHeader: true,
    hunkSeparators: 'line-info-basic',
    overflow: 'scroll',
    enableLineSelection: props.commentable,
    onLineSelected: (range: SelectedLines | null) => emit('select', range),
    renderAnnotation
  }),
  annotations
)

function renderPatch() {
  const { patch, reviewKey } = props.file

  if (patch === undefined) return clear()

  return render(({ processFile }) => {
    const parsed = processFile(patch, { isGitDiff: true, cacheKey: reviewKey, throwOnError: true })

    if (parsed === undefined) throw new Error('the patch names no file')

    return parsed
  })
}

watch(showing, visible => (visible ? void renderPatch() : clear()))

watch(
  () => props.file.reviewKey,
  () => {
    if (showing.value) void renderPatch()
  }
)

watch([() => props.layout, themeType], restyle)

watch(() => props.comments, reannotate, { deep: true })

watch(
  () => props.commenting,
  commenting => {
    if (commenting === undefined) deselect()
  }
)

const words = ref('')

const field = useTemplateRef<{ textareaRef?: HTMLTextAreaElement }>('field')

watch(
  () => props.commenting,
  async (commenting, before) => {
    if (commenting === undefined || before !== undefined) return
    await nextTick()
    field.value?.textareaRef?.focus()
  }
)

function addComment() {
  const body = words.value.trim()

  if (!body || props.locked) return
  emit('comment', body)
  words.value = ''
}
</script>

<template>
  <article :id="anchor" class="kitman-diff-file" :class="{ 'kitman-diff-file-reviewed': reviewed }" :aria-label="file.path">
    <header class="kitman-diff-file-header">
      <UButton
        :icon="collapsed ? 'i-lucide-chevron-right' : 'i-lucide-chevron-down'"
        color="neutral"
        variant="ghost"
        size="xs"
        :aria-expanded="!collapsed"
        :aria-label="`${collapsed ? 'Show' : 'Hide'} the diff of ${file.path}`"
        @click="emit('toggle')"
      />
      <code class="kitman-review-path">
        <template v-if="file.previousPath">{{ file.previousPath }} → </template>{{ file.path }}
      </code>
      <span class="text-muted text-xs">{{ fileStatus[file.status] }}</span>
      <span v-if="file.additions !== undefined" class="kitman-review-added">+{{ file.additions }}</span>
      <span v-if="file.deletions !== undefined" class="kitman-review-removed">−{{ file.deletions }}</span>
      <UBadge v-if="file.flag" color="neutral" variant="subtle" size="sm" :label="file.flag" />
      <UCheckbox
        class="kitman-diff-file-reviewed-toggle"
        label="Reviewed"
        :model-value="reviewed"
        @update:model-value="value => emit('review', value === true)"
      />
    </header>
    <p v-if="file.note" class="kitman-diff-file-note text-sm text-muted">{{ file.note }}</p>
    <div v-show="!collapsed">
      <p v-if="failed" class="kitman-diff-file-note text-sm text-muted">Kitman couldn’t render this diff: {{ failed }}</p>
      <div v-if="file.patch" ref="host" class="kitman-diff-file-body" />
      <form v-if="commenting" class="kitman-diff-comment-box" @submit.prevent="addComment">
        <label :for="`${anchor}-comment`" class="text-sm font-semibold text-highlighted">
          Comment on {{ linesLabel(commenting) }} of <code>{{ file.path }}</code> at
          <code :title="commenting.headCommitSha">{{ commenting.headCommitSha.slice(0, 7) }}</code>
        </label>
        <UTextarea :id="`${anchor}-comment`" ref="field" v-model="words" :rows="3" autoresize @keydown.esc="emit('cancel')" />
        <div class="flex flex-wrap items-center gap-2">
          <UButton type="submit" label="Add to review" icon="i-lucide-message-square-plus" size="sm" variant="soft" :disabled="!words.trim() || locked" :title="!words.trim() ? 'Write the comment first' : locked ? 'Wait until the review is sent' : undefined" />
          <UButton label="Cancel" color="neutral" variant="ghost" size="sm" @click="emit('cancel')" />
        </div>
      </form>
    </div>
    <RunsChangeRequestReviewComments
      v-if="comments.length"
      :comments="comments"
      :label="`Comments on ${file.path}`"
      :locked="locked"
      @discard="key => emit('discard', key)"
      @resolve="(id, resolved) => emit('resolve', id, resolved)"
    />
    <button
      v-if="collapsed && file.flag && file.patch"
      type="button"
      class="kitman-diff-file-folded text-sm text-muted"
      @click="emit('toggle')"
    >
      {{ file.flag === 'Generated' ? 'Generated file, folded away.' : file.flag === 'Large diff' ? 'Large diff, folded so the page stays fast.' : 'Cut short by the forge, folded away.' }}
      <span class="text-primary">Show the diff</span>
    </button>
  </article>
</template>
