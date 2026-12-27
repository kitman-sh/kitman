import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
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

/** The API with one open mission Proposal: approving it creates nothing, and applying it once approved its Mission, once. */
const missionProposalApi = () => {
  const created: string[] = []
  let status = 'in_review'

  const proposal = () => ({
    id: 'proposal-1',
    workspaceId: 'workspace-1',
    target: { type: 'mission', id: 'vision-1' },
    title: 'Proposed by the PM',
    summary: 'Opens sign-up.',
    status,
    riskLevel: 'medium',
    createdAt: at,
    updatedAt: at,
    ...(created[0] === undefined ? undefined : { missionId: created[0] })
  })

  const approve = () => {
    if (status !== 'in_review') return Response.json({ message: 'Proposal is not open' }, { status: 409 })
    status = 'approved'

    return Response.json(proposal())
  }

  const apply = () => {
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

  return { fetch, created }
}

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
})
