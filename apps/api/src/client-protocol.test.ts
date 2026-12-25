import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from './app'
import { AgentBindings } from './auth/agent-actor'
import { HeldWorkProtocols } from './auth/client-protocol'
import type { AppConfigValue } from './infra/config'
import { RunnerService } from './services/runner.service'
import { WorkspaceAccessService } from './services/workspace-access.service'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const protocolHeader = 'x-kitman-rpc-protocol'

/** The OAuth client each bearer was issued to. */
const oauthClients = new Map([
  ['Bearer cli-token', { sub: 'ada', kitman_client_id: 'kitman-cli' }],
  ['Bearer connector-token', { sub: 'ada', kitman_client_id: 'claude-connector' }]
])

/** An app whose callers are a CLI's OAuth token, a Runner's agent bearer, or a browser session; counts route reads. */
const appFor = () =>
  Effect.gen(function* () {
    const reached: string[] = []
    const outdated: { readonly runnerId: string; readonly sent: string | undefined }[] = []
    const heartbeats: { readonly protocolOutdated: boolean | undefined }[] = []

    const context = Context.make(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: actor => Effect.sync(() => (reached.push(actor.actorType), { workspaceRole: 'member' }))
      })
    ).pipe(
      Context.add(HeldWorkProtocols, [5]),
      Context.add(
        AgentBindings,
        AgentBindings.of({
          holdsRunner: () => Effect.succeed(true),
          find: () => Effect.succeed({ workspaceId: 'ws_1', runnerId: 'runner-1' })
        })
      ),
      Context.add(
        RunnerService,
        // SAFETY: test double; only the members this test exercises are provided.
        RunnerService.of({
          clientProtocolOutdated: (runnerId: string, sent: string | undefined) =>
            Effect.sync(() => outdated.push({ runnerId, sent })),
          heartbeat: (
            _actor: never,
            _runnerId: string,
            _input: never,
            options?: { readonly protocolOutdated?: boolean }
          ) => Effect.sync(() => (heartbeats.push({ protocolOutdated: options?.protocolOutdated }), {}))
        } as never)
      )
    )

    const app = yield* createApp({
      context,
      config,
      // SAFETY: test double; only the members this test exercises are provided.
      auth: {
        handler: () => new Response('auth'),
        api: {
          getAgentSession: ({ headers }: { readonly headers: Headers }) =>
            Promise.resolve(
              headers.get('authorization') === 'Bearer runner-token'
                ? { agent: { id: 'runner-agent', mode: 'autonomous' } }
                : null
            ),
          oauth2UserInfo: ({ headers }: { readonly headers: Headers }) =>
            Promise.resolve(oauthClients.get(headers.get('authorization') ?? '') ?? null),
          getSession: ({ headers }: { readonly headers: Headers }) =>
            Promise.resolve(
              headers.get('cookie') === 'session=browser'
                ? { user: { id: 'ada' }, session: { activeOrganizationId: 'ws_1' } }
                : null
            )
        }
      } as never
    })

    const call = (headers: Record<string, string>) =>
      Effect.promise(() => app.handle(new Request('http://localhost/v1/me?workspaceId=ws_1', { headers })))

    const heartbeat = (headers: Record<string, string>) =>
      Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/runners/runner-1/heartbeat', {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: '{}'
          })
        )
      )

    return { call, heartbeat, reached, outdated, heartbeats }
  })

const asCli = { authorization: 'Bearer cli-token' }

const asRunner = { authorization: 'Bearer runner-token' }

describe('Client protocol', () => {
  for (const [caller, credential] of [
    ['CLI', asCli],
    ['Runner', asRunner]
  ] as const)
    for (const [sent, headers] of [
      ['no protocol', {}],
      ['protocol 1', { [protocolHeader]: '1' }],
      ['protocol 2, from before Projects were deliverables', { [protocolHeader]: '2' }],
      ['protocol 3, from before Teams owned what Codebases did', { [protocolHeader]: '3' }],
      ['protocol 4, from before a Step held Secret references', { [protocolHeader]: '4' }],
      ['protocol 5, from before work had a resource class', { [protocolHeader]: '5' }],
      ['protocol 6, from before a Loop asked in the decision schema', { [protocolHeader]: '6' }]
    ] as const)
      it.effect(`refuses a ${caller} that sends ${sent} with 426, naming the version to install`, () =>
        Effect.gen(function* () {
          const { call, reached } = yield* appFor()
          const response = yield* call({ ...credential, ...headers })

          expect(response.status).toBe(426)
          expect(yield* Effect.promise(() => response.json())).toMatchObject({
            error: { code: 'client_protocol_outdated', message: expect.stringContaining('protocol 7') }
          })
          expect(reached).toEqual([])
        })
      )

  it.effect('opens update_required on the Runner it refuses for an outdated protocol, and on no CLI', () =>
    Effect.gen(function* () {
      const { call, outdated } = yield* appFor()

      expect((yield* call({ ...asRunner, [protocolHeader]: '5' })).status).toBe(426)
      expect((yield* call({ ...asCli, [protocolHeader]: '5' })).status).toBe(426)
      expect((yield* call({ ...asRunner, [protocolHeader]: '7' })).status).toBe(200)
      expect(outdated).toEqual([{ runnerId: 'runner-1', sent: '5' }])
    })
  )

  it.effect(
    'takes the heartbeats of a Runner on an older protocol whose held work it reads, keeping update_required open, and refuses it the rest',
    () =>
      Effect.gen(function* () {
        const { call, heartbeat, outdated, heartbeats } = yield* appFor()
        const onOlder = { ...asRunner, [protocolHeader]: '5' }

        // The fake heartbeat answers no Runner, so a heartbeat it served fails the response schema instead.
        expect((yield* heartbeat(onOlder)).status).not.toBe(426)
        expect((yield* call(onOlder)).status).toBe(426)
        expect((yield* heartbeat({ ...asRunner, [protocolHeader]: '4' })).status).toBe(426)
        expect((yield* heartbeat({ ...asCli, [protocolHeader]: '5' })).status).toBe(426)
        expect((yield* heartbeat({ ...asRunner, [protocolHeader]: '7' })).status).not.toBe(426)
        expect(heartbeats).toEqual([{ protocolOutdated: true }, { protocolOutdated: false }])
        expect(outdated.map(({ sent }) => sent)).toEqual(['5', '5', '4'])
      })
  )

  it.effect('serves the CLI and a Runner that send the current protocol', () =>
    Effect.gen(function* () {
      const { call, reached } = yield* appFor()

      expect((yield* call({ ...asCli, [protocolHeader]: '7' })).status).toBe(200)
      expect((yield* call({ ...asRunner, [protocolHeader]: '7' })).status).toBe(200)
      expect(reached).toEqual(['human'])
    })
  )

  it.effect('serves a browser session, and another OAuth client, that send no protocol', () =>
    Effect.gen(function* () {
      const { call, reached } = yield* appFor()

      expect((yield* call({ cookie: 'session=browser' })).status).toBe(200)
      expect((yield* call({ authorization: 'Bearer connector-token' })).status).toBe(200)
      expect(reached).toEqual(['human', 'human'])
    })
  )
})
