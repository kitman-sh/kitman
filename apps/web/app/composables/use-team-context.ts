import { computed, ref, type Ref } from 'vue'
import { workspaceDirectoryQueryOptions } from '../queries/kitman-query-options'
import { createContextSwitchCoordinator, type ResolvedKitmanContext } from '../utils/team-context'

const workspaceCookieName = 'kitman:selected-live-workspace-id'

const contextStateKey = 'kitman:resolved-context'

export function useResolvedKitmanContext() {
  return useState<ResolvedKitmanContext>(contextStateKey, () => ({
    status: 'empty',
    workspaceId: null,
    generation: 0
  }))
}

export function useSelectedWorkspaceId() {
  const context = useResolvedKitmanContext()

  return computed(() => (context.value.status === 'ready' ? context.value.workspaceId : ''))
}

type ContextSwitchTarget = { readonly workspaceId: string }

export type ContextSwitchResult =
  | {
      readonly kind: 'committed'
      readonly generation: number
      readonly value: ResolvedKitmanContext
    }
  | { readonly kind: 'stale'; readonly generation: number }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'failed'; readonly error: unknown }

export function useTeamContextSwitcher() {
  const context = useResolvedKitmanContext()
  const queryClient = useQueryClient()
  const api = useKitmanQueryApi()
  const switchGeneration = useState('kitman:context-switch-generation', () => 0)

  const isHttps = useRequestURL().protocol === 'https:'

  const workspaceCookie = useCookie<string | null>(workspaceCookieName, {
    default: () => null,
    sameSite: 'lax',
    secure: isHttps
  })

  const switching = ref(false)
  const error = ref<unknown>(null)
  let pendingCount = 0

  const coordinator = createContextSwitchCoordinator<ContextSwitchTarget, ResolvedKitmanContext>({
    nextGeneration: () => ++switchGeneration.value,
    isCurrentGeneration: generation => generation === switchGeneration.value,
    currentGeneration: () => switchGeneration.value,
    validate: async target => {
      const workspacePage = await queryClient.fetchQuery(
        workspaceDirectoryQueryOptions({
          api,
          includeIds: [target.workspaceId]
        })
      )

      const workspaces = selectorPageItems(workspacePage)

      if (!workspaces.some(workspace => workspace.id === target.workspaceId)) {
        throw new ContextSwitchError()
      }

      return {
        status: 'ready',
        workspaceId: target.workspaceId,
        workspaceSource: 'cookie',
        generation: context.value.generation
      }
    },
    commit: value => {
      if (value.status !== 'ready') return

      const next = {
        ...value,
        generation: context.value.generation + 1
      }

      context.value = next
      persistContext(next, workspaceCookie)
    }
  })

  async function run(target: ContextSwitchTarget, unchanged: boolean): Promise<ContextSwitchResult> {
    if (unchanged) return { kind: 'unchanged' }

    error.value = null
    pendingCount += 1
    switching.value = true

    try {
      return await coordinator.switch(target)
    } catch (switchError) {
      error.value = switchError

      return { kind: 'failed', error: switchError }
    } finally {
      pendingCount -= 1

      if (pendingCount === 0) switching.value = false
    }
  }

  return {
    switching,
    error,
    switchWorkspace: (workspaceId: string) =>
      run({ workspaceId }, context.value.status === 'ready' && context.value.workspaceId === workspaceId),
    clearScope: (status: 'forbidden' | 'degraded') => {
      context.value = {
        status,
        workspaceId: null,
        generation: context.value.generation + 1
      }
      workspaceCookie.value = null

      if (import.meta.client) window.localStorage.removeItem(workspaceCookieName)
    }
  }
}

function selectorPageItems<T extends { readonly id: string }>(page: {
  readonly items: readonly T[]
  readonly included: readonly T[]
}) {
  return [...new Map([...page.items, ...page.included].map(item => [item.id, item])).values()]
}

function persistContext(
  context: Extract<ResolvedKitmanContext, { readonly status: 'ready' }>,
  workspaceCookie: Ref<string | null>
) {
  workspaceCookie.value = context.workspaceId

  if (import.meta.client) window.localStorage.setItem(workspaceCookieName, context.workspaceId)
}

class ContextSwitchError extends Error {
  constructor() {
    super('Unable to validate workspace context')
    this.name = 'ContextSwitchError'
  }
}
