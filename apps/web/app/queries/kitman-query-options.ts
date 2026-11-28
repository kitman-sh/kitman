import * as RuntimeType from '@kitman/core/runtime-type'
import type { Me, TeamSelectorPage, WorkspaceSelectorPage } from '@kitman/core'
import { ScopeDirectoryIdMaximum } from '@kitman/core/browser'

// The Nuxt Query module owns the QueryClient. Keeping this identity helper local avoids
// creating a second client dependency at the query-contract boundary.
function queryOptions<T extends object>(options: T): T {
  return options
}

export type KitmanQueryApi = {
  readonly getMe: (workspaceId?: string, signal?: AbortSignal) => Promise<Me>
  readonly listWorkspaceSelectorPage: (
    input?: ScopeDirectoryRequest,
    signal?: AbortSignal
  ) => Promise<WorkspaceSelectorPage>
  readonly listTeamSelectorPage: (
    input: ScopeDirectoryRequest & { readonly workspaceId: string },
    signal?: AbortSignal
  ) => Promise<TeamSelectorPage>
}

export type ScopeDirectoryRequest = {
  readonly limit?: number
  readonly cursor?: string
  readonly includeIds?: readonly string[]
}

export function authSessionQueryKey(workspaceId?: string) {
  return workspaceId === undefined || workspaceId.length === 0
    ? (['kitman', 'auth-session', 'unscoped'] as const)
    : (['kitman', 'auth-session', workspaceId] as const)
}

export function authSessionQueryOptions(input: { readonly api: KitmanQueryApi; readonly workspaceId?: string }) {
  return queryOptions({
    queryKey: authSessionQueryKey(input.workspaceId),
    queryFn: ({ signal }: { readonly signal?: AbortSignal }) => input.api.getMe(input.workspaceId, signal),
    staleTime: 30_000,
    retry: false
  })
}

export function workspaceDirectoryQueryOptions(input: {
  readonly api: KitmanQueryApi
  readonly includeIds?: readonly string[]
}) {
  const includeIds = normalizedIncludeIds(input.includeIds)

  return queryOptions({
    queryKey: ['kitman', 'scope-directory', 'workspaces', includeIds] as const,
    queryFn: ({ signal }: { readonly signal?: AbortSignal }) =>
      input.api.listWorkspaceSelectorPage({ limit: 50, includeIds }, signal),
    staleTime: 5 * 60_000,
    retry: false
  })
}

export function teamDirectoryQueryOptions(input: {
  readonly api: KitmanQueryApi
  readonly workspaceId: string
  readonly includeIds?: readonly string[]
}) {
  const includeIds = normalizedIncludeIds(input.includeIds)

  return queryOptions({
    queryKey: ['kitman', 'scope-directory', 'workspaces', input.workspaceId, 'teams', includeIds] as const,
    queryFn: ({ signal }: { readonly signal?: AbortSignal }) =>
      input.api.listTeamSelectorPage({ workspaceId: input.workspaceId, limit: 50, includeIds }, signal),
    staleTime: 5 * 60_000,
    retry: false
  })
}

function normalizedIncludeIds(ids: readonly string[] | undefined) {
  return [
    ...new Set(
      (ids ?? []).filter(
        (id): id is string => RuntimeType.isString(id) && id.length > 0 && id.length <= ScopeDirectoryIdMaximum
      )
    )
  ].sort()
}
