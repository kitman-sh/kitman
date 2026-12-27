import { describe, expect, it } from '@effect/vitest'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { vi } from 'vitest'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, fakeFetch, jsonBody, logged, withFetch } from './test-support'

const apiUrl = 'https://api.kitman.test'

const mission = { id: 'mission-1', name: 'Launch the beta', promise: 'Anyone can sign up', status: 'planned' }

const at = '2026-12-27T00:00:00.000Z'

const revision = {
  id: 'revision-1',
  proposalId: 'proposal-1',
  revisionNumber: 1,
  payload: { mission: { name: mission.name, promise: mission.promise, rank: 1 } },
  renderedDiff: { summary: 'Opens sign-up.' },
  createdAt: at
}

/**
 * The API with one Proposal, open unless `from` says otherwise: approving it creates nothing, and applying it once
 * approved its Mission, once, unless `refusal` refuses that.
 */
const missionProposalApi = ({
  from = 'in_review',
  target = 'mission',
  refusal
}: { readonly from?: string; readonly target?: string; readonly refusal?: string } = {}) => {
  const created: string[] = []
  const decisions: string[] = []
  let status = from

  const proposal = () => ({
    id: 'proposal-1',
    workspaceId: 'workspace-1',
    target: { type: target, id: 'vision-1' },
    title: 'Proposed by the PM',
    summary: 'Opens sign-up.',
    status,
    riskLevel: 'medium',
    createdAt: at,
    updatedAt: at,
    ...(created[0] === undefined ? undefined : { missionId: created[0] })
  })

  const approve = () => {
    decisions.push('approve')

    if (status !== 'in_review') return Response.json({ message: 'Proposal is not open' }, { status: 409 })
    status = 'approved'

    return Response.json(proposal())
  }

  const apply = () => {
    decisions.push('apply')

    if (refusal !== undefined) return Response.json({ message: refusal }, { status: 409 })

    if (status === 'in_review') return Response.json({ message: 'Proposal is not approved' }, { status: 409 })

    if (created.length === 0) created.push(mission.id)
    status = 'applied'

    return Response.json({
      id: 'application-1',
      proposalId: 'proposal-1',
      revisionId: revision.id,
      action: 'applied',
      target: { type: 'mission', id: 'vision-1' },
      appliedByActorType: 'human',
      appliedByActorId: 'ada',
      missionId: mission.id,
      appliedAt: at
    })
  }

  const decide = (decision: () => Response) => (init: RequestInit | undefined) =>
    jsonBody(init)?.['revisionId'] === revision.id
      ? decision()
      : Response.json({ message: 'Name the revision you reviewed' }, { status: 400 })

  const routes = new Map<string, (init: RequestInit | undefined) => Response>([
    [
      'GET /v1/proposals/proposal-1',
      () => Response.json({ proposal: proposal(), revisions: [revision], comments: [], checks: [] })
    ],
    ['POST /v1/proposals/proposal-1/approve', decide(approve)],
    ['POST /v1/proposals/proposal-1/apply', decide(apply)],
    [
      'GET /v1/workspaces/workspace-1/missions/mission-1',
      () => (created.length === 0 ? new Response('not found', { status: 404 }) : Response.json(mission))
    ]
  ])

  const fetch = fakeFetch(
    (url, init) =>
      routes.get(`${init?.method ?? 'GET'} ${new URL(url).pathname}`)?.(init) ??
      new Response('not found', { status: 404 })
  )

  return { fetch, created, decisions }
}

const loggedIn = Effect.gen(function* () {
  yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
  yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })
})

const approving = (api: { readonly fetch: typeof globalThis.fetch }, ...args: readonly string[]) =>
  runEffect(['proposal', 'approve', 'proposal-1', ...args, '--api-url', apiUrl]).pipe(withFetch(api.fetch))

describe('kitman proposal approve', () => {
  it.live('creates the Mission of a mission Proposal once and prints its name and link', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

        const api = missionProposalApi()

        yield* runEffect(['proposal', 'approve', 'proposal-1', 'revision-1', '--api-url', apiUrl]).pipe(
          withFetch(api.fetch)
        )

        expect(api.created).toEqual([mission.id])

        const printed = yield* logged

        expect(printed).toContain(mission.name)
        expect(printed).toContain(`/missions/${mission.id}`)
      })
    )
  )

  it.live('links the Mission in the web app KITMAN_WEB_URL names', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          yield* loggedIn
          yield* approving(missionProposalApi(), 'revision-1')

          expect(yield* logged).toBe('Mission created: Launch the beta\nhttps://kitman.test/app/missions/mission-1')
        }),
      { KITMAN_WEB_URL: 'https://kitman.test/app/' }
    )
  )

  it.live('prints the applied Proposal and its Mission as JSON', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        yield* approving(missionProposalApi(), 'revision-1', '--json')

        expect(decodeJsonStringSync(yield* logged)).toMatchObject({
          items: [
            {
              id: 'proposal-1',
              status: 'applied',
              missionId: 'mission-1',
              missionName: 'Launch the beta',
              missionLink: '/missions/mission-1'
            }
          ]
        })
      })
    )
  )

  it.live('creates the Mission of a mission Proposal approved earlier and never applied', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = missionProposalApi({ from: 'approved' })

        yield* approving(api, 'revision-1')

        expect(api.created).toEqual([mission.id])
        expect(api.decisions).toEqual(['apply'])
        expect(yield* logged).toContain('Mission created: Launch the beta')
      })
    )
  )

  it.live('creates no second Mission when run twice, and names the first again', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = missionProposalApi()

        yield* approving(api, 'revision-1')
        yield* approving(api, 'revision-1')

        expect(api.created).toEqual([mission.id])
        expect(yield* logged).toContain('Mission already created: Launch the beta\n/missions/mission-1')
      })
    )
  )

  it.live('fails, saying the Proposal is approved but has no Mission yet, when applying it fails', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = missionProposalApi({ refusal: 'Proposal state changed' })
        const error = yield* Effect.flip(approving(api, 'revision-1'))

        expect(String(error)).toContain('approved but has no Mission yet: Proposal state changed')
        expect(api.decisions).toEqual(['approve', 'apply'])
        expect(yield* logged).toBe('')
      })
    )
  )

  it.live('does not say a Proposal is approved when approving it fails', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = missionProposalApi({ from: 'rejected' })
        const error = yield* Effect.flip(approving(api, 'revision-1'))

        expect(String(error)).toContain('Proposal is not open')
        expect(String(error)).not.toContain('no Mission yet')
        expect(api.decisions).toEqual(['approve'])
      })
    )
  )

  it.live('asks for the reviewed revision of a mission Proposal and decides nothing without it', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = missionProposalApi()
        const error = yield* Effect.flip(approving(api))

        expect(String(error)).toContain('Name the revision of the mission Proposal you reviewed')
        expect(api.decisions).toEqual([])
      })
    )
  )

  it.live("accepts a mission Proposal through the SDK's acceptMissionProposal, as the web does", () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const accept = vi.spyOn(KitmanEffectClient.prototype, 'acceptMissionProposal')
        yield* Effect.addFinalizer(() => Effect.sync(() => accept.mockRestore()))

        yield* approving(missionProposalApi(), 'revision-1')

        expect(accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'proposal-1' }), 'revision-1')
      })
    )
  )

  it.live('only approves a Proposal of another kind, and prints its row', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* loggedIn
        const api = missionProposalApi({ target: 'memory' })

        yield* approving(api, 'revision-1')

        expect(api.decisions).toEqual(['approve'])
        expect(api.created).toEqual([])
        expect(yield* logged).toMatch(/proposal-1\s+approved\s+memory:vision-1/)
      })
    )
  )
})
