<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { ownerItems, WorkspaceOwner } from '~/utils/owner-atoms'
import { teamsAtom } from '~/utils/team-atoms'

const props = defineProps<{
  readonly workspaceId: string
  /** The owning Team; the Workspace without one. */
  readonly owner?: string | undefined
  readonly label: string
  readonly disabled?: boolean
}>()

const emit = defineEmits<{ move: [team: string | null] }>()

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const items = computed(() => ownerItems(readValue(readView(teams.value))?.items ?? []))

const selected = computed({
  get: () => props.owner ?? WorkspaceOwner,
  set: value => {
    if (value !== (props.owner ?? WorkspaceOwner)) emit('move', value === WorkspaceOwner ? null : value)
  }
})
</script>

<template>
  <USelect
    v-model="selected"
    :items="items"
    :aria-label="label"
    :disabled="disabled"
    icon="i-lucide-user-round-pen"
    color="neutral"
    variant="ghost"
    size="xs"
    class="w-40"
  />
</template>
