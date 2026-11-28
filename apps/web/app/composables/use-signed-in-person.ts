import type { Ref } from 'vue'

/** The person signed in to the Workspace: a delegated agent's person, and no one for an autonomous agent. */
export function useSignedInPersonId(workspaceId: Readonly<Ref<string>>) {
  const session = useAuthSessionQuery(workspaceId)

  return computed(() => {
    const me = session.data.value

    return me?.actorType === 'human'
      ? me.userId
      : me?.actorType === 'delegated_agent'
        ? me.delegatedByUserId
        : undefined
  })
}
