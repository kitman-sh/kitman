<script setup lang="ts">
/** Chooses, for this page alone, the Team whose layer it shows; the choice lives in the URL. */
const props = defineProps<{
  readonly teams: readonly { readonly key: string; readonly name: string }[]
  readonly teamKey: string | undefined
  /** What the page shows without a Team; leave out when the page needs one. */
  readonly workspaceLabel?: string
  /** The route's Team is still being looked up. */
  readonly pending?: boolean
}>()

const emit = defineEmits<{ choose: [teamKey: string | undefined] }>()

const workspaceValue = '__workspace__'

const items = computed(() => [
  ...(props.workspaceLabel === undefined ? [] : [{ label: props.workspaceLabel, value: workspaceValue }]),
  ...props.teams.map(team => ({ label: team.name, value: team.key }))
])

const chosen = computed(() =>
  props.pending ? undefined : (props.teamKey ?? (props.workspaceLabel === undefined ? undefined : workspaceValue))
)
</script>

<template>
  <USelect
    :model-value="chosen"
    :items="items"
    icon="i-lucide-folder-kanban"
    placeholder="Choose a Team"
    :loading="pending"
    :disabled="pending"
    aria-label="Team"
    class="w-56"
    @update:model-value="value => emit('choose', value === workspaceValue ? undefined : value)"
  />
</template>
