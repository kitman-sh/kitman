<script setup lang="ts">
import type { QuestionView } from '~/utils/questionnaire'
import type { RunBanner } from '~/utils/run-page'
import type { RunStatusView } from '~/utils/run-status'

const props = defineProps<{
  readonly banner: RunBanner
  readonly status: RunStatusView
  /** The banner's open Questions, with where each comes from. */
  readonly questions?: readonly QuestionView[]
  readonly submit?: (view: QuestionView, value: string) => Promise<boolean>
}>()

/** How many of a list banner's items show, each clamped to two lines, until the person shows them all. */
const shownItems = 3

const expanded = ref(false)

const listId = useId()

const list = useTemplateRef<HTMLElement>('list')

/** Whether a collapsed item runs past its two clamped lines, as rendered at the banner's width. */
const clipped = ref(false)

function measure() {
  if (list.value === null || expanded.value) return
  clipped.value = [...list.value.querySelectorAll('.line-clamp-2')].some(item => item.scrollHeight > item.clientHeight)
}

useResizeObserver(list, measure)

onMounted(measure)

watch([() => props.banner, expanded], () => nextTick(measure))

const collapses = (items: readonly string[]) => items.length > shownItems || clipped.value || expanded.value

const emit = defineEmits<{ findings: [] }>()

const questionnaire = useTemplateRef<{ focus: (id?: string) => Promise<void> }>('questionnaire')

defineExpose({ focusAnswer: (id?: string) => questionnaire.value?.focus(id) })
</script>

<template>
  <div :class="['kitman-run-banner', `kitman-status-${status.role}`]" :role="banner.kind === 'question' ? undefined : 'status'">
    <RunsRunStatusGlyph :glyph="status.glyph" />
    <div class="kitman-run-banner-copy">
      <strong>{{ banner.title }}</strong>
      <QuestionsQuestionnaire
        v-if="banner.kind === 'question' && questions && submit"
        ref="questionnaire"
        :questions="questions"
        :submit="submit"
      />
      <template v-else-if="banner.kind === 'failed'">
        <p v-if="banner.text">{{ banner.text }}</p>
        <details v-if="banner.detail">
          <summary class="cursor-pointer text-xs text-muted">Details</summary>
          <pre class="mt-1 whitespace-pre-wrap break-all font-mono text-xs">{{ banner.detail }}</pre>
        </details>
      </template>
      <p v-else-if="banner.kind === 'blocked' || banner.kind === 'paused'">{{ banner.text }}</p>
      <template v-else-if="banner.kind === 'partial' || banner.kind === 'queued' || banner.kind === 'turn'">
        <ul :id="listId" ref="list" class="list-disc pl-5">
          <li v-for="item in expanded ? banner.items : banner.items.slice(0, shownItems)" :key="item">
            <span :class="{ 'line-clamp-2': !expanded }">{{ item }}</span>
          </li>
        </ul>
        <UButton
          v-if="collapses(banner.items)"
          :label="expanded ? 'Show less' : banner.items.length > shownItems ? `${banner.items.length - shownItems} more` : 'Show all'"
          :aria-expanded="expanded"
          :aria-controls="listId"
          size="xs"
          color="neutral"
          variant="link"
          class="justify-self-start px-0"
          @click="expanded = !expanded"
        />
      </template>
    </div>
    <div v-if="banner.kind === 'blocked' || banner.kind === 'partial'" class="kitman-run-banner-actions">
      <UButton v-if="banner.kind === 'blocked'" :to="banner.link.to" :label="banner.link.label" icon="i-lucide-server" size="sm" color="neutral" variant="outline" />
      <UButton v-else label="See findings" size="sm" color="neutral" variant="outline" @click="emit('findings')" />
    </div>
  </div>
</template>
