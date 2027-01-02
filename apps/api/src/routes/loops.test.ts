import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate } from '@kitman/core/time'
import { ForbiddenError } from '../http-error'
import {
  ApplicationError,
  ApplicationNotFoundError,
  EventService,
  ProgramRunStore,
  RunOperations,
  type RunOperationsValue,
  type ProgramRunStoreValue,
  type CompleteControlCommandInput,
  type CreateControlCommandInput,
  type EventAdmission,
  type EventServiceValue,
  RunStore
} from '@kitman/application'
import {
  canonicalSha256,
  type TeamReference,
  type Question,
  type GraphlessRunList,
  type GraphlessRunListItem,
  type Run,
  type RunList,
  type RunStartPreview,
  type TriggerIngress
} from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { TeamReader } from '@kitman/db/team-reader'
import { shownRunStatus } from '@kitman/core/run-status.test-support'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { RunService, type RunServiceValue } from '../services/run.service'
import { requireRunAccess } from './loops'

const team: TeamReference = { id: 'team-1', workspaceId: 'workspace-1', name: 'Team One', key: 'ONE' }

const payload = { invoiceId: 'invoice-1' }

const ingress: TriggerIngress = {
  event: {
    contractVersion: 'run.v1',
    id: 'event-1',
    workspaceId: 'workspace-1',
    teamId: team.id,
    sourceKind: 'manual',
    eventType: 'customer.billing.invoice-ready',
    source: {
      kind: 'manual',
      actor: { actorType: 'human', actorId: 'user-1' },
      requestId: 'request-1',
      requestIdempotencyKey: 'event-1'
    },
    auth: { mode: 'actor', actor: { actorType: 'human', actorId: 'user-1' } },
    correlation: {},
    occurredAt: '2026-08-23T00:00:00.000Z',
    receivedAt: '2026-08-23T00:00:00.000Z',
    ordering: { key: 'event-1', guarantee: 'arrival', gapPolicy: 'process_arrival' },
    payload: {
      schema: { kind: 'typebox_ref', name: 'InvoiceReady', version: '1', sha256: canonicalSha256('InvoiceReady') },
      data: payload,
      digest: canonicalSha256(payload)
    },
    deduplication: { scope: 'workspace-1:user-1', keyDigest: canonicalSha256('event-1'), basis: 'actor_idempotency' },
    createdAt: '2026-08-23T00:00:00.000Z'
  },
  idempotencyKey: 'event-1'
}

function baseContext() {
  return Context.empty().pipe(
    Context.add(
      TeamService,
      TeamService.of({
        listDirectory: () => Effect.succeed([]),
        get: () => Effect.succeed(team)
      })
    ),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
      })
    )
  )
}

const delegatedAgentSession = {
  user: { id: 'user-1' },
  agent: {
    id: 'agent-1',
    name: 'OpenCode',
    mode: 'delegated',
    capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
  }
}

function routeApp(context: Context.Context<never>, agentSession: typeof delegatedAgentSession | null = null) {
  return createApp({
    context,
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
        getSession: () => Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'workspace-1' } }),
        getAgentSession: () => Promise.resolve(agentSession)
      }
    } as never
  })
}

describe('Event routes', () => {
  it.effect('accepts a typed Event without a subject', () =>
    Effect.gen(function* () {
      let admitted: Parameters<EventServiceValue['ingest']>[0] | undefined
      const result: EventAdmission = { event: ingress.event, starts: [] }

      const context = baseContext().pipe(
        Context.add(EventService, EventService.of({ ingest: input => Effect.sync(() => ((admitted = input), result)) }))
      )

      const app = yield* routeApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/events', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'idempotency-key': 'event-1' },
            body: encodeJsonStringSync(ingress)
          })
        )
      )

      const responseBody = yield* Effect.promise(() => response.json())
      expect(response.status).toBe(200)
      expect(admitted?.authorization.actor).toEqual({ actorType: 'human', actorId: 'user-1' })
      expect(responseBody).toEqual(result)
    })
  )
})

describe('Stop Run route', () => {
  it.effect('records the cancellation command and stops the Run with its Steps', () =>
    Effect.gen(function* () {
      const run: Run = {
        id: 'run-1',
        workspaceId: 'workspace-1',
        teamId: team.id,
        loopId: 'loop-1',
        resourceVersion: 1,
        status: 'running',
        trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-08-23T00:00:00.000Z',
        updatedAt: '2026-08-23T00:00:00.000Z'
      }

      let command: unknown
      const stopped: string[] = []
      const completed: string[] = []

      const context = baseContext().pipe(
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run) } as never)
        ),
        Context.add(
          ProgramRunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          ProgramRunStore.of({ stop: (runId: string) => Effect.sync(() => void stopped.push(runId)) } as never)
        ),
        Context.add(
          RunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          RunStore.of({
            createControlCommand: (input: CreateControlCommandInput) =>
              Effect.sync(() => {
                command = input

                return {
                  ...input.command,
                  id: 'command-1',
                  createdAt: '2026-08-23T00:00:00.000Z'
                }
              }),
            completeControlCommand: (input: CompleteControlCommandInput) =>
              Effect.sync(() => void completed.push(input.status))
          } as never)
        )
      )

      const app = yield* routeApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/stop`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ idempotencyKey: 'stop-1' })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(command).toMatchObject({
        command: {
          target: { kind: 'run', id: run.id },
          kind: 'cancel',
          payload: { kind: 'cancel', data: {} },
          idempotencyKey: 'stop-1'
        }
      })
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({ id: 'command-1', status: 'applied' })
      )
      expect(stopped).toEqual([run.id])
      expect(completed).toEqual(['applied'])
    })
  )

  it.effect('resumes a Run with no body, and with a steer from its requester', () =>
    Effect.gen(function* () {
      const run: Run = {
        id: 'run-1',
        workspaceId: 'workspace-1',
        teamId: team.id,
        loopId: 'loop-1',
        resourceVersion: 1,
        status: 'failed',
        trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-08-23T00:00:00.000Z',
        updatedAt: '2026-08-23T00:00:00.000Z'
      }

      const resumed: unknown[] = []

      const context = baseContext().pipe(
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run) } as never)
        ),
        Context.add(
          RunOperations,
          // SAFETY: test double; only the members this test exercises are provided.
          RunOperations.of({
            resume: (runId: string, steer?: Parameters<RunOperationsValue['resume']>[1]) =>
              Effect.sync(() => {
                resumed.push([runId, steer])

                return run
              })
          } as never)
        )
      )

      const app = yield* routeApp(context)

      const resume = (init: RequestInit) =>
        Effect.promise(() =>
          app.handle(new Request(`http://localhost/v1/runs/${run.id}/resume`, { method: 'POST', ...init }))
        )

      expect((yield* resume({})).status).toBe(200)
      expect(
        (yield* resume({
          headers: { 'content-type': 'application/json' },
          body: encodeJsonStringSync({ steer: { text: 'Use the cache', idempotencyKey: 'k-1' } })
        })).status
      ).toBe(200)
      expect(resumed).toEqual([
        ['run-1', undefined],
        ['run-1', expect.objectContaining({ text: 'Use the cache', idempotencyKey: 'k-1' })]
      ])
    })
  )

  it.effect('pauses a Run as the person who asked', () =>
    Effect.gen(function* () {
      const run: Run = {
        id: 'run-1',
        workspaceId: 'workspace-1',
        teamId: team.id,
        loopId: 'loop-1',
        resourceVersion: 1,
        status: 'running',
        trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-08-23T00:00:00.000Z',
        updatedAt: '2026-08-23T00:00:00.000Z'
      }

      const paused: unknown[] = []

      const context = baseContext().pipe(
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run) } as never)
        ),
        Context.add(
          RunOperations,
          // SAFETY: test double; only the members this test exercises are provided.
          RunOperations.of({
            pause: (runId: string, actor: Parameters<RunOperationsValue['pause']>[1]) =>
              Effect.sync(() => {
                paused.push([runId, actor])

                return { ...run, pausedAt: '2026-08-23T01:00:00.000Z', pausedBy: actor }
              })
          } as never)
        )
      )

      const app = yield* routeApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request(`http://localhost/v1/runs/${run.id}/pause`, { method: 'POST' }))
      )

      expect(response.status).toBe(200)
      expect(paused).toEqual([['run-1', expect.objectContaining({ actorType: 'human' })]])
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({ pausedAt: '2026-08-23T01:00:00.000Z' })
      )
    })
  )

  it.effect('does not reapply an already completed stop', () =>
    Effect.gen(function* () {
      const run: Run = {
        id: 'run-1',
        workspaceId: 'workspace-1',
        teamId: team.id,
        loopId: 'loop-1',
        resourceVersion: 1,
        status: 'running',
        trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-08-23T00:00:00.000Z',
        updatedAt: '2026-08-23T00:00:00.000Z'
      }

      const context = baseContext().pipe(
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run) } as never)
        ),
        Context.add(
          RunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          RunStore.of({
            createControlCommand: (input: CreateControlCommandInput) =>
              Effect.succeed({
                ...input.command,
                id: 'command-1',
                status: 'applied' as const,
                createdAt: '2026-08-23T00:00:00.000Z',
                appliedAt: '2026-08-23T00:01:00.000Z'
              }),
            completeControlCommand: () => Effect.die('an applied command must not be completed twice')
          } as never)
        )
      )

      const app = yield* routeApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/stop`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ idempotencyKey: 'stop-wait-1' })
          })
        )
      )

      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          id: 'command-1',
          status: 'applied',
          appliedAt: '2026-08-23T00:01:00.000Z'
        })
      )
    })
  )
})

describe('Close Run route', () => {
  const run: Run = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    teamId: team.id,
    loopId: 'loop-1',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z'
  }

  const closeWith = (member: boolean) =>
    Effect.gen(function* () {
      const closes: unknown[] = []

      const context = baseContext().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () =>
              member
                ? Effect.succeed({ workspaceRole: 'member' })
                : Effect.fail(new ForbiddenError('Workspace membership required'))
          })
        ),
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run) } as never)
        ),
        Context.add(
          ProgramRunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          ProgramRunStore.of({
            close: (input: Parameters<ProgramRunStoreValue['close']>[0]) =>
              Effect.sync(() => {
                closes.push(input)

                return { ...run, status: 'canceled' }
              })
          } as never)
        )
      )

      const app = yield* routeApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/close`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ kind: 'abandoned', reason: 'Dropped idea' })
          })
        )
      )

      return { status: response.status, closes }
    })

  it.effect('closes the Run as the human who asked', () =>
    Effect.gen(function* () {
      expect(yield* closeWith(true)).toEqual({
        status: 200,
        closes: [{ runId: run.id, kind: 'abandoned', reason: 'Dropped idea', closedByUserId: 'user-1' }]
      })
    })
  )

  it.effect('refuses someone without the authority to stop the Run', () =>
    Effect.gen(function* () {
      expect(yield* closeWith(false)).toEqual({ status: 403, closes: [] })
    })
  )
})

describe('Recover Run route', () => {
  const run: Run = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    teamId: team.id,
    loopId: 'loop-1',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z'
  }

  const recoverAs = (
    access: 'member' | 'outsider' | 'hidden team',
    options: { readonly paused?: boolean; readonly agentSession?: typeof delegatedAgentSession } = {}
  ) =>
    Effect.gen(function* () {
      const recovered: unknown[] = []

      const context = baseContext().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () =>
              access === 'outsider'
                ? Effect.fail(new ForbiddenError('Workspace membership required'))
                : Effect.succeed({
                    workspaceRole: 'member',
                    ...(access === 'hidden team' ? { hiddenTeamIds: new Set([team.id]) } : undefined)
                  })
          })
        ),
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run) } as never)
        ),
        Context.add(
          RunOperations,
          // SAFETY: test double; only the members this test exercises are provided.
          RunOperations.of({
            recover: (input: Parameters<RunOperationsValue['recover']>[0]) =>
              Effect.gen(function* () {
                yield* input.authorize(run)

                if (options.paused === true)
                  return yield* new ApplicationError('run_not_recoverable', 'A paused Run is not idle')
                recovered.push({ runId: input.runId, reason: input.reason, actor: input.actor })

                return { outcome: 'recovered', run }
              })
          } as never)
        )
      )

      const app = yield* routeApp(context, options.agentSession ?? null)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/recover`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ reason: 'Nothing would move it' })
          })
        )
      )

      return { status: response.status, recovered }
    })

  it.effect('recovers the Run for someone who may resume it, and for an agent acting for them', () =>
    Effect.gen(function* () {
      expect(yield* recoverAs('member')).toEqual({
        status: 200,
        recovered: [{ runId: run.id, reason: 'Nothing would move it', actor: expect.anything() }]
      })
      expect((yield* recoverAs('member', { agentSession: delegatedAgentSession })).status).toBe(200)
    })
  )

  it.effect('refuses someone who may not resume the Run', () =>
    Effect.gen(function* () {
      expect(yield* recoverAs('outsider')).toEqual({ status: 403, recovered: [] })
      expect(yield* recoverAs('hidden team')).toEqual({ status: 404, recovered: [] })
    })
  )

  it.effect('refuses a paused Run as a conflict', () =>
    Effect.gen(function* () {
      expect(yield* recoverAs('member', { paused: true })).toEqual({ status: 409, recovered: [] })
    })
  )
})

describe('Run conversation routes', () => {
  const run: Run = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    teamId: team.id,
    loopId: 'loop-1',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z'
  }

  const requests = {
    open: () => new Request(`http://localhost/v1/runs/${run.id}/conversation`),
    claim: () =>
      new Request(`http://localhost/v1/runs/${run.id}/conversation/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: encodeJsonStringSync({ step: 'talk' })
      }),
    end: () =>
      new Request(`http://localhost/v1/runs/${run.id}/conversation/end`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: encodeJsonStringSync({ step: 'talk' })
      }),
    complete: () =>
      new Request('http://localhost/v1/runs/conversation/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: encodeJsonStringSync({ lease: 'lease-1', output: { goal: 7 } })
      })
  }

  const conversationAs = (access: 'member' | 'outsider' | 'hidden team', request: keyof typeof requests) =>
    Effect.gen(function* () {
      const reached: string[] = []

      const context = baseContext().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () =>
              access === 'outsider'
                ? Effect.fail(new ForbiddenError('Workspace membership required'))
                : Effect.succeed({
                    workspaceRole: 'member',
                    ...(access === 'hidden team' ? { hiddenTeamIds: new Set([team.id]) } : undefined)
                  })
          })
        ),
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run) } as never)
        ),
        Context.add(
          RunOperations,
          // SAFETY: test double; only the members this test exercises are provided.
          RunOperations.of({
            converse: {
              open: () =>
                Effect.sync(() => {
                  reached.push('open')

                  return {
                    runId: run.id,
                    step: 'talk',
                    prompt: 'Shape the next Mission',
                    agent: { id: 'pm-agent', role: 'pm' },
                    output: { type: 'object' },
                    attached: false
                  }
                }),
              claim: () =>
                Effect.sync(() => {
                  reached.push('claim')

                  return { lease: 'lease-1', epoch: 1, expiresAt: toDate('2026-08-23T00:05:00.000Z') }
                }),
              end: () =>
                Effect.sync(() => {
                  reached.push('end')

                  return { runId: run.id, step: 'talk', ended: true as const }
                }),
              complete: () => Effect.fail(new ApplicationError('output_invalid', 'goal must be a string'))
            }
          } as never)
        )
      )

      const app = yield* routeApp(context)
      const response = yield* Effect.promise(() => app.handle(requests[request]()))

      return { status: response.status, reached }
    })

  it.effect.each(['open', 'claim', 'end'] as const)(
    '%s reaches the conversation only for someone who may still act in the Run’s Workspace and Team',
    request =>
      Effect.gen(function* () {
        expect(yield* conversationAs('member', request)).toEqual({ status: 200, reached: [request] })
        expect(yield* conversationAs('outsider', request)).toEqual({ status: 403, reached: [] })
        expect(yield* conversationAs('hidden team', request)).toEqual({ status: 404, reached: [] })
      })
  )

  it.effect('refuses an Output its Step’s schema does not match as a bad request', () =>
    Effect.gen(function* () {
      expect((yield* conversationAs('member', 'complete')).status).toBe(400)
    })
  )
})

describe('Run Question routes', () => {
  it.effect.each([
    { place: 'a Team', teamId: team.id },
    { place: 'no Team', teamId: undefined }
  ])('lists the Questions of a Run in $place and answers one through its program', ({ teamId }) =>
    Effect.gen(function* () {
      const run: Run = {
        id: 'run-1',
        workspaceId: 'workspace-1',
        ...(teamId === undefined ? undefined : { teamId }),
        loopId: 'loop-1',
        resourceVersion: 1,
        status: 'running',
        trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-08-23T00:00:00.000Z',
        updatedAt: '2026-08-23T00:00:00.000Z'
      }

      // SAFETY: test double; only the members this test exercises are provided.
      const question = {
        id: 'question-1',
        workspaceId: run.workspaceId,
        ...(teamId === undefined ? undefined : { teamId }),
        runId: run.id,
        stepKey: 'approve',
        waitId: 'wait-1',
        prompt: 'Approve this Run.',
        acceptsDrafts: false,
        askerWriting: false,
        responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: false },
        status: 'open',
        createdAt: run.createdAt,
        updatedAt: run.updatedAt
      } as Question

      const asRead = { ...question, heldTasks: [{ id: 'task-1', key: 'ENG-1' }], heldCount: 1 }

      let answered: unknown

      const context = baseContext().pipe(
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({
            get: () => Effect.succeed(run),
            getQuestion: () => Effect.succeed(question),
            listRunQuestions: () => Effect.succeed([asRead])
          } as never)
        ),
        Context.add(
          ProgramRunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          ProgramRunStore.of({
            answerQuestion: (input: Parameters<ProgramRunStoreValue['answerQuestion']>[0]) =>
              Effect.sync(() => ((answered = input), question))
          } as never)
        )
      )

      const app = yield* routeApp(context)

      const listed = yield* Effect.promise(() =>
        app.handle(new Request(`http://localhost/v1/runs/${run.id}/questions`))
      )

      const answeredResponse = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/questions/${question.id}/answer`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ value: 'Approved.', idempotencyKey: 'answer-1' })
          })
        )
      )

      expect(yield* Effect.promise(() => listed.json())).toEqual({ items: [asRead] })
      expect(answeredResponse.status).toBe(200)
      expect(answered).toMatchObject({ questionId: question.id, answeredByUserId: 'user-1' })

      const bearerProse = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/questions/${question.id}/answer`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ value: 'Swap a bearer reference for both', idempotencyKey: 'answer-2' })
          })
        )
      )

      expect(bearerProse.status).toBe(200)

      const refused = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/questions/${question.id}/answer`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              value: 'https://example.com/callback?code=abc123',
              idempotencyKey: 'answer-3'
            })
          })
        )
      )

      const refusedText = yield* Effect.promise(() => refused.text())

      expect(refused.status).toBe(400)
      expect(refusedText).toContain('answer looks like a URL with credentials or a query')
      expect(refusedText).toContain('credential-url')
      expect(refusedText).not.toContain('abc123')
    })
  )

  it.effect("refuses the Run's requester an answer to a Question addressed to someone else", () =>
    Effect.gen(function* () {
      const run: Run = {
        id: 'run-1',
        workspaceId: 'workspace-1',
        loopId: 'pm',
        resourceVersion: 1,
        status: 'running',
        trigger: {
          event: 'manual.requested',
          eventId: 'event-1',
          occurredAt: ingress.event.occurredAt,
          metadata: { requestedByUserId: 'user-1' }
        },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-08-23T00:00:00.000Z',
        updatedAt: '2026-08-23T00:00:00.000Z'
      }

      const question: Question = {
        id: 'question-1',
        workspaceId: run.workspaceId,
        runId: run.id,
        stepKey: 'scope',
        waitId: 'wait-1',
        prompt: 'Narrow the Mission?',
        acceptsDrafts: false,
        askerWriting: false,
        responderPolicy: { eligibleMemberIds: ['user-lead'], allowWorkspaceAdmins: true },
        status: 'open',
        createdAt: run.createdAt,
        updatedAt: run.updatedAt
      }

      let answered = false

      const context = baseContext().pipe(
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run), getQuestion: () => Effect.succeed(question) } as never)
        ),
        Context.add(
          ProgramRunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          ProgramRunStore.of({ answerQuestion: () => Effect.sync(() => ((answered = true), question)) } as never)
        )
      )

      const app = yield* routeApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${run.id}/questions/${question.id}/answer`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ value: 'Narrow', idempotencyKey: 'answer-1' })
          })
        )
      )

      expect(response.status).toBe(403)
      expect(answered).toBe(false)
    })
  )
})

describe('Answering a split Question', () => {
  const run: Run = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z'
  }

  const question: Question = {
    id: 'question-1',
    workspaceId: run.workspaceId,
    runId: run.id,
    stepKey: 'implement:1',
    waitId: 'wait-1',
    prompt: 'Split this Task?',
    options: ['Split', 'Build it whole'],
    humanOnly: true,
    split: {
      taskId: 'task-1',
      entries: [{ title: 'Audit', promise: 'Sign-ins are logged.', criteria: ['A sign-in is logged.'] }]
    },
    acceptsDrafts: false,
    askerWriting: false,
    responderPolicy: { eligibleMemberIds: ['user-1'], allowWorkspaceAdmins: false },
    status: 'open',
    createdAt: run.createdAt,
    updatedAt: run.updatedAt
  }

  const answerAs = (route: 'run' | 'question', value: string, agent: boolean) =>
    Effect.gen(function* () {
      const answered: unknown[] = []

      const context = baseContext().pipe(
        Context.add(
          RunService,
          // SAFETY: test double; only the members this test exercises are provided.
          RunService.of({ get: () => Effect.succeed(run), getQuestion: () => Effect.succeed(question) } as never)
        ),
        Context.add(
          ProgramRunStore,
          // SAFETY: test double; only the members this test exercises are provided.
          ProgramRunStore.of({
            answerQuestion: (input: Parameters<ProgramRunStoreValue['answerQuestion']>[0]) =>
              Effect.sync(() => (answered.push(input), question))
          } as never)
        ),
        Context.add(
          RunOperations,
          // SAFETY: test double; only the members this test exercises are provided.
          RunOperations.of({
            answer: (input: Parameters<RunOperationsValue['answer']>[0]) =>
              Effect.as(
                Effect.tap(input.authorize(question), () => Effect.sync(() => answered.push(input))),
                question
              )
          } as never)
        )
      )

      const app = yield* routeApp(context, agent ? delegatedAgentSession : null)
      const path = route === 'run' ? `/runs/${run.id}/answer` : `/runs/${run.id}/questions/${question.id}/answer`

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(agent ? { authorization: 'Bearer agent-token' } : undefined)
            },
            body: encodeJsonStringSync({ value, idempotencyKey: 'answer-1' })
          })
        )
      )

      return { status: response.status, answered: answered.length }
    })

  it.effect.each(['run', 'question'] as const)(
    'on the %s route, refuses an agent acting for a person either answer, as a split is human-only',
    route =>
      Effect.gen(function* () {
        expect(yield* answerAs(route, 'Split', true)).toEqual({ status: 403, answered: 0 })
        expect(yield* answerAs(route, 'Build it whole', true)).toEqual({ status: 403, answered: 0 })
      })
  )

  it.effect.each(['run', 'question'] as const)('on the %s route, takes Split from the person', route =>
    Effect.gen(function* () {
      expect(yield* answerAs(route, 'Split', false)).toEqual({ status: 200, answered: 1 })
    })
  )
})

describe('StepAttempt SessionUpdate routes', () => {
  const run: Run = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    loopId: 'build',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z'
  }

  const get = (path: string, member = true) =>
    Effect.gen(function* () {
      let asked: unknown

      const app = yield* routeApp(
        baseContext().pipe(
          Context.add(
            WorkspaceAccessService,
            WorkspaceAccessService.of({
              requireWorkspaceMember: () =>
                member
                  ? Effect.succeed({ workspaceRole: 'member' })
                  : Effect.fail(new ForbiddenError('Workspace membership required'))
            })
          ),
          Context.add(
            RunService,
            // SAFETY: test double; only the members this test exercises are provided.
            RunService.of({
              get: () => Effect.succeed(run),
              listStepSessionUpdates: (input: Parameters<RunServiceValue['listStepSessionUpdates']>[0]) =>
                Effect.sync(() => ((asked = input), { items: [] }))
            } as never)
          )
        )
      )

      const response = yield* Effect.promise(() => app.handle(new Request(`http://localhost/v1${path}`)))

      return { status: response.status, asked }
    })

  it.effect("pages a StepAttempt's SessionUpdates for a member of the Run's Workspace, and refuses anyone else", () =>
    Effect.gen(function* () {
      expect(yield* get('/runs/run-1/step-attempts/attempt-1/session-updates?limit=2&cursor=abc')).toEqual({
        status: 200,
        asked: { runId: 'run-1', stepAttemptId: 'attempt-1', limit: 2, cursor: 'abc' }
      })
      expect(yield* get('/runs/run-1/step-attempts/attempt-1/session-updates', false)).toEqual({
        status: 403,
        asked: undefined
      })
      expect((yield* get('/runs/run-1/step-attempts/attempt-1/session-updates?limit=101')).status).toBe(400)
    })
  )
})

describe('Run launch routes', () => {
  const run: Run = {
    id: 'run-1',
    workspaceId: 'workspace-1',
    loopId: 'build',
    resourceVersion: 1,
    taskId: 'task-1',
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z'
  }

  const launch = (path: 'start' | 'preview', operations: Partial<RunOperationsValue>) =>
    Effect.gen(function* () {
      const app = yield* routeApp(
        // SAFETY: test double; only the members this test exercises are provided.
        baseContext().pipe(Context.add(RunOperations, RunOperations.of(operations as never)))
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request(`http://localhost/v1/runs/${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ workspaceId: 'workspace-1', loop: 'build', task: 'ENG-142' })
          })
        )
      )

      return { status: response.status, body: yield* Effect.promise(() => response.json()) }
    })

  it.effect('previews and starts a Run for the Task a reference names', () =>
    Effect.gen(function* () {
      const received: unknown[] = []

      const preview: RunStartPreview = {
        loop: { id: 'build', title: 'Build' },
        inputSchema: {},
        input: {},
        missing: ['repository'],
        inferred: { trackerKeys: [] }
      }

      const previewed = yield* launch('preview', {
        preview: input => Effect.sync(() => (received.push(input), preview))
      })

      const started = yield* launch('start', {
        start: input =>
          Effect.sync(
            () => (
              received.push(input),
              { run, task: { id: 'task-1', taskKey: 'KIT-7' }, inferred: { trackerKeys: [] } }
            )
          )
      })

      expect(previewed).toEqual({ status: 200, body: preview })
      expect(started).toMatchObject({ status: 200, body: { run: { taskId: 'task-1' }, task: { taskKey: 'KIT-7' } } })
      expect(received).toEqual([
        expect.objectContaining({ task: 'ENG-142' }),
        expect.objectContaining({ task: 'ENG-142', requestedByUserId: 'user-1' })
      ])
    })
  )

  it.effect('answers 404 when no Task has that reference', () =>
    Effect.gen(function* () {
      const missing = yield* launch('start', {
        start: () => Effect.fail(new ApplicationNotFoundError('Task not found'))
      })

      expect(missing.status).toBe(404)
    })
  )
})

describe('Workspace Run routes', () => {
  const get = (path: string, operations: Partial<RunOperationsValue>, member = true) =>
    Effect.gen(function* () {
      const app = yield* routeApp(
        baseContext().pipe(
          Context.add(
            WorkspaceAccessService,
            WorkspaceAccessService.of({
              requireWorkspaceMember: () =>
                member
                  ? Effect.succeed({ workspaceRole: 'member' })
                  : Effect.fail(new ForbiddenError('Workspace membership required'))
            })
          ),
          // SAFETY: test double; only the members this test exercises are provided.
          Context.add(RunOperations, RunOperations.of(operations as never))
        )
      )

      const response = yield* Effect.promise(() => app.handle(new Request(`http://localhost/v1${path}`)))

      return { status: response.status, body: yield* Effect.promise(() => response.json()) }
    })

  it.effect("lists a Workspace's Runs with the filters it names, to a member", () =>
    Effect.gen(function* () {
      let asked: unknown

      const listed = yield* get(
        '/workspaces/workspace-1/runs?state=failed,partial&teamId=team-1&loop=build&task=KIT-7&createdAfter=2026-08-23T00:00:00.000Z&requestedBy=user-ada&limit=2&cursor=abc',
        { list: input => Effect.sync(() => ((asked = input), { items: [], next: 'def' })) }
      )

      expect(listed).toEqual({ status: 200, body: { items: [], next: 'def' } })
      expect(asked).toEqual({
        workspaceId: 'workspace-1',
        states: ['failed', 'partial'],
        teamId: 'team-1',
        loop: 'build',
        task: 'KIT-7',
        createdAfter: '2026-08-23T00:00:00.000Z',
        requestedBy: 'user-ada',
        limit: 2,
        cursor: 'abc'
      })
    })
  )

  it.effect('passes graph false on to the read and serves its Runs without graphs; true or none keeps them', () =>
    Effect.gen(function* () {
      const run: Run = {
        id: 'run-1',
        workspaceId: 'workspace-1',
        loopId: 'build',
        resourceVersion: 1,
        status: 'completed',
        trigger: { event: 'manual.requested', eventId: 'event-1', occurredAt: ingress.event.occurredAt, metadata: {} },
        state: { stepStates: [], resultMetadata: {} },
        createdAt: '2026-08-23T00:00:00.000Z',
        updatedAt: '2026-08-23T00:00:00.000Z'
      }

      const item: GraphlessRunListItem = {
        run,
        loop: { id: 'build', title: 'Build' },
        display: { state: 'succeeded', retried: false },
        projectedStatus: shownRunStatus('succeeded')
      }

      const asked: unknown[] = []

      const list = (input: Parameters<RunOperationsValue['list']>[0]) =>
        Effect.sync((): RunList | GraphlessRunList => {
          asked.push(input.graph)

          return input.graph === false
            ? { items: [item] }
            : { items: [{ ...item, miniGraph: ['succeeded'], steps: ['succeeded'] }] }
        })

      const bare = yield* get('/workspaces/workspace-1/runs?graph=false', { list })
      const full = yield* get('/workspaces/workspace-1/runs?graph=true', { list })
      const plain = yield* get('/workspaces/workspace-1/runs', { list })

      expect(bare).toEqual({ status: 200, body: { items: [item] } })
      expect(full.body).toEqual({ items: [{ ...item, miniGraph: ['succeeded'], steps: ['succeeded'] }] })
      expect(plain.body).toEqual(full.body)
      expect(asked).toEqual([false, true, undefined])
      expect((yield* get('/workspaces/workspace-1/runs?graph=no', { list })).status).toBe(400)
    })
  )

  it.effect('refuses the list to a non-member, and refuses a state it does not know', () =>
    Effect.gen(function* () {
      const list = () => Effect.succeed({ items: [] })

      expect((yield* get('/workspaces/workspace-1/runs', { list }, false)).status).toBe(403)
      expect((yield* get('/workspaces/workspace-1/runs?state=lost', { list })).status).toBe(400)
      expect((yield* get('/workspaces/workspace-1/runs?limit=101', { list })).status).toBe(400)
    })
  )

  it.effect("no longer serves a Team's Runs", () =>
    Effect.gen(function* () {
      expect((yield* get('/teams/team-1/runs', { list: () => Effect.succeed({ items: [] }) })).status).toBe(404)
    })
  )
})

describe('Task Run routes', () => {
  const get = (path: string, operations: Partial<RunOperationsValue>) =>
    Effect.gen(function* () {
      const app = yield* routeApp(
        // SAFETY: test double; only the members this test exercises are provided.
        baseContext().pipe(Context.add(RunOperations, RunOperations.of(operations as never)))
      )

      const response = yield* Effect.promise(() => app.handle(new Request(`http://localhost/v1${path}`)))

      return { status: response.status, body: yield* Effect.promise(() => response.json()) }
    })

  it.effect('lists the Runs of the Task a key names', () =>
    Effect.gen(function* () {
      let asked: unknown

      const listed = yield* get('/workspaces/workspace-1/tasks/KIT-7/runs', {
        forTask: input => Effect.sync(() => ((asked = input), { items: [], changeRequests: [] }))
      })

      expect(listed).toEqual({ status: 200, body: { items: [], changeRequests: [] } })
      expect(asked).toEqual({ workspaceId: 'workspace-1', task: 'KIT-7' })
    })
  )

  it.effect('reads the latest Run of each Task it names', () =>
    Effect.gen(function* () {
      let asked: unknown

      const latest = {
        items: [
          {
            taskId: 'task-1',
            runId: 'run-1',
            status: 'running' as const,
            display: { state: 'running' as const, retried: false },
            projectedStatus: shownRunStatus()
          }
        ]
      }

      const listed = yield* get('/workspaces/workspace-1/task-runs?taskIds=task-1,task-2', {
        latestForTasks: input => Effect.sync(() => ((asked = input), latest))
      })

      expect(listed).toEqual({ status: 200, body: latest })
      expect(asked).toEqual({ workspaceId: 'workspace-1', taskIds: ['task-1', 'task-2'] })
    })
  )

  it.effect('reads the latest Run of each Loop it names in a Team', () =>
    Effect.gen(function* () {
      let asked: unknown

      const latest = {
        items: [{ loopId: 'build', runId: 'run-1', createdAt: '2026-11-30T10:00:00.000Z' }]
      }

      const listed = yield* get('/workspaces/workspace-1/loop-runs?loops=build,plan&teamId=team-1', {
        latestForLoops: input => Effect.sync(() => ((asked = input), latest))
      })

      expect(listed).toEqual({ status: 200, body: latest })
      expect(asked).toEqual({ workspaceId: 'workspace-1', loops: ['build', 'plan'], teamId: 'team-1' })
    })
  )
})

describe('requireRunAccess', () => {
  const pmRun: Run = {
    id: 'run-pm',
    workspaceId: 'workspace-1',
    loopId: 'pm',
    resourceVersion: 1,
    status: 'running',
    trigger: { event: 'manual.requested', eventId: 'event-pm', occurredAt: ingress.event.occurredAt, metadata: {} },
    state: { stepStates: [], resultMetadata: {} },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z'
  }

  const outsider = { actorType: 'human', actorId: 'user-outside', userId: 'user-outside' } as const

  // Only an outsider of the Run's private Mission is refused the Run.
  // SAFETY: test double; only the members this test exercises are provided.
  const missionReader = RunService.of({
    get: () =>
      Effect.flatMap(TeamReader, reader =>
        reader?.person === outsider.userId
          ? Effect.fail(new ApplicationNotFoundError('Run not found'))
          : Effect.succeed(pmRun)
      )
  } as never)

  const access = (run: Run) =>
    requireRunAccess(outsider, run).pipe(
      Effect.provide(baseContext().pipe(Context.add(RunService, missionReader))),
      Effect.exit
    )

  it.effect('reads a Run with no Task as the actor, whomever the caller reads for', () =>
    Effect.gen(function* () {
      expect(Exit.isFailure(yield* access(pmRun))).toBe(true)
      expect(Exit.isFailure(yield* access(pmRun).pipe(Effect.provideService(TeamReader, undefined)))).toBe(true)
    })
  )

  it.effect('lets a Run with a Task through on its Team alone', () =>
    Effect.gen(function* () {
      expect(Exit.isSuccess(yield* access({ ...pmRun, taskId: 'task-1' }))).toBe(true)
    })
  )
})
