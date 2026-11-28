import type { Me, TeamSelectorPage, WorkspaceSelectorPage } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { createServer } from 'node:net'
import { describe, expect, test } from 'vitest'
import { createKitmanQueryApi } from './kitman-query-api'

// SAFETY: the client passes the session through without reading it.
const session = {} as Me

// SAFETY: an empty directory page; the schema treats the missing optional fields as absent.
const workspacePage = { items: [], included: [], pageInfo: { hasNextPage: false } } as WorkspaceSelectorPage

// SAFETY: an empty directory page; the schema treats the missing optional fields as absent.
const teamPage = { items: [], included: [], pageInfo: { hasNextPage: false } } as TeamSelectorPage

type Call = { readonly url: string; readonly init: RequestInit | undefined }

function api(input: Parameters<typeof createKitmanQueryApi>[0], body: (url: URL) => object = route) {
  const calls: Call[] = []

  const fetchImpl: typeof fetch = async (resource, init) => {
    const url = resource instanceof Request ? resource.url : resource instanceof URL ? resource.href : resource
    calls.push({ url, init })

    return Response.json(body(new URL(url)))
  }

  return { api: createKitmanQueryApi(input, fetchImpl), calls }
}

function route(url: URL) {
  if (url.pathname === '/v1/me') return session

  return url.pathname.endsWith('/teams') ? teamPage : workspacePage
}

describe('request-scoped Kitman query transport', () => {
  test('forwards only the incoming cookie on the server transport', async () => {
    const fixture = api({ baseUrl: 'https://internal-api.kitman.test', cookieHeader: 'session=one' })
    const signal = new AbortController().signal

    await fixture.api.getMe('workspace-1', signal)
    await fixture.api.listWorkspaceSelectorPage({}, signal)

    expect(fixture.calls).toEqual([
      {
        url: 'https://internal-api.kitman.test/v1/me?workspaceId=workspace-1',
        init: { credentials: 'include', signal, headers: { cookie: 'session=one' } }
      },
      {
        url: 'https://internal-api.kitman.test/v1/scope-directory/workspaces',
        init: { credentials: 'include', signal, headers: { cookie: 'session=one' } }
      }
    ])
  })

  test('uses credentials without copying browser cookie headers', async () => {
    const fixture = api({ baseUrl: 'https://api.kitman.test' })
    const signal = new AbortController().signal

    await fixture.api.listTeamSelectorPage(
      { workspaceId: 'workspace-1', limit: 50, cursor: 'opaque-cursor', includeIds: ['team,1001', 'team-2'] },
      signal
    )

    expect(fixture.calls).toHaveLength(1)
    expect(fixture.calls[0]?.init).toEqual({ credentials: 'include', signal })

    const url = new URL(fixture.calls[0]?.url ?? '')
    expect(url.pathname).toBe('/v1/scope-directory/workspaces/workspace-1/teams')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '50',
      cursor: 'opaque-cursor',
      includeIds: '["team,1001","team-2"]'
    })
  })

  test('strictly parses directory responses before returning cacheable data', async () => {
    const fixture = api({ baseUrl: 'https://api.kitman.test' }, () => ({
      items: [{ id: 'team-1', workspaceId: 'workspace-2', name: 'Wrong workspace' }],
      included: [],
      pageInfo: { hasNextPage: false },
      unexpected: true
    }))

    await expect(fixture.api.listTeamSelectorPage({ workspaceId: 'workspace-1' })).rejects.toThrow(
      'Invalid team directory response'
    )
  })

  test('gives up on an API that never answers when its signal ends', async () => {
    const silent = createServer(() => {})
    await new Promise<void>(resolve => silent.listen(0, '127.0.0.1', resolve))
    const address = silent.address()
    const port = RuntimeType.isObject(address) ? address.port : 0

    try {
      const api = createKitmanQueryApi({ baseUrl: `http://127.0.0.1:${port}`, signal: AbortSignal.timeout(100) })

      await expect(api.getMe()).rejects.toThrow('Couldn’t reach Kitman')
    } finally {
      silent.close()
    }
  }, 5_000)
})
