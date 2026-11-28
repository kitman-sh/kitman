<script setup lang="ts">
import type { TaskChangeOutcome } from '~/utils/task-atoms'

const props = defineProps<{
  id: string
  heading: string
  icon: string
  /** What one entry is called, such as "criterion". */
  noun: string
  entries: readonly string[]
  save: (entries: readonly string[]) => Promise<TaskChangeOutcome>
}>()

const items = ref<string[]>([])

const added = ref('')

const label = computed(() => `${props.noun.charAt(0).toUpperCase()}${props.noun.slice(1)}`)

watch(
  () => props.entries,
  entries => {
    items.value = [...entries]
  },
  { immediate: true }
)

const saveAll = (next: readonly string[]) => {
  const entries = next.flatMap(item => (item.trim().length > 0 ? [item.trim()] : []))

  if (entries.join('\n') === props.entries.join('\n')) {
    items.value = [...props.entries]

    return
  }

  return props.save(entries)
}

const add = () => {
  if (added.value.trim().length === 0) return

  const next = [...items.value, added.value]

  added.value = ''

  return saveAll(next)
}

const remove = (index: number) => saveAll(items.value.filter((_, at) => at !== index))
</script>

<template>
  <section :aria-labelledby="id" class="space-y-2">
    <h2 :id="id" class="text-sm font-semibold">{{ heading }}</h2>
    <ol class="space-y-1">
      <li v-for="(_, index) in items" :key="index" class="group flex items-center gap-2">
        <UIcon :name="icon" class="size-4 shrink-0 text-muted" aria-hidden="true" />
        <UInput
          v-model="items[index]"
          variant="ghost"
          class="flex-1"
          :aria-label="`${label} ${index + 1}`"
          @blur="saveAll(items)"
          @keydown.enter.prevent="saveAll(items)"
        />
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="xs"
          :aria-label="`Remove ${noun} ${index + 1}`"
          @click="remove(index)"
        />
      </li>
    </ol>
    <form class="flex items-center gap-2" @submit.prevent="add">
      <UIcon name="i-lucide-plus" class="size-4 shrink-0 text-muted" aria-hidden="true" />
      <UInput v-model="added" variant="ghost" class="flex-1" :placeholder="`Add a ${noun}`" :aria-label="`New ${noun}`" />
      <UButton v-if="added.trim()" type="submit" label="Add" size="xs" color="neutral" variant="outline" />
    </form>
  </section>
</template>
