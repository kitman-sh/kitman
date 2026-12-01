import type { ActorType } from '@kitman/core'

/** Names an actor: a person by their name in the Workspace, an agent as one. */
export function useActorName(workspaceId: () => string) {
  const people = useWorkspacePeople(workspaceId)

  return (actorId: string, actorType: ActorType = 'human') =>
    actorType === 'human' ? (people.value.find(person => person.id === actorId)?.name ?? 'someone') : 'an agent'
}
