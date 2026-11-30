import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const head = '562e173be03b8ff2efb05345d12df18815438a4b'

const url = 'https://gitlab.com/acme/kitman/platform/-/merge_requests/591'

type Recorded = { readonly method: string; readonly url: string; readonly body?: unknown }

const changeRequest = {
  id: 'cr-591',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  taskIds: [],
  repoBindingId: 'repo-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme/kitman',
  repositoryName: 'platform',
  providerRepositoryId: '1',
  url,
  externalId: '591',
  title: 'Add Approve',
  sourceBranch: 'kitman/KIT-1',
  targetBranch: 'master',
  status: 'open',
  draft: false,
  providerMetadata: { headCommitSha: head },
  lastObservedAt: '2026-11-11T12:00:00.000Z',
  createdByActorType: 'agent',
  createdByActorId: 'run:build-1',
  createdAt: '2026-11-11T12:00:00.000Z',
  updatedAt: '2026-11-11T12:00:00.000Z'
}

const mergeRevision = 'f1e2d3c4b5a697887766554433221100ffeeddcc'

const mergedChangeRequest = {
  ...changeRequest,
  id: 'cr-590',
  externalId: '590',
  url: url.replace('/591', '/590'),
  title: 'Add Show',
  status: 'merged',
  mergeRevision
}

const review = {
  id: 'review-1',
  workspaceId: 'workspace-1',
  changeRequestId: 'cr-591',
  reviewerActorType: 'human',
  reviewerActorId: 'user-1',
  headCommitSha: head,
  providerActionRefs: [],
  createdAt: '2026-11-11T12:00:00.000Z',
  updatedAt: '2026-11-11T12:00:00.000Z',
  outcome: 'approved',
  summary: 'Approved.'
}

const fakeApi = (refusal?: string, forge: { readonly head?: string; readonly unreadable?: true } = {}) => {
  const requests: Recorded[] = []

  const fetch = fakeFetch((requested, init) => {
    const method = init?.method ?? 'GET'
    const body = jsonBody(init)
    requests.push({ method, url: requested, ...(body === undefined ? undefined : { body }) })
    const path = new URL(requested).pathname

    if (path === '/v1/workspaces/workspace-1/teams')
      return Response.json({
        items: [
          { id: 'team-0', key: 'OPS' },
          { id: 'team-1', key: 'KIT' }
        ]
      })

    if (path === '/v1/teams/team-0/change-requests') return Response.json({ items: [] })

    if (path === '/v1/teams/team-1/change-requests') {
      const status = new URL(requested).searchParams.get('status')

      if (status === 'merged') return Response.json({ items: [mergedChangeRequest] })

      return Response.json({ items: status === 'open' ? [changeRequest] : [] })
    }

    if (path === '/v1/change-requests/cr-590') return Response.json(mergedChangeRequest)

    if (method === 'POST' && path === '/v1/change-requests/cr-591/refresh')
      return forge.unreadable
        ? Response.json({ error: { message: 'GitLab refresh credentials are unavailable' } }, { status: 400 })
        : Response.json({ ...changeRequest, providerMetadata: { headCommitSha: forge.head ?? head } })

    if (path === '/v1/change-requests/cr-591') return Response.json(changeRequest)

    if (method === 'POST' && path === '/v1/change-requests/cr-591/reviews')
      return refusal === undefined
        ? Response.json(review)
        : Response.json({ error: { message: refusal } }, { status: 400 })

    return new Response('not found', { status: 404 })
  })

  return { fetch, requests }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const kitman = (args: readonly string[], fetch: typeof globalThis.fetch) =>
  runEffect([...args, '--api-url', apiUrl]).pipe(withFetch(fetch))

const reviews = (requests: readonly Recorded[]) =>
  requests.flatMap(request => (request.method === 'POST' && request.url.endsWith('/reviews') ? [request.body] : []))

describe('kitman cr', () => {
  it.live('approves the head Kitman last saw of a ChangeRequest named by its URL or id', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['cr', 'approve', url], api.fetch)
        yield* kitman(['cr', 'approve', 'cr-591', '--summary', 'Read it all.'], api.fetch)

        expect(reviews(api.requests)).toEqual([
          { outcome: 'approved', summary: 'Approved 562e173be03b with the Kitman CLI.', headCommitSha: head },
          { outcome: 'approved', summary: 'Read it all.', headCommitSha: head }
        ])
        expect(yield* logged).toContain('Approved 562e173be03b of Add Approve')
      })
    )
  )

  it.live("approves the forge's head when Kitman's copy lags it", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const pushed = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
        const api = fakeApi(undefined, { head: pushed })

        yield* kitman(['cr', 'approve', 'cr-591'], api.fetch)

        expect(reviews(api.requests)).toEqual([
          { outcome: 'approved', summary: 'Approved aaaaaaaaaaaa with the Kitman CLI.', headCommitSha: pushed }
        ])
      })
    )
  )

  it.live('approves the head Kitman last saw when the forge cannot be read', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi(undefined, { unreadable: true })

        yield* kitman(['cr', 'approve', 'cr-591'], api.fetch)

        expect(reviews(api.requests)).toEqual([
          { outcome: 'approved', summary: 'Approved 562e173be03b with the Kitman CLI.', headCommitSha: head }
        ])
      })
    )
  )

  it.live('requests changes with the words given', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        expect(yield* failureMessage(kitman(['cr', 'request-changes', 'cr-591'], api.fetch))).toBe(
          'Say what should change with --summary <text>'
        )

        yield* kitman(['cr', 'request-changes', 'cr-591', '--summary', 'Handle a closed ChangeRequest.'], api.fetch)

        expect(reviews(api.requests)).toEqual([
          { outcome: 'changes_requested', summary: 'Handle a closed ChangeRequest.', headCommitSha: head }
        ])
        expect(yield* logged).toContain('Requested changes to 562e173be03b of Add Approve')
      })
    )
  )

  it.live('says why the API refused an approval, as it refuses an agent or a tool acting for a person', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        const refusal =
          'Only a person can approve a ChangeRequest; an agent or a tool acting for a person cannot, because it may be working in the Run that wrote it'

        expect(yield* failureMessage(kitman(['cr', 'approve', 'cr-591'], fakeApi(refusal).fetch))).toContain(refusal)
      })
    )
  )

  it.live('shows a merged ChangeRequest with the revision it merged as, named by its id or URL', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['cr', 'show', 'cr-590'], api.fetch)
        yield* kitman(['cr', 'show', mergedChangeRequest.url], api.fetch)

        const shown = yield* logged

        expect(shown).toContain('Add Show')
        expect(shown).toContain('merged')
        expect(shown).toContain('kitman/KIT-1 -> master')
        expect(shown).toContain(`Merged as: ${mergeRevision}`)
        expect(shown).toContain(`Head:      ${head}`)
      })
    )
  )

  it.live('shows an open ChangeRequest without a merge revision, and the whole of it as JSON', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = fakeApi()

        yield* kitman(['cr', 'show', 'cr-591'], api.fetch)
        expect(yield* logged).not.toContain('Merged as')

        yield* kitman(['cr', 'show', 'cr-590', '--json'], api.fetch)
        expect(yield* logged).toContain(`"mergeRevision": "${mergeRevision}"`)
      })
    )
  )

  it.live('says no ChangeRequest has a URL it cannot find', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn

        expect(yield* failureMessage(kitman(['cr', 'approve', `${url.slice(0, -3)}999`], fakeApi().fetch))).toBe(
          `No open or draft ChangeRequest among each Team's 100 most recently updated has the URL ${url.slice(0, -3)}999; name it by its id instead`
        )
      })
    )
  )
})
