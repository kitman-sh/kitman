<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { NavigationTeam, NavigationView } from '~~/shared/types/route-contract'
import { readValue, readView } from '~/utils/kitman-atoms'
import { savedViewsAtom } from '~/utils/saved-view-atoms'
import { teamsAtom } from '~/utils/team-atoms'

/** Reads, in the browser, the Teams and Saved Views the sidebar lists. */
const props = defineProps<{ workspaceId: string }>()

const emit = defineEmits<{
  change: [
    directory: {
      readonly teams: readonly NavigationTeam[]
      readonly accessibleTeams: readonly NavigationTeam[]
      readonly views: readonly NavigationView[]
    }
  ]
}>()

const teams = useAtomValue(() => teamsAtom(props.workspaceId))

const views = useAtomValue(() => savedViewsAtom(props.workspaceId))

watchEffect(() => {
  const accessibleTeams = readValue(readView(teams.value))?.items ?? []

  emit('change', {
    teams: accessibleTeams.filter(team => team.isMember),
    accessibleTeams,
    views: readValue(readView(views.value))?.items ?? []
  })
})
</script>

<template>
  <span hidden />
</template>
