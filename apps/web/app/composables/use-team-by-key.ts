import { useAtomValue } from '@effect/atom-vue'
import { readView, type ReadView } from '~/utils/kitman-atoms'
import { teamsAtom } from '~/utils/team-atoms'
import type { TeamList } from '@kitman-sh/sdk/effect'

type Team = TeamList['items'][number]

/** The Workspace's Team with `key`; once found, follows that Team through key changes by putting its new key in the URL. */
export function useTeamByKey(workspaceId: () => string, key: () => string, path: (key: string) => string) {
  const teams = useAtomValue(() => teamsAtom(workspaceId()))
  const teamId = ref<string>()
  const router = useRouter()

  const view = computed((): ReadView<Team | undefined> => {
    const list = readView(teams.value)

    if (list.state === 'loading' || list.state === 'failed') return list

    const team =
      list.value.items.find(item => item.id === teamId.value) ?? list.value.items.find(item => item.key === key())

    return list.state === 'stale'
      ? { state: 'stale', value: team, message: list.message }
      : { state: 'ready', value: team, refreshing: list.refreshing }
  })

  watch(view, current => {
    const team = current.state === 'ready' || current.state === 'stale' ? current.value : undefined

    if (team === undefined) return

    teamId.value = team.id

    if (team.key !== key()) void router.replace(path(team.key))
  })

  return view
}
