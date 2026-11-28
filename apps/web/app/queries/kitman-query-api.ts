import type { Me, TeamSelectorPage, WorkspaceSelectorPage } from '@kitman/core'
import { parseTeamSelectorPage, parseWorkspaceSelectorPage } from '@kitman/core/browser'
import { browserFetchJson } from '../utils/browser-request'
import { kitmanApiUrl } from '../composables/use-kitman-api'
import type { KitmanQueryApi } from './kitman-query-options'

/** `signal`, when given, ends every call this API makes, alongside each call's own signal. */
export function createKitmanQueryApi(
  input: { readonly baseUrl: string; readonly cookieHeader?: string; readonly signal?: AbortSignal },
  fetchImpl: typeof fetch = fetch
): KitmanQueryApi {
  const get = <Value>(
    operation: string,
    path: string,
    query: { readonly [name: string]: string | number | undefined },
    callSignal?: AbortSignal
  ) => {
    const signal =
      input.signal === undefined || callSignal === undefined
        ? (input.signal ?? callSignal)
        : AbortSignal.any([input.signal, callSignal])

    return browserFetchJson<Value>(
      operation,
      kitmanApiUrl(input.baseUrl, path, query),
      {
        credentials: 'include',
        ...(signal === undefined ? undefined : { signal }),
        ...(input.cookieHeader === undefined || input.cookieHeader.length === 0
          ? undefined
          : { headers: { cookie: input.cookieHeader } })
      },
      fetchImpl
    )
  }

  return {
    getMe: (workspaceId, signal) =>
      get<Me>('getMe', '/v1/me', { workspaceId: workspaceId === '' ? undefined : workspaceId }, signal),
    listWorkspaceSelectorPage: async (request = {}, signal) =>
      parseWorkspaceSelectorPage(
        await get<WorkspaceSelectorPage>(
          'listWorkspaceSelectorPage',
          '/v1/scope-directory/workspaces',
          directoryQuery(request),
          signal
        )
      ),
    listTeamSelectorPage: async (request, signal) => {
      const page = await get<TeamSelectorPage>(
        'listTeamSelectorPage',
        `/v1/scope-directory/workspaces/${encodeURIComponent(request.workspaceId)}/teams`,
        directoryQuery(request),
        signal
      )

      try {
        return parseTeamSelectorPage(page, request.workspaceId)
      } catch (error) {
        throw new Error('Invalid team directory response', { cause: error })
      }
    }
  }
}

function directoryQuery(request: {
  readonly limit?: number
  readonly cursor?: string
  readonly includeIds?: readonly string[]
}) {
  return {
    limit: request.limit,
    cursor: request.cursor,
    includeIds:
      request.includeIds === undefined || request.includeIds.length === 0
        ? undefined
        : JSON.stringify(request.includeIds)
  }
}
