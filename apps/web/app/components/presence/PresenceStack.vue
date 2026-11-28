<script setup lang="ts">
import type { LivePresenceEntry } from '@kitman/core'

const props = defineProps<{
  readonly entries: readonly LivePresenceEntry[]
  readonly nameOf?: (actorId: string) => string | undefined
}>()

const visibleEntries = computed(() => props.entries.slice(0, 5))

const hiddenCount = computed(() => Math.max(props.entries.length - visibleEntries.value.length, 0))

const announcement = ref('')

watch(
  () => props.entries,
  (entries, previous = []) => {
    const previousById = new Map(previous.map(entry => [entry.id, entry]))
    const currentById = new Map(entries.map(entry => [entry.id, entry]))
    const joined = entries.find(entry => !previousById.has(entry.id))
    const left = previous.find(entry => !currentById.has(entry.id))

    const changed = entries.find(entry => {
      const prior = previousById.get(entry.id)

      return prior !== undefined && prior.state !== entry.state
    })

    if (joined !== undefined) announcement.value = `${collaboratorLabel(joined)} joined: ${stateLabel(joined)}.`
    else if (left !== undefined) announcement.value = `${collaboratorLabel(left)} left.`
    else if (changed !== undefined)
      announcement.value = `${collaboratorLabel(changed)} is now ${stateLabel(changed)}.`
  },
  { deep: true }
)

const nameOf = (entry: LivePresenceEntry) => props.nameOf?.(entry.actorId)

function initials(entry: LivePresenceEntry) {
  const name = nameOf(entry)

  return name === undefined
    ? entry.actorId.slice(0, 2).toUpperCase()
    : name
        .split(/\s+/u)
        .map(word => word.charAt(0))
        .join('')
        .slice(0, 2)
        .toUpperCase()
}

function stateLabel(entry: LivePresenceEntry) {
  return entry.state.replaceAll('_', ' ')
}

function collaboratorLabel(entry: LivePresenceEntry) {
  return nameOf(entry) ?? `${entry.actorType.replaceAll('_', ' ')} collaborator ${entry.actorId.slice(-6)}`
}
</script>

<template>
  <ul
    v-if="entries.length > 0"
    class="flex items-center -space-x-1"
    role="list"
    :aria-label="`${entries.length} active collaborator${entries.length === 1 ? '' : 's'}`"
  >
    <li
      v-for="entry in visibleEntries"
      :key="entry.id"
      class="inline-flex size-7 items-center justify-center rounded-full border border-default bg-muted text-xs font-medium text-highlighted"
      :title="`${collaboratorLabel(entry)}: ${stateLabel(entry)}`"
    >
      <span aria-hidden="true">{{ initials(entry) }}</span>
      <span class="sr-only">{{ collaboratorLabel(entry) }}: {{ stateLabel(entry) }}</span>
    </li>
    <li
      v-if="hiddenCount > 0"
      class="inline-flex size-7 items-center justify-center rounded-full border border-default bg-muted text-xs font-medium text-highlighted"
      :aria-label="`${hiddenCount} more active collaborators`"
    >
      <span aria-hidden="true">+{{ hiddenCount }}</span>
      <span class="sr-only">{{ hiddenCount }} more active collaborators</span>
    </li>
  </ul>
  <p
    class="sr-only"
    role="status"
    aria-live="polite"
  >
    {{ announcement }}
  </p>
</template>
