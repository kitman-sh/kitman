import { describe, expect, it } from '@effect/vitest'
import type { BlockedPolicies } from '@kitman/core'
import type { KitSetupEntry } from '@kitman/agent-runtime/kit-setup-materializer'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as BunServicesLayer from '@effect/platform-bun/BunServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import type * as Scope from 'effect/Scope'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { HarnessSessionLauncher, type HarnessSession } from './converse-attach'
import {
  cliTest,
  exists,
  failureMessage,
  fakeFetch,
  jsonBody,
  logged,
  makeDir,
  withFetch,
  writeText
} from './test-support'

const apiUrl = 'https://api.kitman.test'

const personSession = 'person-session-secret'

const prompt = 'Shape the next Mission with me.'

const focus = '---\nname: focus\ndescription: Keep focus.\n---\n\nOne thing at a time.\n'

const kit: KitSetupEntry = {
  name: '@fixture/pm-kit',
  version: '1.0.0',
  archive: {
    setup: {
      skills: [
        {
          name: 'focus',
          policy: 'recommended',
          source: { kind: 'local_path', path: 'skills/focus' }
        }
      ]
    },
    files: { 'skills/focus/SKILL.md': { utf8: focus } }
  }
}

const archive = encodeUnknownJsonStringSync(kit.archive)

const digest = digestSha256(archive, 'hex')

type Lease = {
  readonly lease: string
  readonly epoch: number
  readonly credential: string
  expired: boolean
}

type Settled = { readonly output: unknown } | { readonly ended: true }

type ConversationState = { live?: Lease | undefined; epoch: number; settled?: Settled; renewed: number }

/** Two seconds from now, so a lease needs renewing within a test. */
const shortExpiry = () => DateTime.formatIso(DateTime.add(DateTime.nowUnsafe(), { seconds: 2 }))

/** A Kitman API holding one Run's converse Step, enforcing its fenced lease as Kitman does. */
const conversationApi = (options: { readonly starter?: boolean; readonly policies?: BlockedPolicies } = {}) => {
  const state: ConversationState = { epoch: 0, renewed: 0 }

  const refuse = (status: number, code: string) => Response.json({ error: { code, message: code } }, { status })
  const leaseLive = () => state.live !== undefined && !state.live.expired

  const settle = (end: Settled) => {
    state.settled = end
    state.live = undefined

    return Response.json({ runId: 'run-1', step: 'talk', ...end })
  }

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const { pathname } = new URL(url)
    const body = jsonBody(init) ?? {}
    const headers = new Headers(init?.headers)

    if (pathname === '/v1/workspaces/workspace-1/kit-chain')
      return Response.json({
        kits: [{ name: kit.name, version: kit.version, setupDigest: digest }],
        skipped: []
      })

    if (pathname === `/v1/workspaces/workspace-1/kit-chain/setups/${digest}`) return Response.json({ archive })

    if (pathname === '/v1/runs/conversation/output' && method === 'POST') {
      if (!leaseLive() || headers.get('x-kitman-converse-credential') !== state.live?.credential)
        return refuse(403, 'conversation_credential_refused')

      return settle({ output: body.output })
    }

    if (pathname === '/v1/runs/conversation/renew' && method === 'POST') {
      const live = state.live

      if (!leaseLive() || live === undefined || body.lease !== live.lease)
        return refuse(409, 'conversation_lease_stale')
      state.renewed += 1

      return Response.json({
        lease: body.lease,
        epoch: live.epoch,
        expiresAt: shortExpiry()
      })
    }

    if (pathname === '/v1/runs/conversation/complete' && method === 'POST') {
      if (!leaseLive() || body.lease !== state.live?.lease) return refuse(409, 'conversation_lease_stale')

      return settle('output' in body ? { output: body.output } : { ended: true })
    }

    if (!pathname.startsWith('/v1/runs/run-1/conversation')) return refuse(404, 'not_found')

    if (options.starter === false) return refuse(403, 'forbidden')

    if (state.settled !== undefined) return refuse(409, 'no_open_conversation')

    if (pathname === '/v1/runs/run-1/conversation')
      return Response.json({
        runId: 'run-1',
        step: 'talk',
        prompt,
        agent: { id: 'pm', role: 'pm', skills: ['focus'] },
        output: { type: 'object' },
        ...(options.policies === undefined ? undefined : { policies: options.policies }),
        attached: leaseLive()
      })

    if (pathname === '/v1/runs/run-1/conversation/claim') {
      if (leaseLive() && body.takeOver !== true) return refuse(409, 'conversation_attached')
      state.epoch += 1
      state.live = {
        lease: `lease-${state.epoch}`,
        epoch: state.epoch,
        credential: `kcv1.session-${state.epoch}`,
        expired: false
      }

      return Response.json({
        lease: state.live.lease,
        epoch: state.live.epoch,
        expiresAt: shortExpiry(),
        credential: state.live.credential
      })
    }

    if (pathname === '/v1/runs/run-1/conversation/end') {
      if (leaseLive()) return refuse(409, 'conversation_attached')

      return settle({ ended: true })
    }

    return refuse(404, 'not_found')
  })

  /** Submits as a stub Harness's Kitman MCP server does, with the session's converse credential. */
  const submit = (session: HarnessSession, output: JsonObject) =>
    Effect.promise(() =>
      fetch(`${apiUrl}/v1/runs/conversation/output`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-kitman-converse-credential': session.env.KITMAN_CONVERSE_CREDENTIAL ?? ''
        },
        body: encodeUnknownJsonStringSync({ output })
      })
    ).pipe(Effect.map(response => response.status))

  return { fetch, state, submit }
}

type Api = ReturnType<typeof conversationApi>

/** A machine with Claude Code installed and logged in, where the person is logged in to Kitman. */
const machine = <A, E>(body: (root: string) => Effect.Effect<A, E, BunServicesLayer.BunServices | Scope.Scope>) =>
  cliTest(root =>
    Effect.gen(function* () {
      yield* makeDir(`${root}/bin`)
      yield* writeText(`${root}/bin/claude`, '')

      return yield* Effect.gen(function* () {
        yield* writeAuthStore({
          sessions: { [apiUrl]: { accessToken: personSession } }
        })
        yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'workspace-1' })

        return yield* body(root)
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            HOME: root,
            XDG_CONFIG_HOME: root,
            PATH: `${root}/bin`,
            ANTHROPIC_API_KEY: 'sk-ant-test'
          })
        )
      )
    })
  )

const attach = (api: Api, harness: (session: HarnessSession) => Effect.Effect<void>, ...flags: string[]) =>
  runEffect(['run', 'attach', 'run-1', ...flags, '--api-url', apiUrl]).pipe(
    withFetch(api.fetch),
    Effect.provideService(HarnessSessionLauncher, harness)
  )

describe('kitman run attach', () => {
  it.live(
    'launches the Harness with the converse credential, the prompt and skills, and its submission completes the Step',
    () =>
      machine(() =>
        Effect.gen(function* () {
          const api = conversationApi()
          const sessions: HarnessSession[] = []
          let skill = false

          yield* attach(api, session =>
            Effect.gen(function* () {
              sessions.push(session)
              skill = yield* exists(`${session.cwd}/.claude/skills/focus/SKILL.md`).pipe(
                Effect.provide(BunServicesLayer.layer),
                Effect.orDie
              )
              expect(yield* api.submit(session, { mission: 'ship it' })).toBe(200)
            })
          )

          const [session] = sessions
          expect(session?.binary).toBe('claude')
          expect(session?.args.slice(-2)).toEqual(['--', prompt])
          expect(session?.args).not.toContain('--dangerously-skip-permissions')
          expect(session?.env.KITMAN_CONVERSE_CREDENTIAL).toBe('kcv1.session-1')
          expect(session?.env.KITMAN_CONVERSE_WORKSPACE).toBe('workspace-1')
          expect(encodeUnknownJsonStringSync(session)).not.toContain(personSession)
          expect(session?.args.join(' ')).toContain('"kitman":{"command":"kitman","args":["mcp","run"]')
          expect(session?.cwd).not.toContain(process.cwd())
          expect(skill).toBe(true)
          expect(api.state.settled).toEqual({ output: { mission: 'ship it' } })
          expect(yield* logged).toContain('submitted or taken over')
        })
      )
  )

  it.live.each([
    { harness: 'codex', login: '.codex/auth.json', bypass: '--dangerously-bypass-approvals-and-sandbox' },
    { harness: 'pi', login: '.pi/agent/auth.json', bypass: '--no-approve' }
  ] as const)(
    'launches a preferred $harness with the prompt after -- and its own approvals',
    ({ harness, login, bypass }) =>
      machine(root =>
        Effect.gen(function* () {
          yield* writeText(`${root}/bin/${harness}`, '')

          const parts = login.split('/').slice(0, -1)

          for (const [index] of parts.entries()) yield* makeDir(`${root}/${parts.slice(0, index + 1).join('/')}`)

          yield* writeText(`${root}/${login}`, '{}')
          yield* writeUserConfig({
            apiUrl,
            activeWorkspaceId: 'workspace-1',
            userAgentPreferences: { defaultHarness: harness }
          })

          const api = conversationApi()
          const sessions: HarnessSession[] = []

          yield* attach(api, session => Effect.sync(() => sessions.push(session)))

          expect(sessions[0]?.binary).toBe(harness)
          expect(sessions[0]?.args.slice(-2)).toEqual(['--', prompt])
          expect(sessions[0]?.args).not.toContain(bypass)
        })
      )
  )

  it.live('leaves Claude Code the plugins the person installed', () =>
    machine(() =>
      Effect.gen(function* () {
        const sessions: HarnessSession[] = []
        let blocked = true

        yield* attach(conversationApi(), session =>
          Effect.gen(function* () {
            sessions.push(session)
            blocked = yield* exists(`${session.cwd}/claude-plugins`).pipe(
              Effect.provide(BunServicesLayer.layer),
              Effect.orDie
            )
          })
        )

        expect(sessions[0]?.binary).toBe('claude')
        expect(sessions[0]?.env).not.toHaveProperty('CLAUDE_CODE_PLUGIN_CACHE_DIR')
        expect(blocked).toBe(false)
      })
    )
  )

  it.live('falls back to an installed Harness when the preferred one is not installed', () =>
    machine(() =>
      Effect.gen(function* () {
        yield* writeUserConfig({
          apiUrl,
          activeWorkspaceId: 'workspace-1',
          userAgentPreferences: { defaultHarness: 'codex' }
        })

        const api = conversationApi()
        const sessions: HarnessSession[] = []

        yield* attach(api, session => Effect.sync(() => sessions.push(session)))

        expect(sessions[0]?.binary).toBe('claude')
      })
    )
  )

  it.live('launches the Harness without web search when Kitman blocks it for the session', () =>
    machine(() =>
      Effect.gen(function* () {
        const argsOf = (policies: BlockedPolicies) =>
          Effect.gen(function* () {
            const sessions: HarnessSession[] = []

            yield* attach(conversationApi({ policies }), session => Effect.sync(() => sessions.push(session)))

            return sessions[0]?.args
          })

        expect(yield* argsOf({ webSearch: { level: 'workspace' } })).toEqual(
          expect.arrayContaining(['--disallowedTools', 'WebSearch'])
        )
        expect(yield* argsOf({})).not.toContain('--disallowedTools')
      })
    )
  )

  it.live('launches the Harness on its API key alone when Kitman blocks subscription logins for the session', () =>
    machine(root =>
      Effect.gen(function* () {
        const blocked = { policies: { subscriptions: { level: 'workspace' } } } as const
        const sessions: HarnessSession[] = []
        const launch = (session: HarnessSession) => Effect.sync(() => void sessions.push(session))

        const withEnv = (env: Record<string, string>) =>
          attach(conversationApi(blocked), launch).pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromEnvRecord({ HOME: root, XDG_CONFIG_HOME: root, PATH: `${root}/bin`, ...env })
            )
          )

        const withKey = withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test', CLAUDE_CODE_OAUTH_TOKEN: 'subscription' })

        expect(String(yield* Effect.flip(withKey))).toContain('approve it in Claude Code')

        yield* writeText(`${root}/.claude.json`, '{"customApiKeyResponses":{"approved":["sk-ant-test"]}}').pipe(
          Effect.provide(BunServicesLayer.layer)
        )
        yield* withKey

        expect(sessions[0]?.env).toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN', undefined)

        const refused = yield* Effect.flip(withEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'subscription' }))

        expect(String(refused)).toContain('subscriptions')
        expect(sessions).toHaveLength(1)
      })
    )
  )

  it.live('renews the lease while the Harness runs', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = conversationApi()

        yield* attach(api, () => Effect.sleep(1_500))

        expect(api.state.renewed).toBeGreaterThan(0)
      })
    )
  )

  it.live('completes the Step with ended when the Harness exits without submitting', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = conversationApi()

        yield* attach(api, () => Effect.void)

        expect(api.state.settled).toEqual({ ended: true })
        expect(yield* logged).toContain('is Ended')
      })
    )
  )

  it.live('refuses an attach by someone other than the person who started the Run', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = conversationApi({ starter: false })
        let launched = false

        const message = yield* failureMessage(attach(api, () => Effect.sync(() => (launched = true))))

        expect(message).toContain('forbidden')
        expect(launched).toBe(false)
      })
    )
  )

  it.live('opens a fresh session with the same prompt once a killed CLI’s lease expired', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = conversationApi()
        const launched = yield* Deferred.make<void>()
        const prompts: string[] = []

        const first = yield* Effect.forkChild(
          attach(api, session =>
            Effect.gen(function* () {
              prompts.push(session.args.at(-1) ?? '')
              yield* Deferred.succeed(launched, undefined)

              return yield* Effect.never
            })
          )
        )

        yield* Deferred.await(launched)
        yield* Fiber.interrupt(first)
        expect(api.state.settled).toBeUndefined()

        expect(yield* failureMessage(attach(api, () => Effect.void))).toContain('--take-over')

        if (api.state.live !== undefined) api.state.live.expired = true

        yield* attach(api, session =>
          Effect.gen(function* () {
            prompts.push(session.args.at(-1) ?? '')
            expect(session.env.KITMAN_CONVERSE_CREDENTIAL).toBe('kcv1.session-2')
            expect(yield* api.submit(session, { mission: 'again' })).toBe(200)
          })
        )

        expect(prompts).toEqual([prompt, prompt])
        expect(api.state.settled).toEqual({ output: { mission: 'again' } })
      })
    )
  )

  it.live(
    'takes over a live session with --take-over, after which the first session’s late submission is refused',
    () =>
      machine(() =>
        Effect.gen(function* () {
          const api = conversationApi()
          const launched = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          let lateSubmission: number | undefined

          const first = yield* Effect.forkChild(
            attach(api, session =>
              Effect.gen(function* () {
                yield* Deferred.succeed(launched, undefined)
                yield* Deferred.await(release)
                lateSubmission = yield* api.submit(session, {
                  mission: 'late'
                })
              })
            )
          )

          yield* Deferred.await(launched)

          yield* attach(api, session => Effect.asVoid(api.submit(session, { mission: 'taken over' })), '--take-over')

          yield* Deferred.succeed(release, undefined)
          yield* Fiber.join(first)

          expect(lateSubmission).toBe(403)
          expect(api.state.settled).toEqual({
            output: { mission: 'taken over' }
          })
        })
      )
  )

  it.live('ends an unattached converse Step with --end, launching no Harness', () =>
    machine(() =>
      Effect.gen(function* () {
        const api = conversationApi()
        let launched = false

        yield* attach(api, () => Effect.sync(() => (launched = true)), '--end')

        expect(launched).toBe(false)
        expect(api.state.settled).toEqual({ ended: true })
        expect(yield* logged).toContain("Ended Run run-1's talk")
      })
    )
  )
})
