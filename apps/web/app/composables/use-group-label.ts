import { missionCopy } from '~~/shared/types/mission-copy'
import { useAtomValue } from '@effect/atom-vue'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { missionsAtom } from '~/utils/missions'
import { readValue, readView } from '~/utils/kitman-atoms'
import { repositoriesAtom } from '~/utils/task-atoms'
import { deliveryStatusLabels } from '~/utils/task-delivery'
import type { Grouping } from '~/utils/task-query'
import { priorityLabel } from '~/utils/task-view'

const named = (items: readonly { readonly id: string; readonly name: string }[] | undefined, id: string) =>
  items?.find(item => item.id === id)?.name

/** The heading of a group of Task rows, named from the Workspace's people, repositories and Projects. */
export function useGroupLabel(workspaceId: () => string) {
  const people = useWorkspacePeople(workspaceId)

  const repositories = useAtomValue(() => repositoriesAtom(workspaceId()))

  const projects = useAtomValue(() => missionsAtom(workspaceId()))

  return (grouping: Grouping, key: string, task: TeamTask) => {
    const projectList = readValue(readView(projects.value))?.items

    switch (grouping) {
      case 'none':
        return 'All Tasks'
      case 'state':
        return task.state.name
      case 'type':
        return task.type.name
      case 'priority':
        return priorityLabel(task.priority)
      case 'assignee':
        return key === 'none' ? 'No assignee' : (named(people.value, key) ?? 'Someone')
      case 'repository':
        return key === 'none'
          ? 'No repository'
          : (named(readValue(readView(repositories.value))?.items, key) ?? 'A repository')
      case 'project':
        return key === 'none'
          ? `No ${missionCopy.nounLower}`
          : (named(projectList, key) ?? `An ${missionCopy.nounLower}`)
      case 'milestone':
        return key === 'none'
          ? 'No milestone'
          : (named(
              projectList?.flatMap(project => project.milestones),
              key
            ) ?? 'A milestone')
      case 'delivery':
        return task.delivery === undefined ? 'Not merged' : deliveryStatusLabels[task.delivery.status]
    }
  }
}
