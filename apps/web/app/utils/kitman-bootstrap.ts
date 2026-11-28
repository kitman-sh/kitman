import * as RuntimeType from '@kitman/core/runtime-type'
import type { Me, WorkspaceSelectorItem, WorkspaceSelectorPage } from '@kitman/core'
import type { KitmanQueryApi } from '../queries/kitman-query-options'
import { chooseWorkspaceContext, type ResolvedKitmanContext, type WorkspaceContextCandidate } from './team-context'

export type KitmanBootstrapApi = Pick<KitmanQueryApi, 'getMe' | 'listWorkspaceSelectorPage'>

export type KitmanBootstrapInput = {
  readonly api: KitmanBootstrapApi
  readonly routeWorkspaceId?: string
  readonly cookieWorkspaceId?: string
  readonly configuredDefaultWorkspaceId?: string
  readonly generation?: number
}

export type KitmanBootstrapResult =
  | { readonly status: 'route_not_found'; readonly resource: 'workspace' }
  | {
      readonly status: 'empty'
      readonly session: Me
      readonly workspaces: readonly WorkspaceSelectorItem[]
      readonly workspacePage: WorkspaceSelectorPage
      readonly context: ResolvedKitmanContext
    }
  | {
      readonly status: 'ready'
      readonly session: Me
      readonly scopedSession: Me
      readonly workspaces: readonly WorkspaceSelectorItem[]
      readonly workspacePage: WorkspaceSelectorPage
      readonly context: ResolvedKitmanContext & { readonly status: 'ready' }
      readonly clearWorkspaceCookie?: true
    }

export async function bootstrapKitmanContext(input: KitmanBootstrapInput): Promise<KitmanBootstrapResult> {
  const session = await input.api.getMe()

  const workspaceIncludeIds = compactIds([
    input.routeWorkspaceId,
    input.cookieWorkspaceId,
    session.activeWorkspaceId ?? session.workspaceId,
    input.configuredDefaultWorkspaceId
  ])

  const workspacePage = await input.api.listWorkspaceSelectorPage({ limit: 50, includeIds: workspaceIncludeIds })
  const workspaces = selectorItems(workspacePage)

  const workspaceChoice = chooseWorkspaceContext({
    routeWorkspaceId: input.routeWorkspaceId,
    cookieWorkspaceId: input.cookieWorkspaceId,
    activeWorkspaceId: session.activeWorkspaceId ?? session.workspaceId,
    configuredDefaultWorkspaceId: input.configuredDefaultWorkspaceId,
    accessibleWorkspaces: workspaces
  } satisfies WorkspaceContextCandidate)

  if (workspaceChoice.kind === 'route_not_found')
    return { status: 'route_not_found', resource: workspaceChoice.resource }

  if (workspaceChoice.kind === 'empty') {
    return {
      status: 'empty',
      session,
      workspaces,
      workspacePage,
      context: {
        status: 'empty',
        workspaceId: null,
        generation: input.generation ?? 0
      }
    }
  }

  const workspaceId = workspaceChoice.workspaceId

  const scopedSession = representsWorkspace(session, workspaceId) ? session : await input.api.getMe(workspaceId)

  return {
    status: 'ready',
    session,
    scopedSession,
    workspaces,
    workspacePage,
    context: {
      status: 'ready',
      workspaceId,
      workspaceSource: workspaceChoice.source,
      generation: input.generation ?? 0
    },
    ...(workspaceChoice.clearCookie === true ? { clearWorkspaceCookie: true } : undefined)
  }
}

function selectorItems<T extends { readonly id: string }>(page: {
  readonly items: readonly T[]
  readonly included: readonly T[]
}) {
  const values = new Map<string, T>()

  for (const item of [...page.items, ...page.included]) values.set(item.id, item)

  return [...values.values()]
}

function compactIds(ids: readonly (string | undefined)[]) {
  return [...new Set(ids.filter((id): id is string => RuntimeType.isString(id) && id.length > 0))]
}

function representsWorkspace(session: Me, workspaceId: string) {
  return (
    (session.activeWorkspaceId === workspaceId || session.workspaceId === workspaceId) &&
    session.workspaceRole !== undefined
  )
}
