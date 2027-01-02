import { RunOperations, TranscriptStore, type TranscriptStoreValue } from '@kitman/application'
import type { Run, TranscriptPage, TranscriptSearchResult } from '@kitman/core'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { ForbiddenError } from '../http-error'
import { ForgeContentAccess, ForgeContentAccessLive } from '../services/forge-content-access.service'
import { RunService } from '../services/run.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const run: Run = {
  id: 'run-1',
  workspaceId: 'workspace-1',
  teamId: 'team-1',
  loopId: 'build',
  resourceVersion: 1,
  status: 'running',
  trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: '2026-10-25T00:00:00.000Z', metadata: {} },
  state: { stepStates: [], resultMetadata: {} },
  createdAt: '2026-10-25T00:00:00.000Z',
  updatedAt: '2026-10-25T00:00:00.000Z'
}

const page: TranscriptPage = {
  items: [
    {
      stepAttemptId: 'attempt-1',
      sequence: 1,
      event: { kind: 'message', role: 'assistant', text: 'Reading the brief' },
      createdAt: '2026-10-25T00:00:01.000Z'
    }
  ],
  next: 1
}

const found: TranscriptSearchResult = {
  total: 1,
  items: [
    {
      runId: 'run-1',
      loop: 'build',
      stepAttemptId: 'attempt-1',
      node: 'write-1',
      step: 'write',
      attempt: 1,
      agent: 'writer',
      ranAt: '2026-10-25T00:00:00.000Z',
      sequence: 2,
      matches: 1,
      excerpt: 'The timing test is flaky'
    }
  ]
}

type Membership = { readonly role?: 'owner' | 'member' }

const membership = (member: Membership | undefined) =>
  WorkspaceAccessService.of({
    requireWorkspaceMember: () =>
      member === undefined
        ? Effect.fail(new ForbiddenError('Workspace membership required'))
        : Effect.succeed({ workspaceRole: member.role ?? 'member' })
  })

/** The real gate over `member`, or one that refuses this test's signed-in person. */
const gate = (member: Membership | undefined, refuseSignedIn: boolean) =>
  refuseSignedIn
    ? Effect.succeed(ForgeContentAccess.of({ readable: actor => Effect.succeed(actor.actorId !== 'user-1') }))
    : Layer.build(ForgeContentAccessLive).pipe(
        Effect.provideService(WorkspaceAccessService, membership(member)),
        Effect.map(context => Context.get(context, ForgeContentAccess)),
        Effect.scoped
      )

const request = (
  path: string,
  options: { readonly member?: Membership; readonly refuseSignedIn?: boolean; readonly init?: RequestInit } = {}
) =>
  Effect.gen(function* () {
    const asked: unknown[] = []
    let retained: number | null = null

    const store: Partial<TranscriptStoreValue> = {
      page: input => Effect.sync(() => (asked.push(input), page)),
      search: ({ readable, ...input }) =>
        Effect.map(readable({ teamId: 'team-1' }), may => {
          asked.push(input)

          return may ? found : { items: [], total: 0 }
        }),
      retention: () => Effect.sync(() => ({ days: retained })),
      setRetention: (_, days) => Effect.sync(() => ((retained = days), { days }))
    }

    const app = yield* createApp({
      context: Context.empty().pipe(
        Context.add(WorkspaceAccessService, membership(options.member)),
        Context.add(ForgeContentAccess, yield* gate(options.member, options.refuseSignedIn ?? false)),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(TranscriptStore, store as TranscriptStoreValue),
        // SAFETY: test double; only the members this test exercises are provided.
        Context.add(RunService, RunService.of({ get: () => Effect.succeed(run) } as never)),
        Context.add(
          RunOperations,
          // SAFETY: test double; only the members this test exercises are provided.
          RunOperations.of({
            projected: (read: Run) => Effect.succeed({ ...read, projectedStatus: shownRunStatus() })
          } as never)
        )
      ),
      config: {
        // SAFETY: test double; only the members this test exercises are provided.
        postgresUrl: '<redacted>' as never,
        // SAFETY: test double; only the members this test exercises are provided.
        betterAuthSecret: '<redacted>' as never,
        betterAuthUrl: 'http://localhost:3000',
        cliOauthClientId: 'kitman-cli',
        corsOrigins: [],
        port: 3000
      },
      // SAFETY: test double; only the members this test exercises are provided.
      auth: {
        handler: () => new Response('auth'),
        api: {
          getSession: () =>
            Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'workspace-1' } }),
          getAgentSession: () => Promise.resolve(null)
        }
      } as never
    })

    const response = yield* Effect.promise(() => app.handle(new Request(`http://localhost/v1${path}`, options.init)))
    const body: unknown = yield* Effect.promise(() => response.json())

    return { status: response.status, body, asked, retained }
  })

const transcript = '/runs/run-1/step-attempts/attempt-1/transcript'

describe('Transcript access', () => {
  it.effect(
    'a member who may not read the repository is refused the Transcript with a reason, and still reads the Run',
    () =>
      Effect.gen(function* () {
        const refused = yield* request(`${transcript}?after=1`, { member: {}, refuseSignedIn: true })

        expect(refused).toMatchObject({
          status: 403,
          body: { error: { message: "Reading a Transcript needs access to the content of its Run's repositories" } },
          asked: []
        })
        expect((yield* request('/runs/run-1', { member: {}, refuseSignedIn: true })).status).toBe(200)
      })
  )

  it.effect('the membership gate lets a member read the Transcript and refuses a non-member the Run', () =>
    Effect.gen(function* () {
      expect(yield* request(`${transcript}?after=1&limit=2`, { member: {} })).toMatchObject({
        status: 200,
        body: page,
        asked: [{ runId: 'run-1', stepAttemptId: 'attempt-1', after: 1, limit: 2 }]
      })
      expect(yield* request(transcript)).toMatchObject({ status: 403, asked: [] })
      expect((yield* request('/runs/run-1')).status).toBe(403)
    })
  )

  it.effect('reads the page before a sequence number, for a follower scrolling back', () =>
    Effect.gen(function* () {
      expect(yield* request(`${transcript}?before=40&limit=20`, { member: {} })).toMatchObject({
        status: 200,
        asked: [{ runId: 'run-1', stepAttemptId: 'attempt-1', before: 40, limit: 20 }]
      })
      expect((yield* request(`${transcript}?before=0`, { member: {} })).status).toBe(400)
    })
  )
})

describe('Transcript search', () => {
  const search = '/workspaces/workspace-1/transcripts/search?q=flaky&limit=5'

  it.effect('refuses a non-member and searches nothing', () =>
    Effect.gen(function* () {
      expect(yield* request(search)).toMatchObject({ status: 403, asked: [] })
    })
  )

  it.effect("searches a member's Workspace through the repository gate", () =>
    Effect.gen(function* () {
      expect(yield* request(search, { member: {} })).toMatchObject({
        status: 200,
        body: found,
        asked: [{ workspaceId: 'workspace-1', query: 'flaky', limit: 5 }]
      })
      expect(yield* request(search, { member: {}, refuseSignedIn: true })).toMatchObject({
        status: 200,
        body: { items: [], total: 0 }
      })
    })
  )
})

describe('Transcript retention', () => {
  const put = (days: number | null, member: Membership = { role: 'owner' }) =>
    request('/workspaces/workspace-1/transcript-retention', {
      member,
      init: { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ days }) }
    })

  it.effect.each([0, -3, 1.5])('refuses %d days', days =>
    Effect.gen(function* () {
      expect(yield* put(days)).toMatchObject({ status: 400, retained: null })
    })
  )

  it.effect('stores 30 days, and unset keeps Transcripts as long as their Runs', () =>
    Effect.gen(function* () {
      expect(yield* put(30)).toMatchObject({ status: 200, body: { days: 30 }, retained: 30 })
      expect(yield* put(null)).toMatchObject({ status: 200, body: { days: null }, retained: null })
    })
  )

  it.effect('only an owner or admin sets it', () =>
    Effect.gen(function* () {
      expect(yield* put(30, {})).toMatchObject({ status: 403, retained: null })
    })
  )
})
