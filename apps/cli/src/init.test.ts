import { describe, expect, it } from '@effect/vitest'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Terminal from 'effect/Terminal'
import { readAuthStore, storeSession, writeAuthStore } from './auth'
import { runEffect } from './commands'
import { Login, ServiceManager, setsStopTimeout, unitInSlice, unitWithStopTimeout } from './init'
import { Git } from './repo-binding-setup'
import {
  chdirScoped,
  cliTest,
  exists,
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
    verifications: Array<JsonObject>(),
    tasks: Array<JsonObject>()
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

    if (route === 'POST /v1/workspaces/ws-1/tasks') {
      const task = { id: 'task-9', key: 'KIT-9', ...body }
      state.tasks.push(task)

      return Response.json(task)
    }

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

const approvedVerification = (name: string, command: string, fields: JsonObject = {}): JsonObject => ({
  id: `verification-${name}`,
  repoBindingId: 'binding-1',
  name,
  command,
  approvedByUserId: 'user-1',
  createdAt: at,
  ...fields
})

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

    return { api, services, kitman, repository }
  })

const env = { KITMAN_RUNNER_NAME: 'laptop', PATH: '/usr/bin' }

const showService =
  'systemctl --user show kitman-runner-runner-1.service --property=ActiveState,NeedDaemonReload,Slice,ControlGroup,FragmentPath,MainPID'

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
          'POST /v1/runners/runner-1/credential'
        ])
        expect(api.state.bindings[0]).toMatchObject({ provider: 'gitlab', owner: 'acme', name: 'platform' })
        expect(api.state.verifications).toEqual([])
        expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-1.service')
        expect(yield* readText(`${root}/.config/systemd/user/kitman-runner-runner-1.service`)).toContain(
          `ExecStart=${root}/.local/bin/kitman runner start --runner runner-1 --api-url ${apiUrl}\n`
        )

        const first = yield* logged

        for (const piece of ['Login', 'Workspace', 'Repository', 'Runner', 'Runner service', 'Harness'])
          expect(first).toContain(`${piece}: set up`)
        expect(first).toContain('Verifications: already set up (typecheck from package.json')

        api.changes.length = 0
        services.calls.length = 0
        yield* kitman(['init'])

        expect(api.changes).toEqual(['POST /v1/runners/runner-1/heartbeat'])
        expect(services.calls).toEqual([showService])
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

  const stopTimeoutLess = [
    {
      unit: 'written before it had a stop timeout',
      upgrade: (unit: string) => unit.replace('TimeoutStopSec=infinity\n', '')
    },
    {
      unit: 'whose stop timeout a Runner added first in its [Service] section',
      upgrade: (unit: string) =>
        unit.replace('TimeoutStopSec=infinity\n', '').replace('[Service]\n', '[Service]\nTimeoutStopSec=infinity\n')
    }
  ]

  for (const { unit, upgrade } of stopTimeoutLess)
    it.live(
      `run again over a running service ${unit}, it gives the unit the one it writes and reloads it without restarting`,
      () =>
        cliTest(
          root =>
            Effect.gen(function* () {
              const { services, kitman } = yield* setup(root)
              const file = `${root}/.config/systemd/user/kitman-runner-runner-1.service`

              yield* kitman(['init'], ['Acme', 'y'])

              const written = yield* readText(file)
              yield* writeText(file, upgrade(written))
              services.calls.length = 0
              yield* kitman(['init'])

              expect(yield* readText(file)).toBe(written)
              expect(services.calls).toEqual([showService, 'systemctl --user daemon-reload'])
            }),
          env
        )
    )

  const ownStopTimeouts = [
    { timeout: 'TimeoutStopSec=2h', at: 'in place of the one Kitman writes' },
    { timeout: 'TimeoutSec=2h', at: 'as TimeoutSec= in place of the one Kitman writes' }
  ]

  for (const { timeout, at } of ownStopTimeouts)
    it.live(`run again over a running service that sets its own stop timeout ${at}, it leaves the unit as it is`, () =>
      cliTest(
        root =>
          Effect.gen(function* () {
            const { services, kitman } = yield* setup(root)
            const file = `${root}/.config/systemd/user/kitman-runner-runner-1.service`

            yield* kitman(['init'], ['Acme', 'y'])

            const own = (yield* readText(file)).replace('TimeoutStopSec=infinity\n', `${timeout}\n`)
            yield* writeText(file, own)
            services.calls.length = 0
            yield* kitman(['init'])

            expect(yield* readText(file)).toBe(own)
            expect(services.calls).toEqual([showService])
          }),
        env
      )
    )

  it.live(
    'run again over a running service whose unit systemd has not reloaded, it reloads it without restarting',
    () =>
      cliTest(
        root =>
          Effect.gen(function* () {
            const { services, kitman } = yield* setup(root)
            const file = `${root}/.config/systemd/user/kitman-runner-runner-1.service`

            yield* kitman(['init'], ['Acme', 'y'])

            const written = yield* readText(file)
            services.shown.set('kitman-runner-runner-1.service', 'NeedDaemonReload=yes\n')
            services.calls.length = 0
            yield* kitman(['init'])

            expect(yield* readText(file)).toBe(written)
            expect(services.calls).toEqual([showService, 'systemctl --user daemon-reload'])
          }),
        env
      )
  )

  it.live(
    'writes a systemd unit that restarts the Runner only after a failure, backing off to five minutes, and never kills it mid-stop',
    () =>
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
            expect(unit).toContain('TimeoutStopSec=infinity\n')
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
            'POST /v1/runners/runner-1/credential'
          ])

          const second = (yield* logged).slice(before)

          expect(second).toContain('Repository: repaired')
          expect(second).toContain('Runner: repaired (laptop, credential restored)')
          expect(second).toContain('Workspace: already set up')
        }),
      env
    )
  )

  it.live("reports the repository's conventional checks, approving none of them", () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman } = yield* setup(root)

          const prompts = yield* kitman(['init'], ['Acme'])

          expect(prompts).not.toContainEqual(expect.stringContaining('Approve'))
          expect(api.state.verifications).toEqual([])
          expect(yield* logged).toContain(
            'Verifications: already set up (typecheck from package.json, lint from package.json, test from package.json)'
          )
        }),
      env
    )
  )

  it.live(
    'writes a kitman.config.ts that kitman validate accepts when only an unconventional test script runs the tests',
    () =>
      cliTest(
        root =>
          Effect.gen(function* () {
            const { api, kitman, repository } = yield* setup(root)
            yield* writeText(
              `${repository}/package.json`,
              encodeJsonStringSync({ scripts: { build: 'tsc', 'test:unit': 'vitest run', 'test:watch': 'vitest' } })
            )

            const prompts = yield* kitman(['init'], ['Acme', 'y'])

            expect(prompts).toContainEqual(expect.stringContaining('Write kitman.config.ts'))
            expect(api.changes.filter(change => change.includes('verifications'))).toEqual([])
            expect(yield* logged).toContain('Verifications: set up (kitman.config.ts with test:unit; commit it)')

            yield* runEffect(['validate', repository]).pipe(
              Effect.provideService(Git, () => Effect.succeed(repository))
            )

            const output = yield* logged

            expect(output).toContain('kitman.config.ts is a valid repository config')
            expect(output).toContain('test:unit  bun run test:unit  from kitman.config.ts')
            expect(output).not.toContain('test:watch  ')
          }),
        env
      )
  )

  it.live('with --yes writes kitman.config.ts without asking, and a second run leaves it as it is', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { kitman, repository } = yield* setup(root)
          yield* writeText(`${repository}/package.json`, encodeJsonStringSync({ scripts: { 'lint:code': 'oxlint' } }))

          expect(yield* kitman(['init', '--yes'])).toEqual([])

          const written = yield* readText(`${repository}/kitman.config.ts`)

          expect(written).toContain("'lint:code': 'bun run lint:code'")

          yield* kitman(['init', '--yes'])

          expect(yield* readText(`${repository}/kitman.config.ts`)).toBe(written)
          expect(yield* logged).toContain('Verifications: already set up (kitman.config.ts)')
        }),
      env
    )
  )

  it.live('carries the checks and commands Kitman approved into the kitman.config.ts it writes', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman, repository } = yield* setup(root)
          yield* writeText(`${repository}/package.json`, encodeJsonStringSync({ scripts: { 'format:check': 'oxfmt' } }))
          api.state.verifications.push(
            approvedVerification('typecheck:all', 'bun run typecheck:all', { workingDirectory: 'apps/web' }),
            approvedVerification('migrate', 'bun run db:migrate', { kind: 'command' }),
            approvedVerification('start', 'bun run dev', { kind: 'command' })
          )

          yield* kitman(['init', '--yes'])

          expect(api.changes.filter(change => change.includes('verifications'))).toEqual([])
          expect(yield* logged).toContain(
            'Verifications: set up (kitman.config.ts with typecheck:all, format:check, migrate, start; commit it)'
          )

          yield* runEffect(['validate', repository]).pipe(Effect.provideService(Git, () => Effect.succeed(repository)))

          const output = yield* logged

          expect(output).toContain('kitman.config.ts is a valid repository config')
          expect(output).toContain('typecheck:all  bun run typecheck:all')
          expect(output).toContain('format:check  bun run format:check')
          expect(output).toContain('start  bun run dev')
          expect(yield* readText(`${repository}/kitman.config.ts`)).toContain("migrate: 'bun run db:migrate'")
        }),
      env
    )
  )

  it.live('reports the checks Kitman approved when the person declines the kitman.config.ts', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman, repository } = yield* setup(root)
          yield* writeText(`${repository}/package.json`, encodeJsonStringSync({ scripts: { 'format:check': 'oxfmt' } }))
          api.state.verifications.push(approvedVerification('typecheck:all', 'bun run typecheck:all'))

          yield* kitman(['init'], ['Acme', 'n'])

          expect(yield* exists(`${repository}/kitman.config.ts`)).toBe(false)
          expect(yield* logged).toContain(
            'Verifications: already set up (kitman.config.ts not written; approved in Kitman: typecheck:all)'
          )
        }),
      env
    )
  )

  it.live('reports a kitman.config.ts that does not evaluate, rather than calling it set up', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { kitman, repository } = yield* setup(root)
          yield* writeText(`${repository}/kitman.config.ts`, 'export default { checks: { test: 42 } }\n')

          yield* kitman(['init', '--yes'])

          const output = yield* logged

          expect(output).not.toContain('Verifications: already set up')
          expect(output).toMatch(/Verifications: skipped \(.*kitman\.config\.ts.*fix it, then run kitman validate\)/u)
        }),
      env
    )
  )

  it.live('writes no kitman.config.ts in a repository its conventional tasks cover', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { kitman, repository } = yield* setup(root)
          yield* writeText(
            `${repository}/package.json`,
            encodeJsonStringSync({ scripts: { test: 'vitest run', 'lint:code': 'oxlint' } })
          )

          yield* kitman(['init', '--yes'])

          expect(yield* exists(`${repository}/kitman.config.ts`)).toBe(false)
        }),
      env
    )
  )

  it.live('offers a Task that makes a repository with no checks ready for agents, and files it once accepted', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman, repository } = yield* setup(root)
          yield* writeText(`${repository}/package.json`, encodeJsonStringSync({ scripts: { build: 'go build' } }))
          api.state.teams.push({ id: 'team-1', key: 'KIT', name: 'Kitman' })

          const prompts = yield* kitman(['init'], ['Acme', 'y'])

          expect(prompts).toContainEqual(expect.stringContaining('File a Task to make acme/platform ready for agents'))
          expect(api.state.tasks).toEqual([
            expect.objectContaining({
              teamId: 'team-1',
              repoBindingId: 'binding-1',
              title: 'Make acme/platform ready for agents',
              description: expect.stringContaining('onboard-repository')
            })
          ])
          expect(yield* logged).toContain('Onboarding: set up (KIT-9 filed; a Build of it makes acme/platform ready)')
        }),
      env
    )
  )

  it.live('files no onboarding Task in a Team the answer does not name', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman, repository } = yield* setup(root)
          yield* writeText(`${repository}/package.json`, encodeJsonStringSync({ scripts: { build: 'go build' } }))
          api.state.teams.push({ id: 'team-1', key: 'KIT', name: 'Kitman' }, { id: 'team-2', key: 'OPS', name: 'Ops' })

          yield* kitman(['init'], ['Acme', 'y', 'KTI'])

          expect(api.state.tasks).toEqual([])
          expect(yield* logged).toContain('Onboarding: skipped (no Team KTI; not filed)')
        }),
      env
    )
  )

  it.live('files no onboarding Task when the person declines it, or with --yes', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { api, kitman, repository } = yield* setup(root)
          yield* writeText(`${repository}/package.json`, encodeJsonStringSync({ scripts: { build: 'go build' } }))
          api.state.teams.push({ id: 'team-1', key: 'KIT', name: 'Kitman' })

          yield* kitman(['init'], ['Acme', 'n'])
          yield* kitman(['init', '--yes'])

          expect(api.state.tasks).toEqual([])
          expect(api.changes).not.toContain('POST /v1/workspaces/ws-1/tasks')
          expect(yield* logged).toContain('Onboarding: skipped (not filed; kitman init offers it again)')
        }),
      env
    )
  )

  it.live('offers no onboarding Task when the repository resolves checks', () =>
    cliTest(
      root =>
        Effect.gen(function* () {
          const { kitman } = yield* setup(root)

          const prompts = yield* kitman(['init'], ['Acme', 'y'])

          expect(prompts).not.toContainEqual(expect.stringContaining('ready for agents'))
          expect(yield* logged).not.toContain('Onboarding:')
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

describe("a unit's stop timeout", () => {
  it('counts TimeoutStopSec= and TimeoutSec= in [Service], but not a line that continues another directive', () => {
    expect(setsStopTimeout('[Service]\nTimeoutStopSec = 30\n')).toBe(true)
    expect(setsStopTimeout('[Service]\nTimeoutSec=2h\n')).toBe(true)
    expect(setsStopTimeout('[Service]\nEnvironment=A=1 \\\nTimeoutStopSec=30\n')).toBe(false)
    expect(setsStopTimeout('[Unit]\nTimeoutSec=2h\n[Service]\nExecStart=/bin/kitman\n')).toBe(false)
  })

  it('goes after the last directive of [Service]', () => {
    expect(unitWithStopTimeout('[Service]\nExecStart=/bin/kitman\n\n[Install]\nWantedBy=default.target\n')).toBe(
      '[Service]\nExecStart=/bin/kitman\nTimeoutStopSec=infinity\n\n[Install]\nWantedBy=default.target\n'
    )
  })

  it('goes after the blank line that ends a continued last directive, not inside it', () => {
    const definition = '[Service]\nEnvironment=A=1 \\\n\n[Install]\nWantedBy=default.target\n'
    const written = unitWithStopTimeout(definition)

    expect(written).toBe(
      '[Service]\nEnvironment=A=1 \\\n\nTimeoutStopSec=infinity\n[Install]\nWantedBy=default.target\n'
    )
    expect(setsStopTimeout(written)).toBe(true)
  })

  it('ends a continued last directive at the end of the unit before it', () => {
    const written = unitWithStopTimeout('[Service]\nEnvironment=A=1 \\')

    expect(written).toBe('[Service]\nEnvironment=A=1 \\\n\nTimeoutStopSec=infinity')
    expect(setsStopTimeout(written)).toBe(true)
  })
})
