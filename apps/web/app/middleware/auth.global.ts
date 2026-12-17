import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { authSessionQueryKey, authSessionQueryOptions } from '../queries/kitman-query-options'
import { createKitmanQueryApi } from '../queries/kitman-query-api'
import { BrowserRequestError } from '../utils/browser-request'
import { bootstrapKitmanContext } from '../utils/kitman-bootstrap'
import { prepareQueryClientForSsr } from '../utils/query-payload-bounds'
import { serverApiBaseUrl } from '../utils/server-api-base-url'
import { useAuthBoundary } from '../composables/use-auth-boundary'
import { useResolvedKitmanContext, useSelectedWorkspaceId } from '../composables/use-team-context'

const workspaceCookieName = 'kitman:selected-live-workspace-id'

/** Retired team-selector preference; only cleared. */
const retiredTeamPreferenceName = 'kitman:selected-live-team-id'

// Fetch never gives up on an API that stopped answering; this degrades the page before Bun's 10 s idle cut drops it.
const ssrBootstrapTimeoutMs = 8_000

export default defineNuxtRouteMiddleware(async to => {
  if (to.path === '/login') return

  const config = useRuntimeConfig()
  const resolvedContext = useResolvedKitmanContext()
  const selectedWorkspaceId = useSelectedWorkspaceId()

  const isHttps = useRequestURL().protocol === 'https:'

  const workspaceCookie = useCookie<string | null>(workspaceCookieName, {
    default: () => null,
    sameSite: 'lax',
    secure: isHttps
  })

  const retiredTeamCookie = useCookie<string | null>(retiredTeamPreferenceName, {
    default: () => null,
    sameSite: 'lax',
    secure: isHttps
  })

  if (retiredTeamCookie.value !== null) retiredTeamCookie.value = null

  if (import.meta.client) window.localStorage.removeItem(retiredTeamPreferenceName)

  const queryClient = useQueryClient()
  const authBoundary = useAuthBoundary()

  if (import.meta.server) {
    const baseUrl = serverApiBaseUrl(config)

    if (!baseUrl) return

    const requestHeaders = useRequestHeaders(['cookie'])

    try {
      const bootstrap = await bootstrapKitmanContext({
        api: createKitmanQueryApi({
          baseUrl,
          cookieHeader: requestHeaders.cookie,
          signal: AbortSignal.timeout(ssrBootstrapTimeoutMs)
        }),
        routeWorkspaceId: routeContextCandidate(to.params, 'workspaceId'),
        cookieWorkspaceId: workspaceCookie.value ?? undefined,
        configuredDefaultWorkspaceId: config.public.kitmanDefaultWorkspaceId || undefined,
        generation: resolvedContext.value.generation
      })

      if (bootstrap.status === 'route_not_found') {
        setResponseStatus(404)
        throw createError({ statusCode: 404, statusMessage: `${bootstrap.resource} context not found` })
      }

      authBoundary.observe(bootstrap.session)
      queryClient.setQueryData(authSessionQueryKey(), bootstrap.session)
      queryClient.setQueryData(
        workspaceDirectoryQueryKey(
          bootstrap.context.status === 'ready' && bootstrap.context.workspaceId ? [bootstrap.context.workspaceId] : []
        ),
        bootstrap.workspacePage
      )
      prepareQueryClientForSsr(queryClient)

      resolvedContext.value = bootstrap.context

      if (bootstrap.status === 'empty') return

      queryClient.setQueryData(authSessionQueryKey(bootstrap.context.workspaceId), bootstrap.scopedSession)
      prepareQueryClientForSsr(queryClient)

      if (bootstrap.clearWorkspaceCookie === true) workspaceCookie.value = null

      return
    } catch (error) {
      if (isNuxtError(error) && error.statusCode === 404) throw error

      const status = bootstrapFailureStatus(error)

      if (status === 401) {
        resolvedContext.value = degradedContext('degraded', resolvedContext.value.generation)

        return navigateTo({ path: '/login', query: { redirect: to.fullPath } })
      }

      resolvedContext.value = degradedContext(
        status === 403 ? 'forbidden' : 'degraded',
        resolvedContext.value.generation
      )
      setResponseStatus(status)

      return
    }
  }

  const authOptions = authSessionQueryOptions({
    api: useKitmanQueryApi(),
    workspaceId: selectedWorkspaceId.value || undefined
  })

  try {
    const session = await queryClient.fetchQuery(authOptions)

    if (authBoundary.observe(session)) {
      return navigateTo({ path: '/login', query: { redirect: to.fullPath } })
    }
  } catch (error) {
    if (bootstrapFailureStatus(error) !== 401) return

    authBoundary.clear()

    return navigateTo({ path: '/login', query: { redirect: to.fullPath } })
  }
})

function workspaceDirectoryQueryKey(includeIds: readonly string[]) {
  return ['kitman', 'scope-directory', 'workspaces', [...includeIds].sort()] as const
}

type RouteContextParams = { readonly [parameter: string]: JsonValue }

function routeContextCandidate(params: RouteContextParams, name: 'workspaceId') {
  const value = params[name]

  return RuntimeType.isString(value) && value.length > 0 ? value : undefined
}

function degradedContext(status: 'forbidden' | 'degraded', generation: number) {
  return {
    status,
    workspaceId: null,
    generation
  } as const
}

function bootstrapFailureStatus<ErrorType>(error: ErrorType) {
  if (error instanceof BrowserRequestError && error.status !== undefined) return error.status

  if (error !== null && RuntimeType.isObject(error) && 'status' in error && RuntimeType.isNumber(error.status)) {
    return error.status
  }

  return 503
}

function isNuxtError<ErrorType>(error: ErrorType): error is ErrorType & { readonly statusCode: number } {
  return (
    error !== null && RuntimeType.isObject(error) && 'statusCode' in error && RuntimeType.isNumber(error.statusCode)
  )
}
