<script setup lang="ts">
/** A command to run on another machine, whole, with a button that copies it. */
const props = defineProps<{ readonly command: string; readonly label: string }>()

const feedback = ref('')

async function copy() {
  try {
    await navigator.clipboard.writeText(props.command)
    feedback.value = 'Command copied.'
  } catch {
    feedback.value = 'The command could not be copied. Select it and copy it yourself.'
  }
}
</script>

<template>
  <div class="grid min-w-0 gap-1">
    <div class="flex min-w-0 flex-wrap items-start gap-2">
      <code class="min-w-0 flex-1 basis-64 rounded-md bg-(--kitman-mono-bg) px-2 py-1.5 text-xs [overflow-wrap:anywhere]" data-command>{{ command }}</code>
      <UButton icon="i-lucide-copy" label="Copy" size="xs" color="neutral" variant="outline" :aria-label="label" @click="copy" />
    </div>
    <p class="text-xs text-muted empty:hidden" role="status">{{ feedback }}</p>
  </div>
</template>
