<script setup lang="ts">
import type { SavedView } from '@kitman-sh/sdk/effect'
import { starSavedViewAtom } from '~/utils/saved-view-atoms'

const props = defineProps<{ workspaceId: string; view: Pick<SavedView, 'id' | 'name' | 'starredAt'> }>()

const star = useAtomAction(starSavedViewAtom)

const toast = useToast()

const starred = computed(() => props.view.starredAt !== undefined)

const toggle = () =>
  star.run({ workspaceId: props.workspaceId, viewId: props.view.id, starred: !starred.value }).then(done => {
    if (!done) toast.add({ title: `${props.view.name} was not changed`, description: star.failure.value, color: 'error' })
  })
</script>

<template>
  <UTooltip :text="starred ? 'Remove from Favourites' : 'Add to Favourites'">
    <UButton
      icon="i-lucide-star"
      size="xs"
      :color="starred ? 'primary' : 'neutral'"
      variant="ghost"
      :aria-label="`Favourite ${view.name}`"
      :aria-pressed="starred"
      :loading="star.pending.value"
      @click="toggle"
    />
  </UTooltip>
</template>
