export type WorkspaceContextSource = 'route' | 'cookie' | 'session' | 'configured_default' | 'first_accessible'

export type ResolvedKitmanContext =
  | {
      readonly status: 'ready'
      readonly workspaceId: string
      readonly workspaceSource: WorkspaceContextSource
      readonly generation: number
    }
  | {
      readonly status: 'empty' | 'forbidden' | 'degraded'
      readonly workspaceId: string | null
      readonly generation: number
    }

export type WorkspaceContextCandidate = {
  readonly routeWorkspaceId?: string
  readonly cookieWorkspaceId?: string
  readonly activeWorkspaceId?: string
  readonly configuredDefaultWorkspaceId?: string
  readonly accessibleWorkspaces: readonly { readonly id: string }[]
}

export type WorkspaceChoice =
  | { readonly kind: 'route_not_found'; readonly resource: 'workspace' }
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'ready'
      readonly workspaceId: string
      readonly source: WorkspaceContextSource
      readonly clearCookie?: true
    }

export function chooseWorkspaceContext(input: WorkspaceContextCandidate): WorkspaceChoice {
  const accessibleIds = new Set(input.accessibleWorkspaces.map(workspace => workspace.id))

  if (input.routeWorkspaceId !== undefined && !accessibleIds.has(input.routeWorkspaceId)) {
    return { kind: 'route_not_found', resource: 'workspace' }
  }

  if (accessibleIds.size === 0) return { kind: 'empty' }

  const candidates: readonly [string | undefined, WorkspaceContextSource][] = [
    [input.routeWorkspaceId, 'route'],
    [input.cookieWorkspaceId, 'cookie'],
    [input.activeWorkspaceId, 'session'],
    [input.configuredDefaultWorkspaceId, 'configured_default']
  ]

  for (const [candidate, source] of candidates) {
    if (candidate !== undefined && candidate.length > 0 && accessibleIds.has(candidate)) {
      return {
        kind: 'ready',
        workspaceId: candidate,
        source,
        ...(source !== 'route' && input.cookieWorkspaceId !== undefined && !accessibleIds.has(input.cookieWorkspaceId)
          ? { clearCookie: true }
          : undefined)
      }
    }
  }

  const firstWorkspace = input.accessibleWorkspaces.at(0)

  if (firstWorkspace === undefined) return { kind: 'empty' }

  return {
    kind: 'ready',
    workspaceId: firstWorkspace.id,
    source: 'first_accessible',
    ...(input.cookieWorkspaceId !== undefined && !accessibleIds.has(input.cookieWorkspaceId)
      ? { clearCookie: true }
      : undefined)
  }
}

export function createContextSwitchCoordinator<TCandidate, TValue = TCandidate>(input: {
  readonly validate: (candidate: TCandidate) => Promise<TValue>
  readonly commit: (value: TValue) => void
  readonly nextGeneration?: () => number
  readonly isCurrentGeneration?: (generation: number) => boolean
  readonly currentGeneration?: () => number
}) {
  let generation = 0

  return {
    switch: async (candidate: TCandidate) => {
      const requestedGeneration = input.nextGeneration?.() ?? ++generation
      const value = await input.validate(candidate)
      const isCurrent = input.isCurrentGeneration?.(requestedGeneration) ?? requestedGeneration === generation

      if (!isCurrent) return { kind: 'stale' as const, generation: requestedGeneration }

      input.commit(value)

      return { kind: 'committed' as const, generation: requestedGeneration, value }
    },
    generation: () => input.currentGeneration?.() ?? generation
  }
}
