import { TestFailure } from '@kitman/core/test-failure'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import { describe, expect, vi, it } from '@effect/vitest'
import {
  LiveEventTypes,
  type LiveEvent,
  type LivePresenceEntry,
  type LiveScope,
  type Session,
  type SessionUpdate
} from '@kitman/core'
import { AgentBindings, type AgentBinding } from '../auth/agent-actor'
import { BetterAuthService } from '../auth/auth'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError } from '../http-error'
import {
  LiveEventService,
  type LiveEventServiceValue,
  type LiveEventSink,
  type LiveFrameSink
} from '../services/live-event.service'
import { SessionService, type SessionServiceValue } from '../services/session.service'
import { WorkspaceAccessService, type WorkspaceAccessSnapshot } from '../services/workspace-access.service'
import {
  KitmanLivePresenceSubscription,
  KitmanLiveRoot,
  KitmanLiveSession,
  KitmanLiveSubscription,
  KitmanLiveWebSession,
  LiveUnauthorizedError
} from './live-root'

type AuthCalls = {
  readonly agentHeaders: string[]
  readonly oauthHeaders: string[]
  readonly verifiedTokens: string[]
  sessionLookups: number
}

const liveEvent = (overrides: Partial<LiveEvent> = {}): LiveEvent => ({
  id: 'evt-1',
  specversion: '1.0',
  type: LiveEventTypes.TaskUpdated,
  source: '/workspaces/ws_1/tasks/task-1',
  time: '2026-05-30T12:00:00.000Z',
  datacontenttype: 'application/json',
  workspaceid: 'ws_1',
  teamid: 'team-1',
  taskid: 'task-1',
  data: { changedFields: ['status'] },
  ...overrides
})

const taskScope: LiveScope = {
  kind: 'task',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1'
}

const browserAuthSession = {
  id: 'auth-session-1',
  userId: 'user-1',
  createdAt: '2026-05-30T12:00:00.000Z',
  updatedAt: '2026-05-30T12:00:00.000Z',
  expiresAt: '2099-01-01T00:00:00.000Z'
}

const LiveSubscriptionWatchdogIntervalMsForTest = 30_000

type LiveTokenPayload = { readonly [claim: string]: JsonValue }

function createLiveRoot(input: {
  readonly agentSession?: unknown
  readonly oauthUserInfo?: unknown
  readonly agentError?: unknown
  readonly oauthError?: unknown
  readonly liveTokenPayload?: LiveTokenPayload | null
  readonly liveTokenError?: unknown
  readonly browserAuthSession?: {
    readonly id: string
    readonly userId: string
    readonly createdAt: string
    readonly updatedAt: string
    readonly expiresAt: string
  }
  readonly browserAuthSessions?: readonly {
    readonly id: string
    readonly userId: string
    readonly createdAt: string
    readonly updatedAt: string
    readonly expiresAt: string
  }[]
  readonly browserAuthAdapterVersion?: string
  readonly browserAuthLookup?: (
    where: readonly { readonly field: string; readonly value: string }[]
  ) => Promise<object | null>
  readonly workspaceSnapshot?: WorkspaceAccessSnapshot
  readonly workspaceError?: Error | undefined
  readonly workspaceDefect?: unknown
  readonly workspaceActors?: ActorContext[]
  readonly agentBinding?: AgentBinding
  readonly liveEvents?: LiveEventServiceValue
  readonly sessions?: SessionServiceValue
}) {
  const calls: AuthCalls = { agentHeaders: [], oauthHeaders: [], verifiedTokens: [], sessionLookups: 0 }

  const auth = {
    api: {
      verifyJWT: ({ body }: { readonly body: { readonly token: string } }) => {
        calls.verifiedTokens.push(body.token)

        if (input.liveTokenError !== undefined) return Promise.reject(input.liveTokenError)

        return Promise.resolve({ payload: input.liveTokenPayload ?? null })
      },
      getAgentSession: ({ headers }: { readonly headers: Headers }) => {
        calls.agentHeaders.push(headers.get('authorization') ?? '')

        if (input.agentError !== undefined) return Promise.reject(input.agentError)

        return Promise.resolve(input.agentSession ?? null)
      },
      oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
        calls.oauthHeaders.push(headers.get('authorization') ?? '')

        if (input.oauthError !== undefined) return Promise.reject(input.oauthError)

        return Promise.resolve(input.oauthUserInfo ?? null)
      },
      getSession: () =>
        Promise.resolve(
          input.browserAuthSession === undefined
            ? null
            : { session: input.browserAuthSession, user: { id: input.browserAuthSession.userId } }
        )
    },
    $context: Promise.resolve({
      version: input.browserAuthAdapterVersion ?? '1.7.18',
      adapter: {
        findOne: ({ where }: { readonly where: readonly { readonly field: string; readonly value: string }[] }) => {
          calls.sessionLookups += 1

          if (input.browserAuthLookup !== undefined) return input.browserAuthLookup(where)

          const sessionId = where.find(condition => condition.field === 'id')?.value
          const userId = where.find(condition => condition.field === 'userId')?.value

          return Promise.resolve(
            (input.browserAuthSessions ?? []).find(session => session.id === sessionId && session.userId === userId) ??
              null
          )
        }
      }
    })
  }

  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(BetterAuthService, BetterAuthService.of({ auth: auth as never })),
    Context.add(
      AgentBindings,
      AgentBindings.of({ holdsRunner: () => Effect.succeed(true), find: () => Effect.succeed(input.agentBinding) })
    ),
    Context.add(LiveEventService, LiveEventService.of(input.liveEvents ?? createLiveEventService())),
    Context.add(SessionService, SessionService.of(input.sessions ?? createSessionService())),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: actor =>
          Effect.gen(function* () {
            input.workspaceActors?.push(actor)

            if (input.workspaceError !== undefined) return yield* Effect.fail(input.workspaceError)

            if (input.workspaceDefect !== undefined) return yield* Effect.die(input.workspaceDefect)

            return input.workspaceSnapshot ?? {}
          })
      })
    )
  )

  return { calls, root: new KitmanLiveRoot(Effect.runPromiseWith(context)) }
}

/** Fakes only timers and Date, so Effect's scheduler keeps its real setImmediate. */
const withFakeTimers = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    ),
    () => effect,
    () => Effect.sync(() => vi.useRealTimers())
  )

/** Lets the fibers other fibers started run until they wait on a timer or a test's Deferred. */
const settle = Effect.gen(function* () {
  for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow
})

/** bun test's own advance fires only timers already set, and returns before the fibers it wakes have run. */
const advanceTimers = (ms: number) =>
  settle.pipe(Effect.andThen(Effect.promise(() => vi.advanceTimersByTimeAsync(ms))), Effect.andThen(settle))

describe('KitmanLiveRoot.authenticate', () => {
  it.effect('authenticates scoped web live tokens with Workspace membership', () =>
    Effect.gen(function* () {
      const workspaceActors: ActorContext[] = []

      const { calls, root } = createLiveRoot({
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions: [browserAuthSession],
        workspaceSnapshot: { workspaceRole: 'owner' },
        workspaceActors
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({
          token: 'kitman_live_signed-token',
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1'
        })
      )

      expect(calls.verifiedTokens).toEqual(['signed-token'])
      expect(calls.agentHeaders).toEqual([])
      expect(calls.oauthHeaders).toEqual([])
      expect(workspaceActors[0]).toMatchObject({ actorType: 'human', userId: 'user-1', workspaceId: 'ws_1' })
      expect(session.actor).toMatchObject({ actorType: 'human', userId: 'user-1', workspaceRole: 'owner' })
      expect(session.workspaceId).toBe('ws_1')
      expect(session.clientKind).toBe('web')
      expect(session.clientInstanceId).toBe('web-client-1')
    })
  )

  it.effect('rejects scoped web live tokens for a different requested Workspace', () =>
    Effect.gen(function* () {
      const { root } = createLiveRoot({
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions: [browserAuthSession]
      })

      yield* Effect.promise(() =>
        expect(
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_2',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        ).rejects.toBeInstanceOf(ForbiddenError)
      )
    })
  )

  it.effect('rejects web tokens after session revocation or generation change and requires the client instance', () =>
    Effect.gen(function* () {
      const payload = {
        sub: 'user-1',
        kitmanLiveTokenVersion: 1,
        workspaceId: 'ws_1',
        clientKind: 'web',
        clientInstanceId: 'web-client-1',
        authSessionId: 'auth-session-1',
        sessionGeneration: browserAuthSession.updatedAt,
        exp: 4102444800,
        permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
        revocationState: 'active'
      }

      yield* Effect.promise(() =>
        expect(
          createLiveRoot({
            liveTokenPayload: { ...payload, exp: 1 },
            browserAuthSessions: [browserAuthSession]
          }).root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        ).rejects.toMatchObject({ reasonCode: 'token_expired' })
      )

      yield* Effect.promise(() =>
        expect(
          createLiveRoot({ liveTokenPayload: payload, browserAuthSessions: [] }).root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        ).rejects.toBeInstanceOf(LiveUnauthorizedError)
      )

      yield* Effect.promise(() =>
        expect(
          createLiveRoot({
            liveTokenPayload: payload,
            browserAuthSessions: [{ ...browserAuthSession, updatedAt: '2026-05-30T12:01:00.000Z' }]
          }).root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        ).rejects.toMatchObject({ reasonCode: 'session_generation_changed', recovery: 'reauthenticate' })
      )

      yield* Effect.promise(() =>
        expect(
          createLiveRoot({
            liveTokenPayload: payload,
            browserAuthSessions: [{ ...browserAuthSession, createdAt: '2026-05-30T11:00:00.000Z' }]
          }).root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        ).resolves.toBeInstanceOf(KitmanLiveWebSession)
      )

      yield* Effect.promise(() =>
        expect(
          createLiveRoot({ liveTokenPayload: payload, browserAuthSessions: [browserAuthSession] }).root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web'
          })
        ).rejects.toMatchObject({ reasonCode: 'client_instance_required' })
      )

      yield* Effect.promise(() =>
        expect(
          createLiveRoot({ liveTokenPayload: payload, browserAuthSessions: [browserAuthSession] }).root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'tui',
            clientInstanceId: 'web-client-1'
          })
        ).rejects.toMatchObject({ reasonCode: 'token_client_kind_mismatch' })
      )
    })
  )

  it.effect('authenticates human OAuth bearer tokens with Workspace membership', () =>
    Effect.gen(function* () {
      const workspaceActors: ActorContext[] = []

      const { calls, root } = createLiveRoot({
        oauthUserInfo: { sub: 'user-1' },
        workspaceSnapshot: { workspaceRole: 'owner' },
        workspaceActors
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
      )

      expect(session).toBeInstanceOf(KitmanLiveSession)
      expect(calls.agentHeaders).toEqual(['Bearer human-token'])
      expect(calls.oauthHeaders).toEqual(['Bearer human-token'])
      expect(workspaceActors[0]).toMatchObject({ actorType: 'human', userId: 'user-1', credentialType: 'human_oauth' })
      expect(session.actor).toEqual({
        actorType: 'human',
        actorId: 'user-1',
        userId: 'user-1',
        credentialType: 'human_oauth',
        workspaceId: 'ws_1',
        activeWorkspaceId: 'ws_1',
        workspaceRole: 'owner'
      })
      expect(session.clientKind).toBe('tui')
    })
  )

  it.effect(
    'authenticates delegated Agent Auth sessions with human attribution, in the Workspace the person names',
    () =>
      Effect.gen(function* () {
        const { root } = createLiveRoot({
          agentSession: {
            user: { id: 'user-1' },
            agent: {
              id: 'agent-1',
              name: 'OpenCode',
              mode: 'delegated',
              metadata: { workspaceId: 'ws_other' },
              capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
            }
          }
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({ token: 'agent-token', workspaceId: 'ws_1', clientKind: 'mcp_bridge' })
        )

        expect(session.actor).toEqual({
          actorType: 'delegated_agent',
          actorId: 'agent-1',
          delegatedByUserId: 'user-1',
          toolName: 'OpenCode',
          workspaceId: 'ws_1',
          activeWorkspaceId: 'ws_1',
          credentialType: 'agent_auth'
        })
        expect(session.workspaceId).toBe('ws_1')
      })
  )

  it.effect('authenticates autonomous AgentIdentity sessions in the Workspace Kitman bound them to, with no role', () =>
    Effect.gen(function* () {
      const { root } = createLiveRoot({
        agentBinding: { workspaceId: 'ws_1' },
        agentSession: {
          agent: {
            id: 'agent-1',
            name: 'Hermes',
            mode: 'autonomous',
            metadata: { workspaceId: 'ws_other', workspaceRole: 'admin' }
          }
        }
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'autonomous-token', clientKind: 'remote_runtime' })
      )

      expect(session.actor).toEqual({
        actorType: 'agent',
        actorId: 'agent-1',
        agentId: 'agent-1',
        workspaceId: 'ws_1',
        activeWorkspaceId: 'ws_1',
        credentialType: 'agent_auth'
      })
    })
  )

  it.effect('fails closed for invalid credentials and unauthorized Workspaces', () =>
    Effect.gen(function* () {
      const invalid = createLiveRoot({ agentError: new Error('expired'), oauthError: new Error('expired') })
      yield* Effect.promise(() =>
        expect(
          invalid.root.authenticate({ token: 'expired-token', workspaceId: 'ws_1', clientKind: 'tui' })
        ).rejects.toBeInstanceOf(ForbiddenError)
      )

      const unauthorized = createLiveRoot({
        oauthUserInfo: { sub: 'user-1' },
        workspaceError: new ForbiddenError('Workspace membership required')
      })

      yield* Effect.promise(() =>
        expect(
          unauthorized.root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
        ).rejects.toBeInstanceOf(ForbiddenError)
      )
    })
  )
})

describe('KitmanLiveSession', () => {
  it.effect('replays scoped durable events through the authenticated actor', () =>
    Effect.gen(function* () {
      const replayCalls: Array<{ readonly actor: ActorContext; readonly input: unknown }> = []

      const { root } = createLiveRoot({
        oauthUserInfo: { sub: 'user-1' },
        liveEvents: createLiveEventService({
          replay: (actor, input) =>
            Effect.sync(() => {
              replayCalls.push({ actor, input })

              return [liveEvent()]
            })
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
      )

      const events = yield* Effect.promise(() => session.replay({ scope: taskScope, afterEventId: 'evt-0' }))

      expect(events.map(event => event.id)).toEqual(['evt-1'])
      expect(replayCalls[0]?.actor).toMatchObject({ actorType: 'human', actorId: 'user-1', workspaceId: 'ws_1' })
      expect(replayCalls[0]?.input).toEqual({ scope: taskScope, afterEventId: 'evt-0' })
    })
  )

  it.effect('exposes framed replay, subscription, and acknowledgement through explicit web RPCs', () =>
    Effect.gen(function* () {
      const framedCalls: string[] = []

      const { root } = createLiveRoot({
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions: [browserAuthSession],
        liveEvents: createLiveEventService({
          replayWeb: () => Effect.succeed({ events: [], scannedThrough: 'opaque-cursor', hasMore: false }),
          subscribeWeb: (_actor, _input, sink) =>
            Effect.sync(() => {
              framedCalls.push('registered')
              void sink.deliverFrame({
                kind: 'replay_complete',
                subscriptionId: 'framed-sub-1',
                sequence: 1,
                scannedThrough: 'opaque-cursor'
              })

              return {
                subscriptionId: 'framed-sub-1',
                frames: [],
                scannedThrough: 'opaque-cursor',
                status: () => Effect.succeed({ state: 'active' as const }),
                dispose: () => Effect.sync(() => framedCalls.push('disposed'))
              }
            }),
          ackWeb: () =>
            Effect.succeed({
              subscriptionId: 'framed-sub-1',
              cursor: 'opaque-cursor',
              frameSequence: 1,
              acknowledged: true as const,
              acknowledgedAt: '2026-05-30T12:00:01.000Z'
            })
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({
          token: 'kitman_live_signed-token',
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1'
        })
      )

      yield* Effect.promise(() =>
        expect(session.replayWeb({ scope: { kind: 'workspace', workspaceId: 'ws_1' } })).resolves.toMatchObject({
          scannedThrough: 'opaque-cursor'
        })
      )
      const delivered: string[] = []

      const subscription = yield* Effect.promise(() =>
        session.subscribeWeb(
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          {
            deliverFrame: frame => {
              delivered.push(frame.kind)
            }
          }
        )
      )

      yield* Effect.promise(() => expect(subscription.status()).resolves.toEqual({ state: 'active' }))
      yield* Effect.promise(() =>
        expect(
          session.ackWeb({
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            subscriptionId: subscription.subscriptionId,
            cursor: 'opaque-cursor',
            frameSequence: 1
          })
        ).resolves.toMatchObject({ acknowledged: true })
      )
      yield* Effect.promise(() => subscription.dispose())

      expect(framedCalls).toEqual(['registered', 'disposed'])
      expect(delivered).toEqual(['replay_complete'])
    })
  )

  it.effect('subscribes a sink and supports explicit disposal', () =>
    Effect.gen(function* () {
      const delivered: LiveEvent[] = []
      const disposed: string[] = []

      const { root } = createLiveRoot({
        oauthUserInfo: { sub: 'user-1' },
        liveEvents: createLiveEventService({
          subscribe: (_actor, _input, _sink) =>
            Effect.sync(() => ({
              subscriptionId: 'sub-1',
              events: [liveEvent({ id: 'evt-replay' })],
              status: () => Effect.succeed({ state: 'active' as const }),
              dispose: () =>
                Effect.sync(() => {
                  disposed.push('sub-1')
                })
            }))
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
      )

      const subscription = yield* Effect.promise(() =>
        session.subscribe(
          { scope: taskScope },
          {
            deliver: event => {
              delivered.push(event)
            }
          }
        )
      )

      yield* Effect.promise(() => subscription.dispose())

      expect(subscription).toBeInstanceOf(KitmanLiveSubscription)
      expect(subscription.subscriptionId).toBe('sub-1')
      expect(subscription.events.map(event => event.id)).toEqual(['evt-replay'])
      expect(delivered).toEqual([])
      expect(disposed).toEqual(['sub-1'])
    })
  )

  it.live('invalidates a web subscription on delivery when the auth session is revoked without clearing its data', () =>
    withFakeTimers(
      Effect.gen(function* () {
        const browserAuthSessions = [browserAuthSession]
        let deliveredSink: LiveEventSink | undefined
        let disposeCount = 0

        const { calls, root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthSessions,
          liveEvents: createLiveEventService({
            subscribe: (_actor, _input, sink) =>
              Effect.sync(() => {
                deliveredSink = sink

                return {
                  subscriptionId: 'web-sub-1',
                  events: [liveEvent({ id: 'trusted-event' })],
                  status: () => Effect.succeed({ state: 'active' as const }),
                  dispose: () =>
                    Effect.sync(() => {
                      disposeCount += 1
                    })
                }
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        const subscription = yield* Effect.promise(() =>
          session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined })
        )

        expect(calls.sessionLookups).toBe(2)
        browserAuthSessions.splice(0, browserAuthSessions.length)

        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest - 1)
        expect(disposeCount).toBe(0)
        yield* advanceTimers(1)

        yield* Effect.promise(() =>
          expect(deliveredSink?.deliver(liveEvent())).rejects.toMatchObject({
            reasonCode: 'session_revoked',
            recovery: 'reauthenticate'
          })
        )
        expect(calls.sessionLookups).toBe(3)
        expect(disposeCount).toBe(1)
        expect(
          subscription.frames
            .filter((frame): frame is Extract<typeof frame, { kind: 'replay_event' }> => frame.kind === 'replay_event')
            .map(frame => frame.event.id)
        ).toEqual(['trusted-event'])
      })
    )
  )

  it.live('delivers frames on the last membership pass and drops the subscription at the next tick that fails', () =>
    withFakeTimers(
      Effect.gen(function* () {
        const workspaceActors: ActorContext[] = []
        let membershipError: Error | undefined
        let deliveredSink: LiveEventSink | undefined
        let disposeCount = 0

        const { root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthSessions: [browserAuthSession],
          workspaceActors,
          get workspaceError() {
            return membershipError
          },
          liveEvents: createLiveEventService({
            subscribe: (_actor, _input, sink) =>
              Effect.sync(() => {
                deliveredSink = sink

                return {
                  subscriptionId: 'membership-sub-1',
                  events: [],
                  status: () => Effect.succeed({ state: 'active' as const }),
                  dispose: () => Effect.sync(() => void disposeCount++)
                }
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        yield* Effect.promise(() => session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined }))
        const subscribed = workspaceActors.length

        for (let index = 0; index < 3; index += 1)
          yield* Effect.promise(() => Promise.resolve(deliveredSink?.deliver(liveEvent())))
        expect(workspaceActors.length).toBe(subscribed)

        membershipError = new ForbiddenError('Workspace membership required')
        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest)
        expect(workspaceActors.length).toBe(subscribed + 1)
        expect(disposeCount).toBe(1)

        yield* Effect.promise(() =>
          expect(Promise.resolve(deliveredSink?.deliver(liveEvent()))).rejects.toBeInstanceOf(ForbiddenError)
        )
      })
    )
  )

  it.live('drops the subscription at a tick whose membership check dies', () =>
    withFakeTimers(
      Effect.gen(function* () {
        let membershipDefect: Error | undefined
        let disposeCount = 0

        const { root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthSessions: [browserAuthSession],
          get workspaceDefect() {
            return membershipDefect
          },
          liveEvents: createLiveEventService({
            subscribe: () =>
              Effect.succeed({
                subscriptionId: 'membership-sub-1',
                events: [],
                status: () => Effect.succeed({ state: 'active' as const }),
                dispose: () => Effect.sync(() => void disposeCount++)
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        yield* Effect.promise(() => session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined }))

        membershipDefect = new Error('bug')
        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest)
        expect(disposeCount).toBe(1)
      })
    )
  )

  it.live('serializes concurrent refreshes and permanently poisons stale authorization cache', () =>
    withFakeTimers(
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
        let lookupCount = 0
        const firstLookup = Deferred.makeUnsafe<typeof browserAuthSession | null>()

        let subscriptionCount = 0

        const { calls, root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthLookup: () => {
            lookupCount += 1

            if (lookupCount === 4) return runPromise(Deferred.await(firstLookup))

            if (lookupCount === 5)
              return Promise.resolve({ ...browserAuthSession, updatedAt: '2026-05-30T12:01:00.000Z' })

            return Promise.resolve(browserAuthSession)
          },
          liveEvents: createLiveEventService({
            subscribe: () =>
              Effect.succeed({
                subscriptionId: `race-sub-${++subscriptionCount}`,
                events: [],
                status: () => Effect.succeed({ state: 'active' as const }),
                dispose: () => Effect.void
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        const firstSubscription = yield* Effect.promise(() =>
          session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined })
        )

        const secondSubscription = yield* Effect.promise(() =>
          session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined })
        )

        expect(lookupCount).toBe(3)

        // The session's one watchdog refreshes at the tick; a replay whose cached session went stale meanwhile
        // refreshes too, and waits for the watchdog's refresh to finish.
        yield* settle
        const tick = vi.advanceTimersByTimeAsync(LiveSubscriptionWatchdogIntervalMsForTest)

        for (let attempt = 0; attempt < 10 && calls.sessionLookups < 4; attempt += 1) yield* Effect.yieldNow
        const staleReplay = session.replayWeb({ scope: taskScope })

        for (let attempt = 0; attempt < 10; attempt += 1) yield* Effect.yieldNow
        expect(calls.sessionLookups).toBe(4)
        yield* Deferred.succeed(firstLookup, browserAuthSession)
        yield* Effect.promise(() => tick)

        yield* Effect.promise(() =>
          expect(staleReplay).rejects.toMatchObject({ reasonCode: 'session_generation_changed' })
        )
        yield* Effect.promise(() =>
          expect(session.replayWeb({ scope: taskScope })).rejects.toMatchObject({
            reasonCode: 'session_generation_changed'
          })
        )
        expect(calls.sessionLookups).toBe(5)
        yield* Effect.promise(() => firstSubscription.dispose())
        yield* Effect.promise(() => secondSubscription.dispose())
      })
    )
  )

  it.effect('rejects and disposes a subscription revoked immediately after registration', () =>
    Effect.gen(function* () {
      const browserAuthSessions = [browserAuthSession]
      let disposeCount = 0

      const { root } = createLiveRoot({
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions,
        liveEvents: createLiveEventService({
          subscribe: () =>
            Effect.sync(() => {
              browserAuthSessions.splice(0, browserAuthSessions.length)

              return {
                subscriptionId: 'immediate-revocation-sub-1',
                events: [],
                status: () => Effect.succeed({ state: 'active' as const }),
                dispose: () =>
                  Effect.sync(() => {
                    disposeCount += 1
                  })
              }
            })
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({
          token: 'kitman_live_signed-token',
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1'
        })
      )

      yield* Effect.promise(() =>
        expect(session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined })).rejects.toMatchObject({
          reasonCode: 'session_revoked'
        })
      )
      expect(disposeCount).toBe(1)
    })
  )

  it.live('allows a delivery admitted before revocation observation to finish', () =>
    withFakeTimers(
      Effect.gen(function* () {
        const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())
        const browserAuthSessions = [browserAuthSession]
        let deliveredSink: LiveEventSink | undefined
        let deliveryStarted = false
        const delivery = Deferred.makeUnsafe<void>()

        let disposeCount = 0

        const { root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthSessions,
          liveEvents: createLiveEventService({
            subscribe: (_actor, _input, sink) =>
              Effect.sync(() => {
                deliveredSink = sink

                return {
                  subscriptionId: 'in-flight-sub-1',
                  events: [],
                  status: () => Effect.succeed({ state: 'active' as const }),
                  dispose: () =>
                    Effect.sync(() => {
                      disposeCount += 1
                    })
                }
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        const subscription = yield* Effect.promise(() =>
          session.subscribeWeb(
            { scope: taskScope },
            {
              deliverFrame: () => {
                deliveryStarted = true

                return runPromise(Deferred.await(delivery))
              }
            }
          )
        )

        const deliveryPromise = deliveredSink?.deliver(liveEvent())

        for (let attempt = 0; attempt < 10 && !deliveryStarted; attempt += 1) yield* Effect.yieldNow
        expect(deliveryStarted).toBe(true)

        browserAuthSessions.splice(0, browserAuthSessions.length)
        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest)
        expect(disposeCount).toBe(1)
        yield* Deferred.succeed(delivery, undefined)
        yield* Effect.promise(() => expect(deliveryPromise).resolves.toBeUndefined())
        yield* Effect.promise(() => subscription.dispose())
        expect(disposeCount).toBe(1)
      })
    )
  )

  it.effect('uses a bounded Better Auth session-ID lookup instead of scanning sessions', () =>
    Effect.gen(function* () {
      const manySessions = Array.from({ length: 101 }, (_, index) => ({
        ...browserAuthSession,
        id: `auth-session-${index}`
      }))

      const { calls, root } = createLiveRoot({
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions: manySessions
      })

      yield* Effect.promise(() =>
        expect(
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        ).resolves.toBeInstanceOf(KitmanLiveWebSession)
      )
      expect(calls.sessionLookups).toBe(1)
    })
  )

  it.effect('fails closed when the Better Auth private adapter version is unsupported', () =>
    Effect.gen(function* () {
      const { root } = createLiveRoot({
        browserAuthAdapterVersion: '1.6.24',
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions: [browserAuthSession]
      })

      yield* Effect.promise(() =>
        expect(
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        ).rejects.toMatchObject({ reasonCode: 'session_revoked' })
      )
    })
  )

  it.live('rechecks a session once per interval however many subscriptions it has, and revokes them all at once', () =>
    withFakeTimers(
      Effect.gen(function* () {
        const browserAuthSessions = [browserAuthSession]
        const disposed: string[] = []
        let subscriptionCount = 0

        const { calls, root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthSessions,
          liveEvents: createLiveEventService({
            subscribe: () =>
              Effect.sync(() => {
                const subscriptionId = `shared-sub-${++subscriptionCount}`

                return {
                  subscriptionId,
                  events: [],
                  status: () => Effect.succeed({ state: 'active' as const }),
                  dispose: () => Effect.sync(() => void disposed.push(subscriptionId))
                }
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        for (let index = 0; index < 3; index += 1)
          yield* Effect.promise(() => session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined }))
        const subscribed = calls.sessionLookups

        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest)
        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest)
        expect(calls.sessionLookups - subscribed).toBe(2)
        expect(disposed).toEqual([])

        browserAuthSessions.splice(0, browserAuthSessions.length)
        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest)
        expect(calls.sessionLookups - subscribed).toBe(3)
        expect(disposed.toSorted()).toEqual(['shared-sub-1', 'shared-sub-2', 'shared-sub-3'])

        yield* advanceTimers(LiveSubscriptionWatchdogIntervalMsForTest * 2)
        expect(calls.sessionLookups - subscribed).toBe(3)
      })
    )
  )

  it.live('watchdogs quiet presence subscriptions and clears the timer on disposal', () =>
    withFakeTimers(
      Effect.gen(function* () {
        const browserAuthSessions = [browserAuthSession]
        let disposeCount = 0

        const { calls, root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthSessions,
          liveEvents: createLiveEventService({
            subscribePresence: () =>
              Effect.succeed({
                subscriptionId: 'quiet-presence-sub-1',
                entries: [],
                dispose: () =>
                  Effect.sync(() => {
                    disposeCount += 1
                  })
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        const subscription = yield* Effect.promise(() =>
          session.subscribePresence({ scope: taskScope }, { deliverPresence: () => undefined })
        )

        expect(calls.sessionLookups).toBe(2)
        yield* Effect.promise(() => subscription.dispose())
        yield* advanceTimers(10_000)
        expect(calls.sessionLookups).toBe(2)
        expect(disposeCount).toBe(1)
      })
    )
  )

  it.live('disposes durable and presence targets on transport disposal without watchdog lookups', () =>
    withFakeTimers(
      Effect.gen(function* () {
        let durableDisposeCount = 0
        let presenceDisposeCount = 0

        const { calls, root } = createLiveRoot({
          liveTokenPayload: {
            sub: 'user-1',
            kitmanLiveTokenVersion: 1,
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1',
            authSessionId: 'auth-session-1',
            sessionGeneration: browserAuthSession.updatedAt,
            exp: 4102444800,
            permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
            revocationState: 'active'
          },
          browserAuthSessions: [browserAuthSession],
          liveEvents: createLiveEventService({
            subscribe: () =>
              Effect.succeed({
                subscriptionId: 'transport-durable-sub-1',
                events: [],
                status: () => Effect.succeed({ state: 'active' as const }),
                dispose: () => Effect.sync(() => void durableDisposeCount++)
              }),
            subscribePresence: () =>
              Effect.succeed({
                subscriptionId: 'transport-presence-sub-1',
                entries: [],
                dispose: () => Effect.sync(() => void presenceDisposeCount++)
              })
          })
        })

        const session = yield* Effect.promise(() =>
          root.authenticate({
            token: 'kitman_live_signed-token',
            workspaceId: 'ws_1',
            clientKind: 'web',
            clientInstanceId: 'web-client-1'
          })
        )

        const durable = yield* Effect.promise(() =>
          session.subscribeWeb({ scope: taskScope }, { deliverFrame: () => undefined })
        )

        const presence = yield* Effect.promise(() =>
          session.subscribePresence({ scope: taskScope }, { deliverPresence: () => undefined })
        )

        expect(calls.sessionLookups).toBe(3)

        durable[Symbol.dispose]()
        presence[Symbol.dispose]()
        yield* Effect.promise(() => durable.dispose())
        yield* Effect.promise(() => presence.dispose())
        yield* advanceTimers(10_000)

        expect(calls.sessionLookups).toBe(3)
        expect(durableDisposeCount).toBe(1)
        expect(presenceDisposeCount).toBe(1)
      })
    )
  )

  it.effect('acknowledges delivered events through LiveEventService', () =>
    Effect.gen(function* () {
      const ackCalls: unknown[] = []

      const { root } = createLiveRoot({
        oauthUserInfo: { sub: 'user-1' },
        liveEvents: createLiveEventService({
          ack: (_actor, input) =>
            Effect.sync(() => {
              ackCalls.push(input)

              return {
                eventId: 'evt-1',
                subscriptionId: 'sub-1',
                acknowledged: true as const,
                acknowledgedAt: '2026-05-30T12:00:01.000Z'
              }
            })
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
      )

      yield* Effect.promise(() =>
        expect(session.ack({ scope: taskScope, subscriptionId: 'sub-1', eventId: 'evt-1' })).resolves.toMatchObject({
          acknowledged: true
        })
      )
      expect(ackCalls).toEqual([{ scope: taskScope, subscriptionId: 'sub-1', eventId: 'evt-1' }])
    })
  )

  it.effect('delegates presence RPCs with authenticated actor and browser client instance', () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly method: string
        readonly actor: ActorContext
        readonly workspaceId?: string
        readonly session?: unknown
        readonly input?: unknown
      }> = []

      const delivered: string[] = []

      const presenceEntry: LivePresenceEntry = {
        id: 'presence-1',
        workspaceId: 'ws_1',
        scope: taskScope,
        state: 'viewing_task',
        subjectId: 'task-1',
        metadata: {},
        actorId: 'user-1',
        actorType: 'human',
        clientKind: 'web',
        clientInstanceId: 'web-client-1',
        updatedAt: '2026-05-31T12:00:00.000Z',
        expiresAt: '2026-05-31T12:01:00.000Z'
      }

      const disposed: string[] = []

      const { root } = createLiveRoot({
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions: [browserAuthSession],
        liveEvents: createLiveEventService({
          publishPresence: (actor, session, input) =>
            Effect.sync(() => {
              calls.push({ method: 'publishPresence', actor, session, input })

              return presenceEntry
            }),
          subscribePresence: (actor, input, sink) =>
            Effect.sync(() => {
              calls.push({ method: 'subscribePresence', actor, input })
              void sink.deliverPresence({ type: 'upsert', entry: presenceEntry })

              return {
                subscriptionId: 'presence-sub-1',
                entries: [presenceEntry],
                dispose: () =>
                  Effect.sync(() => {
                    disposed.push('presence-sub-1')
                  })
              }
            }),
          clearPresence: (actor, workspaceId, session) =>
            Effect.sync(() => {
              calls.push({ method: 'clearPresence', actor, workspaceId, session })
            })
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({
          token: 'kitman_live_signed-token',
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1'
        })
      )

      yield* Effect.promise(() =>
        expect(session.publishPresence({ scope: taskScope, state: 'viewing_task' })).resolves.toEqual(presenceEntry)
      )

      const subscription = yield* Effect.promise(() =>
        session.subscribePresence(
          { scope: taskScope },
          {
            deliverPresence: message => {
              delivered.push(message.type)
            }
          }
        )
      )

      yield* Effect.promise(() => subscription.dispose())
      yield* Effect.promise(() => session.clearPresence())

      expect(subscription).toBeInstanceOf(KitmanLivePresenceSubscription)
      expect(subscription.subscriptionId).toBe('presence-sub-1')
      expect(subscription.entries).toEqual([presenceEntry])
      expect(disposed).toEqual(['presence-sub-1'])
      yield* Effect.yieldNow
      expect(delivered).toEqual(['upsert'])
      expect(calls.map(call => call.method)).toEqual(['publishPresence', 'subscribePresence', 'clearPresence'])
      expect(calls[2]).toMatchObject({
        workspaceId: 'ws_1'
      })
      expect(calls[0]).toMatchObject({
        actor: { actorType: 'human', actorId: 'user-1', workspaceId: 'ws_1' },
        session: { clientKind: 'web', clientInstanceId: 'web-client-1' },
        input: { scope: taskScope, state: 'viewing_task' }
      })
    })
  )

  it.effect('clears session presence when the RPC session is disposed', () =>
    Effect.gen(function* () {
      const cleared: Array<{ readonly workspaceId: string; readonly clientInstanceId?: string }> = []

      const { root } = createLiveRoot({
        liveTokenPayload: {
          sub: 'user-1',
          kitmanLiveTokenVersion: 1,
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1',
          authSessionId: 'auth-session-1',
          sessionGeneration: browserAuthSession.updatedAt,
          exp: 4102444800,
          permittedScope: { kind: 'workspace', workspaceId: 'ws_1' },
          revocationState: 'active'
        },
        browserAuthSessions: [browserAuthSession],
        liveEvents: createLiveEventService({
          clearPresence: (_actor, workspaceId, session) =>
            Effect.sync(() => {
              cleared.push({
                workspaceId,
                ...(session.clientInstanceId === undefined ? undefined : { clientInstanceId: session.clientInstanceId })
              })
            })
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({
          token: 'kitman_live_signed-token',
          workspaceId: 'ws_1',
          clientKind: 'web',
          clientInstanceId: 'web-client-1'
        })
      )

      yield* Effect.promise(() => session.dispose())
      yield* Effect.promise(() => session.dispose())

      expect(cleared).toEqual([{ workspaceId: 'ws_1', clientInstanceId: 'web-client-1' }])
    })
  )

  it.effect('delegates session RPCs through the authenticated actor', () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly method: string
        readonly actor?: ActorContext
        readonly sessionId?: string
        readonly input: unknown
      }> = []

      const updateResult: SessionUpdate = {
        id: 'update-1',
        sessionId: 'session-1',
        taskId: 'task-1',
        kind: 'handoff',
        content: 'Handoff summary',
        metadata: {},
        createdAt: '2026-05-30T12:00:00.000Z'
      }

      const endedSession: Session = {
        id: 'session-1',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        actorType: 'agent',
        actorId: 'agent-1',
        status: 'ended',
        runtimeMetadata: {},
        modelMetadata: {},
        startedAt: '2026-05-30T12:00:00.000Z',
        endedAt: '2026-05-30T12:05:00.000Z',
        createdAt: '2026-05-30T12:00:00.000Z',
        updatedAt: '2026-05-30T12:05:00.000Z'
      }

      const { root } = createLiveRoot({
        oauthUserInfo: { sub: 'user-1' },
        sessions: createSessionService({
          recordUpdate: (actor, sessionId, input) =>
            Effect.sync(() => {
              calls.push({ method: 'recordSessionUpdate', actor, sessionId, input })

              return updateResult
            }),
          end: (actor, sessionId, input) =>
            Effect.sync(() => {
              calls.push({ method: 'endSession', actor, sessionId, input })

              return endedSession
            })
        })
      })

      const session = yield* Effect.promise(() =>
        root.authenticate({ token: 'human-token', workspaceId: 'ws_1', clientKind: 'tui' })
      )

      yield* Effect.promise(() =>
        expect(session.recordSessionUpdate('session-1', { kind: 'handoff', content: 'Handoff summary' })).resolves.toBe(
          updateResult
        )
      )
      yield* Effect.promise(() =>
        expect(session.endSession('session-1', { summary: 'Done' })).resolves.toBe(endedSession)
      )

      expect(calls).toHaveLength(2)
      expect(calls.map(call => call.method)).toEqual(['recordSessionUpdate', 'endSession'])
      expect(calls.every(call => call.actor?.actorId === 'user-1')).toBe(true)
    })
  )
})

function createLiveEventService(overrides: Partial<LiveEventServiceValue> = {}): LiveEventServiceValue {
  const legacySubscribe = overrides.subscribe

  const framedSubscribe: LiveEventServiceValue['subscribeWeb'] =
    overrides.subscribeWeb ??
    (legacySubscribe === undefined
      ? undefined
      : (actor, input, sink: LiveFrameSink) =>
          legacySubscribe(actor, input, {
            deliver: event =>
              sink.deliverFrame({
                kind: 'live_event',
                subscriptionId: 'legacy-web-sub',
                sequence: 1,
                // SAFETY: the double forwards a legacy event as a web frame; the session under test only relays it.
                event: { ...event, cursor: event.cursor ?? 'v1.MA' } as never
              })
          }).pipe(
            Effect.map(handle => ({
              subscriptionId: handle.subscriptionId,
              frames: [
                ...handle.events.map((event, index) => ({
                  kind: 'replay_event' as const,
                  subscriptionId: handle.subscriptionId,
                  sequence: index + 1,
                  // SAFETY: test double; only the members this test exercises are provided.
                  event: { ...event, cursor: event.cursor ?? 'v1.MA' } as never
                })),
                {
                  kind: 'replay_complete' as const,
                  subscriptionId: handle.subscriptionId,
                  sequence: handle.events.length + 1,
                  scannedThrough: 'v1.MA'
                }
              ],
              // SAFETY: test double; only the members this test exercises are provided.
              scannedThrough: 'v1.MA' as never,
              status: () => Effect.succeed({ state: 'active' as const }),
              dispose: handle.dispose
            }))
          ))

  return {
    append: () => Effect.fail(new TestFailure({ message: 'not used' })),
    replay: () => Effect.succeed([]),
    withTransaction: operation =>
      operation({
        // SAFETY: test double; only the members this test exercises are provided.
        db: {} as never,
        append: () => Effect.fail(new TestFailure({ message: 'not used' })),
        appendMany: () => Effect.fail(new TestFailure({ message: 'not used' }))
      }),
    ...overrides,
    ...(framedSubscribe === undefined ? undefined : { subscribeWeb: framedSubscribe })
  }
}

function createSessionService(overrides: Partial<SessionServiceValue> = {}): SessionServiceValue {
  return {
    create: () => Effect.fail(new TestFailure({ message: 'not used' })),
    list: () => Effect.fail(new TestFailure({ message: 'not used' })),
    get: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listUpdates: () => Effect.fail(new TestFailure({ message: 'not used' })),
    end: () => Effect.fail(new TestFailure({ message: 'not used' })),
    recordUpdate: () => Effect.fail(new TestFailure({ message: 'not used' })),
    ...overrides
  }
}
