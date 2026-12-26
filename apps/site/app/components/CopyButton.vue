<script setup lang="ts">
const { text, what = 'the command' } = defineProps<{
  /** What to copy, or how to read it when it is asked for. */
  readonly text: string | (() => string)
  /** What it copies, for someone who can't see it. */
  readonly what?: string
}>()

const copied = ref(false)

let back: ReturnType<typeof setTimeout> | undefined

const copy = async () => {
  try {
    await navigator.clipboard.writeText(text instanceof Function ? text() : text)
  } catch {
    // A browser that refuses the clipboard keeps the label, so nobody thinks it worked.
    return
  }

  copied.value = true
  clearTimeout(back)
  back = setTimeout(() => {
    copied.value = false
  }, 1600)
}

onBeforeUnmount(() => clearTimeout(back))
</script>

<template>
  <button type="button" class="button button-butter copy" @click="copy">
    <span aria-live="polite">{{ copied ? 'Copied' : 'Copy' }}</span>
    <span class="sr-only">{{ what }}</span>
  </button>
</template>

<style scoped>
.copy {
  flex: none;
  min-height: 44px;
  padding-inline: 16px;
  border-radius: 12px;
  font-size: 16px;
}
</style>
