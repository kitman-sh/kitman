import { useAtomValue } from '@effect/atom-vue'
import type { Ref } from 'vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { routeTeam, routeTeamPending, routeTeamQuery } from '~/utils/route-team'
import { teamsAtom } from '~/utils/team-atoms'

export function useRouteTeam(workspaceId: Ref<string>) {
  const route = useRoute()
  const router = useRouter()
  const read = useAtomValue(() => teamsAtom(workspaceId.value))

  const teams = computed(() =>
    (readValue(readView(read.value))?.items ?? []).filter(team => team.visibility !== 'private' || team.isMember)
  )

  const team = computed(() => routeTeam({ query: route.query, teams: teams.value }))

  return {
    teams,
    team,
    teamId: computed(() => team.value?.id ?? ''),
    pending: computed(() => routeTeamPending(route.query, readView(read.value).state !== 'loading')),
    choose: (teamKey: string | undefined) => router.replace({ query: routeTeamQuery(route.query, teamKey) })
  }
}
