<script setup lang="ts">
const props = defineProps<{
  readonly before: { readonly revision: number; readonly text: string }
  readonly after: { readonly revision: number; readonly text: string }
}>()

const colorMode = useColorMode()

const host = useTemplateRef<HTMLElement>('host')

const { failed, render, restyle } = useDiffRenderer(host, () => ({
  diffStyle: 'unified',
  themeType: colorMode.value === 'dark' ? 'dark' : 'light',
  disableFileHeader: true,
  hunkSeparators: 'line-info-basic',
  overflow: 'wrap'
}))

const renderRevisions = () =>
  render(({ parseDiffFromFile }) =>
    parseDiffFromFile(
      { name: 'plan.md', contents: props.before.text },
      { name: 'plan.md', contents: props.after.text },
      undefined,
      true
    )
  )

onMounted(renderRevisions)

watch(() => [props.before.text, props.after.text], renderRevisions)

watch(() => colorMode.value, restyle)
</script>

<template>
  <article class="kitman-diff-file" :aria-label="`Changes from revision ${before.revision} to ${after.revision}`">
    <p v-if="before.text === after.text" class="kitman-diff-file-note text-sm text-muted">Revision {{ after.revision }} reads the same as revision {{ before.revision }}.</p>
    <p v-else-if="failed" class="kitman-diff-file-note text-sm text-muted">Kitman couldn’t render this diff: {{ failed }}</p>
    <div v-show="before.text !== after.text" ref="host" class="kitman-diff-file-body" />
  </article>
</template>
