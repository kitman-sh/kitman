<script setup lang="ts">
import type { Inline } from '~/utils/prompt-markdown'

defineProps<{ readonly nodes: readonly Inline[] }>()

const address = useAppAddress()
</script>

<template>
  <template v-for="(node, index) in nodes" :key="index">
    <template v-if="node.kind === 'text'">{{ node.text }}</template>
    <code v-else-if="node.kind === 'code'" class="kitman-prompt-code">{{ node.text }}</code>
    <strong v-else-if="node.kind === 'strong'"><QuestionsPromptInline :nodes="node.children" /></strong>
    <em v-else-if="node.kind === 'em'"><QuestionsPromptInline :nodes="node.children" /></em>
    <a v-else-if="node.kind === 'link'" :href="address.href(node.href)" target="_blank" rel="noopener noreferrer nofollow"><QuestionsPromptInline :nodes="node.children" /></a>
    <br v-else-if="node.kind === 'break'">
  </template>
</template>
