<script setup lang="ts">
import { promptMarkdown } from '~/utils/prompt-markdown'

const props = defineProps<{ readonly text: string }>()

const blocks = computed(() => promptMarkdown(props.text))
</script>

<template>
  <div class="kitman-prompt">
    <template v-for="(block, index) in blocks" :key="index">
      <p v-if="block.kind === 'heading'" class="kitman-prompt-heading"><QuestionsPromptInline :nodes="block.children" /></p>
      <p v-else-if="block.kind === 'paragraph'"><QuestionsPromptInline :nodes="block.children" /></p>
      <blockquote v-else-if="block.kind === 'quote'"><QuestionsPromptInline :nodes="block.children" /></blockquote>
      <component :is="block.ordered ? 'ol' : 'ul'" v-else-if="block.kind === 'list'">
        <li v-for="(item, itemIndex) in block.items" :key="itemIndex"><QuestionsPromptInline :nodes="item" /></li>
      </component>
      <pre v-else-if="block.kind === 'code'" class="kitman-prompt-block"><code>{{ block.text }}</code></pre>
    </template>
  </div>
</template>
