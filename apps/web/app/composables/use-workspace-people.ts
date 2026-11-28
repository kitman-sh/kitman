import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { teamAtom, teamsAtom } from '~/utils/team-atoms'

/** The Workspace's people: a Team's members and everyone else in the Workspace. */
export function useWorkspacePeople(workspaceId: () => string) {
  const teams = useAtomValue(() => teamsAtom(workspaceId()))

  const firstTeamId = computed(() => readValue(readView(teams.value))?.items[0]?.id ?? '')

  const team = useAtomValue(() => teamAtom(workspaceId())(firstTeamId.value))

  return computed(() => {
    const detail = firstTeamId.value === '' ? undefined : readValue(readView(team.value))

    return [...(detail?.members ?? []), ...(detail?.nonMembers ?? [])]
  })
}
