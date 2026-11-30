<script setup lang="ts">
import { commentStatusLabel, linesLabel, shownState, type FileComment } from '~/utils/review-comments'

withDefaults(
  defineProps<{
    readonly comments: readonly FileComment[]
    readonly label: string
    /** Each comment names its file, for comments listed apart from their file's diff. */
    readonly showPath?: boolean
    /** A review is being submitted, so pending comments cannot be removed. */
    readonly locked?: boolean
  }>(),
  { showPath: false, locked: false }
)

const emit = defineEmits<{ discard: [key: string]; resolve: [id: string, resolved: boolean] }>()

const stateColor = {
  not_sent: 'neutral',
  queued: 'neutral',
  sent: 'info',
  not_delivered: 'error',
  addressed: 'success',
  resolved: 'success'
} as const
</script>

<template>
  <ul class="kitman-diff-comments" :aria-label="label">
    <li v-for="comment in comments" :key="comment.key" class="kitman-diff-comment">
      <p class="kitman-diff-comment-where text-xs text-muted">
        <span>
          <template v-if="showPath"><code>{{ comment.path }}</code> · </template>
          {{ linesLabel(comment) }} at <code :title="comment.headCommitSha">{{ comment.headCommitSha.slice(0, 7) }}</code>
        </span>
        <UBadge v-if="comment.status === undefined" color="warning" variant="subtle" size="sm" label="Pending" />
        <UBadge
          v-else
          :color="stateColor[shownState(comment.status, comment.outdated)]"
          variant="subtle"
          size="sm"
          :label="commentStatusLabel(comment.status, comment.outdated)"
        />
        <UBadge v-if="comment.outdated" color="neutral" variant="outline" size="sm" label="Outdated" />
      </p>
      <p class="kitman-diff-comment-body">{{ comment.body }}</p>
      <p v-if="comment.status?.state === 'not_delivered' && comment.status.reason" class="text-xs text-muted">{{ comment.status.reason }}</p>
      <div class="flex flex-wrap gap-2">
        <UButton
          v-if="comment.status === undefined"
          label="Remove"
          color="neutral"
          variant="ghost"
          size="xs"
          :disabled="locked"
          :title="locked ? 'Wait until the review is sent' : undefined"
          @click="emit('discard', comment.key)"
        />
        <UButton
          v-else-if="comment.id"
          :label="comment.status.state === 'resolved' ? 'Reopen' : 'Resolve'"
          color="neutral"
          variant="ghost"
          size="xs"
          @click="emit('resolve', comment.id, comment.status.state !== 'resolved')"
        />
      </div>
    </li>
  </ul>
</template>
