import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Terminal from 'effect/Terminal'
import { readAuthStore, storeSession, writeAuthStore } from './auth'
import { runEffect } from './commands'
import { Login, ServiceManager, unitInSlice } from './init'
import { Git } from './repo-binding-setup'
import {
  chdirScoped,
  cliTest,
  fakeFetch,
  fakeServiceManager,
  jsonBody,
  logged,
  makeDir,
  readText,
  runnerRelease,
  withFetch,
  writeText
} from './test-support'

const apiUrl = 'https://api.kitman.test'

const remote = 'git@gitlab.com:acme/platform.git'

const at = '2026-10-09T00:00:00.000Z'

/** A Kitman API that keeps what init creates, so a second run sees it; it records every change. */
const fakeKitman = () => {
  const state = {
    workspaces: Array<JsonObject>(),
    teams: Array<JsonObject>(),
    bindings: Array<JsonObject>(),
    runners: Array<JsonObject>(),
    verifications: Array<JsonObject>()
  }

  const changes: string[] = []
  const started = Array<JsonObject>()
  const release = runnerRelease(apiUrl)

  const fetch = fakeFetch((url, init) => {
    const method = init?.method ?? 'GET'
    const { pathname: path } = new URL(url)
    const body = jsonBody(init) ?? {}
    const route = `${method} ${path}`

    if (method !== 'GET') changes.push(route)

    if (route === 'POST /v1/runs/start') started.push(body)

    const released = release.answer(path)

    if (released !== undefined) return released

    if (route === 'GET /v1/me')
      return Response.json({ actorType: 'human', actorId: 'user-1', userId: 'user-1', credentialType: 'session' })

    if (route === 'GET /v1/workspaces') return Response.json({ items: state.workspaces })

    if (route === 'POST /v1/workspaces') {
      const workspace = { id: 'ws-1', name: body.name ?? null, slug: 'acme', plan: 'free' }
      state.workspaces.push(workspace)

      return Response.json(workspace)
    }

    if (route === 'GET /v1/workspaces/ws-1/teams') return Response.json({ items: state.teams })

    if (route === 'GET /v1/workspaces/ws-1/repo-bindings') return Response.json({ items: state.bindings })

    if (route === 'POST /v1/workspaces/ws-1/repo-bindings') {
      const binding = { id: 'binding-1', status: 'active', ...body }
      state.bindings.push(binding)

      return Response.json(binding)
    }

    if (route === 'GET /v1/workspaces/ws-1/runners') return Response.json({ items: state.runners })

    if (route === 'POST /v1/workspaces/ws-1/runners') {
      const runner = {
        id: 'runner-1',
        workspaceId: 'ws-1',
        agentIdentityId: 'agent-1',
        credentialHostId: 'host-1',
        ownership: { kind: 'personal', ownerUserId: 'user-1' },
        teamGrantIds: [],
        name: body.name ?? null,
        status: 'active',
        state: { kind: 'offline' },
        credentialStatus: 'never_provisioned',
        capabilities: body.capabilities ?? null,
        labels: body.labels ?? null,
        createdAt: at,
        updatedAt: at
      }

      state.runners.push(runner)

      return Response.json({ runner, agentCredential: { agentIdentityId: 'agent-1', hostId: 'host-1' } })
    }

    if (route === 'POST /v1/runners/runner-1/credential') return Response.json(state.runners[0])

    if (route === 'POST /v1/runners/runner-1/heartbeat') return Response.json(state.runners[0])

    if (route === 'GET /v1/workspaces/ws-1/kit-chain') return Response.json({ kits: [], skipped: [] })

    if (route === 'GET /v1/workspaces/ws-1/repo-bindings/binding-1/verifications')
      return Response.json({ items: state.verifications })

    if (method === 'PUT' && path.startsWith('/v1/workspaces/ws-1/repo-bindings/binding-1/verifications/')) {
      const check = { name: path.split('/').at(-1) ?? '', ...body }
      state.verifications.push(check)

      return Response.json(check)
    }

    if (route === 'POST /v1/runs/start')
      return Response.json({
        run: { id: 'run-1', teamId: 'team-1', status: 'running', state: { stepStates: [] } },
        task: { id: 'task-1', taskKey: 'KIT-1' },
        inferred: {}
      })

    return new Response(`no route for ${route}`, { status: 404 })
  })

  return { state, changes, started, fetch }
}

/** A terminal answering prompts in order; it records each prompt. */
const scriptedTerminal = (answers: readonly string[]) => {
  const remaining = [...answers]
  const prompts: string[] = []

  const terminal = Terminal.make({
    columns: Effect.succeed(80),
    rows: Effect.succeed(24),
    size: Effect.die('not interactive'),
    readInput: Effect.die('not interactive'),
    readLine: Effect.sync(() => remaining.shift() ?? ''),
    display: text => Effect.sync(() => void prompts.push(text))
  })

  return { terminal, prompts }
}

/** A fresh clone of acme/platform with check scripts and a bun lockfile, as the working directory. */
const freshClone = (root: string) =>
  Effect.gen(function* () {
    const repository = `${root}/platform`
    yield* makeDir(repository)
    yield* writeText(
      `${repository}/package.json`,
      encodeJsonStringSync({ scripts: { build: 'tsc', typecheck: 'tsc --noEmit', lint: 'oxlint', test: 'vitest run' } })
    )
    yield* writeText(`${repository}/bun.lock`, '')
    yield* chdirScoped(repository)

    return repository
  })

const setup = (root: string, platform: 'linux' | 'darwin' = 'linux') =>
  Effect.gen(function* () {
    const repository = yield* freshClone(root)
    const api = fakeKitman()
    const services = fakeServiceManager(platform)

    const git = (args: readonly string[]) => {
      const output = new Map([
        ['remote get-url origin', remote],
        ['branch --show-current', 'main'],
        ['rev-parse HEAD', 'abc123'],
        ['rev-parse --show-toplevel', repository],
        ['symbolic-ref --quiet --short refs/remotes/origin/HEAD', 'origin/main']
      ])

      return Effect.succeed(output.get(args.join(' ')) ?? '')
    }

    const kitman = (args: readonly string[], answers: readonly string[] = []) => {
      const { terminal, prompts } = scriptedTerminal(answers)

      return runEffect([...args, '--api-url', apiUrl]).pipe(
        withFetch(api.fetch),
        Effect.provideService(Git, git),
        Effect.provideService(ServiceManager, services.manager),
        Effect.provideService(Login, url =>
          Effect.as(storeSession(url, { accessToken: 'token' }), { accessToken: 'token' })
        ),
        Effect.provideService(Terminal.Terminal, terminal),
        Effect.as(prompts)
      )
    }

    return { api, services, kitman }
  })

const env = { KITMAN_RUNNER_NAME: 'laptop', PATH: '/usr/bin' }

describe('kitman init', () => {
  it.live('sets up each piece once in a fresh clone, and a second run changes nothing', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* makeDir(`${root}/bin`)
        yield* writeText(`${root}/bin/claude`, '')

        const { api, services, kitman } = yield* setup(root)

        yield* kitman(['init'], ['Acme', 'y'])

        expect(api.changes).toEqual([
          'POST /v1/workspaces',
          'POST /v1/workspaces/ws-1/repo-bindings',
          'POST /v1/workspaces/ws-1/runners',
          'POST /v1/runners/runner-1/credential',
          'PUT /v1/workspaces/ws-1/repo-bindings/binding-1/verifications/typecheck',
          'PUT /v1/workspaces/ws-1/repo-bindings/binding-1/verifications/lint',
          'PUT /v1/workspaces/ws-1/repo-bindings/binding-1/verifications/test'
        ])
        expect(api.state.bindings[0]).toMatchObject({ provider: 'gitlab', owner: 'acme', name: 'platform' })
        expect(api.state.verifications).toEqual([
          { name: 'typecheck', command: 'bun run typecheck' },
          { name: 'lint', command: 'bun run lint' },
          { name: 'test', command: 'bun run test' }
        ])
        expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-1.service')
        expect(yield* readText(`${root}/.config/systemd/user/kitman-runner-runner-1.service`)).toContain(
          `ExecStart=${root}/.local/bin/kitman runner start --runner runner-1 --api-url ${apiUrl}\n`
        )

        const first = yield* logged

        for (const piece of ['Login', 'Workspace', 'Repository', 'Runner', 'Runner service', 'Harness'])
          expect(first).toContain(`${piece}: set up`)
        expect(first).toContain('Verifications: set up (typecheck, lint, test)')

        api.changes.length = 0
        services.calls.length = 0
        yield* kitman(['init'])

        expect(api.changes).toEqual(['POST /v1/runners/runner-1/heartbeat'])
        expect(services.calls).toEqual(['systemctl --user is-active kitman-runner-runner-1.service'])
        expect((yield* logged).slice(first.length)).toContain('Nothing to change: Kitman is already set up here.')
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord({
            ...env,
            HOME: root,
            XDG_CONFIG_HOME: root,
            PATH: `${root}/bin`,
            ANTHROPIC_API_KEY: 'sk-ant-test'
          })
        )
      )
    )
  )

  it.live('writes a systemd unit that restarts the Runner only after a failure, backing off to five minutes', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { kitman } = yield* setup(root)

          yield* kitman(['init'], ['Acme', 'y'])

          const unit = yield* readText(`${root}/.config/systemd/user/kitman-runner-runner-1.service`)

          expect(unit).toContain('Restart=on-failure\n')
          expect(unit).toMatch(/^RestartSteps=\d+$/mu)
          expect(unit).toContain('RestartMaxDelaySec=300\n')
          expect(unit).toContain('SuccessExitStatus=130\n')
          // systemd-escape's name, so the slice sits beside app.slice rather than in kitman.slice.
          expect(unit).toContain('Slice=kitman\\x2drunner\\x2drunner\\x2d1.slice\n')
        }),
      env
    )
  )

  it.live('writes a launchd plist that keeps the Runner alive only when it did not exit successfully', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { kitman } = yield* setup(root, 'darwin')

          yield* kitman(['init'], ['Acme', 'y'])

          const plist = yield* readText(`${root}/Library/LaunchAgents/dev.kitman.kitman-runner-runner-1.plist`)

          expect(plist).toContain('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>')
          expect(plist).toContain(
            `<key>ProgramArguments</key><array><string>${root}/.local/bin/kitman</string><string>runner</string><string>start</string><string>--runner</string><string>runner-1</string>`
          )
          expect(yield* readText(`${root}/Library/Application Support/kitman/versions/v1.2.3/kitman`)).toContain(
            'darwin/'
          )
        }),
      env
    )
  )

  it.live('repairs a missing Runner credential and an unbound repository, and nothing else', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman } = yield* setup(root)

          yield* kitman(['init', '--yes'])

          const auth = yield* readAuthStore()
          yield* writeAuthStore({ sessions: auth.sessions ?? {} })
          api.state.bindings.length = 0
          api.state.verifications.length = 0
          api.changes.length = 0

          const before = (yield* logged).length
          yield* kitman(['init', '--yes'])

          expect(api.changes).toEqual([
            'POST /v1/workspaces/ws-1/repo-bindings',
            'POST /v1/runners/runner-1/credential',
            'PUT /v1/workspaces/ws-1/repo-bindings/binding-1/verifications/typecheck',
            'PUT /v1/workspaces/ws-1/repo-bindings/binding-1/verifications/lint',
            'PUT /v1/workspaces/ws-1/repo-bindings/binding-1/verifications/test'
          ])

          const second = (yield* logged).slice(before)

          expect(second).toContain('Repository: repaired')
          expect(second).toContain('Runner: repaired (laptop, credential restored)')
          expect(second).toContain('Workspace: already set up')
        }),
      env
    )
  )

  it.live('approves suggested verifications only when the user confirms them', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman } = yield* setup(root)

          const prompts = yield* kitman(['init'], ['Acme', 'n'])

          expect(prompts).toContainEqual(expect.stringContaining('Approve these verifications'))
          expect(api.state.verifications).toEqual([])
          expect(yield* logged).toContain('Verifications: skipped')

          yield* kitman(['init', '--yes'])

          expect(api.state.verifications.map(check => check.name)).toEqual(['typecheck', 'lint', 'test'])
        }),
      env
    )
  )

  it.live('with --yes asks nothing and leaves a setup that starts a Build from words', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman } = yield* setup(root)

          const prompts = yield* kitman(['init', '--yes'])

          expect(prompts).toEqual([])

          yield* kitman(['run', 'start', 'build', 'Cache sessions per locale'])

          expect(api.started).toEqual([
            expect.objectContaining({
              workspaceId: 'ws-1',
              loop: 'build',
              words: 'Cache sessions per locale',
              context: expect.objectContaining({ remoteUrl: remote })
            })
          ])
          expect(yield* logged).toContain('Started Run run-1 of build')
        }),
      env
    )
  )
})

describe("a unit's Slice=", () => {
  const slice = 'kitman\\x2drunner\\x2drunner\\x2d1.slice'

  it('replaces a Slice= written with spaces around its =', () => {
    expect(unitInSlice('[Service]\nExecStart=/bin/kitman\nSlice = app.slice\n', slice)).toBe(
      `[Service]\nSlice=${slice}\nExecStart=/bin/kitman\n`
    )
  })

  it('keeps a line that continues another directive, even one that reads as Slice=', () => {
    const definition = '[Service]\nEnvironment=A=1 \\\nSlice=debug\nRestart=always\n'

    expect(unitInSlice(definition, slice)).toBe(
      `[Service]\nSlice=${slice}\nEnvironment=A=1 \\\nSlice=debug\nRestart=always\n`
    )
  })

  it('removes every line of a continued Slice=, and keeps comments inside it', () => {
    expect(unitInSlice('[Service]\nSlice=app\\\n# note\n.slice\nRestart=always\n', slice)).toBe(
      `[Service]\nSlice=${slice}\n# note\nRestart=always\n`
    )
  })

  it('leaves a Slice= outside [Service] as it is', () => {
    expect(unitInSlice('[Unit]\nSlice=x.slice\n[Service]\nExecStart=/bin/kitman\n', slice)).toBe(
      `[Unit]\nSlice=x.slice\n[Service]\nSlice=${slice}\nExecStart=/bin/kitman\n`
    )
  })
})
