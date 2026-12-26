<script setup lang="ts">
import { Markdown } from '@comark/vue'
import taskList from 'comark/plugins/task-list'
import MarkdownImage from '~/components/MarkdownImage.vue'
import MarkdownLink from '~/components/MarkdownLink.vue'
import { markdownRenderingKey } from '~/composables/use-markdown-rendered'

const props = defineProps<{ readonly text: string }>()

/** Plain markdown only: people and agents write this text, so raw HTML and comark components stay text. */
const options = { registerDefaultPlugins: false }

const plugins = [taskList()]

const components = { a: MarkdownLink, img: MarkdownImage }

const startRendering = inject(markdownRenderingKey, undefined)

let rendered = startRendering?.()

watch(
  () => props.text,
  () => {
    rendered?.()
    rendered = startRendering?.()
  }
)

onBeforeUnmount(() => rendered?.())
</script>

<template>
  <div class="kitman-markdown">
    <Suspense suspensible @resolve="rendered?.()">
      <Markdown :key="text" :value="text" :options="options" :plugins="plugins" :components="components" />
    </Suspense>
  </div>
</template>
