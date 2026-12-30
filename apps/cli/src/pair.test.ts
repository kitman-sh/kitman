import { describe, expect, it } from '@effect/vitest'
import { CommandFailed } from '@kitman/agent-runtime/command'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { EngineRelease, pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { makeInMemoryEngine } from '@kitman/agent-runtime/environment/in-memory-engine.test-support'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { processIdentity } from '@kitman/agent-runtime/process-identity'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Schedule from 'effect/Schedule'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { agentCredentialForApi, readAuthStore, sessionForApi } from './auth'
import { runEffect, RunnerKvmDevice } from './commands'
import { acceptedDeploys, isKeptToDeploys, RootDockerSocket } from './accepted-deploys'
import { readUserConfig } from './config'
import { archiveOf, archiveServer, engineProgram, sha256 } from './fake-engine-release.test-support'
import { ServiceManager } from './init'
import { makeProcessServiceManager } from './process-service-manager.test-support'
import {
  apiUrl,
  checkPrefix,
  checksLeft,
  fakeKitman,
  nothingLeft,
  refusedKvm,
  servicesOf,
  steps
} from './pairing.test-support'
import { OpenRunnerEngine } from './runner-engine'
import {
  cliTest,
  exists,
  failureMessage,
  fakeFetch,
  fakeServiceManager,
  hostArchitecture,
  logged,
  loggedErrors,
  makeDir,
  readJsonFile,
  readText,
  runnerRelease,
  withFetch,
  withUnreadable,
  writeText
} from './test-support'

const setup = (
  codes: readonly string[],
  platform: 'linux' | 'darwin' = 'linux',
  release?: ReturnType<typeof runnerRelease>
) => {
  const api = fakeKitman(codes, release)
  const services = fakeServiceManager(platform)

  const kitman = (args: readonly string[]) =>
    runEffect(args).pipe(withFetch(api.fetch), Effect.provideService(ServiceManager, services.manager))

  return { api, services, kitman }
}

/** The `calls` that may change something. */
const changes = (calls: readonly string[]) => calls.filter(call => !/^id | (show|print) /u.test(call))

const env = { KITMAN_RUNNER_NAME: 'laptop', PATH: '/usr/bin' }

/** Claude Code and Codex installed on `home/bin`, which leads `PATH` for `effect`, and logged in. */
const withHarnesses = <A, E, R>(home: string, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* makeDir(`${home}/bin`)
    yield* writeText(`${home}/bin/claude`, '')
    yield* writeText(`${home}/bin/codex`, '')
    yield* makeDir(`${home}/.claude`, { recursive: true })
    yield* writeText(`${home}/.claude/.credentials.json`, '{}')
    yield* makeDir(`${home}/.codex`, { recursive: true })
    yield* writeText(`${home}/.codex/auth.json`, '{}')

    return yield* effect.pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord({ HOME: home, XDG_CONFIG_HOME: home, ...env, PATH: `${home}/bin` })
      )
    )
  })

describe('kitman pair', () => {
  it.live('signs this machine in, keeps its Runner running and syncs each Harness it has, asking nothing', () =>
    cliTest(
      home =>
        withHarnesses(
          home,
          Effect.gen(function* () {
            const { api, services, kitman } = setup(['kp_one'])

            yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])

            expect(sessionForApi(yield* readAuthStore(), apiUrl)).toMatchObject({
              accessToken: 'access-kp_one',
              refreshToken: 'refresh-kp_one'
            })
            expect(yield* readUserConfig()).toMatchObject({ apiUrl, activeWorkspaceId: 'ws-1' })
            expect(api.changes).toEqual([
              'POST /v1/pairing-codes/redeem',
              'POST /v1/workspaces/ws-1/runners',
              'POST /v1/runners/runner-1/credential'
            ])
            expect(api.runners[0]?.capabilities).toMatchObject({ harnesses: ['claude', 'codex'] })
            expect(agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-1')).toBeDefined()
            expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-1.service')
            expect(yield* readText(`${home}/.config/systemd/user/kitman-runner-runner-1.service`)).toContain(
              `runner start --runner runner-1 --api-url ${apiUrl}`
            )

            const output = yield* logged

            expect(output).toContain('Login: set up')
            expect(output).toContain('Runner: set up (laptop)')
            expect(output).toContain('Runner service: set up (started)')
            expect(output).toContain('Harness: set up (claude, codex synced)')
          })
        ),
      env
    )
  )

  it.live(
    'provisions a new Runner credential before it writes and starts the service, when the server refuses the old one',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { api, services, kitman } = setup(['kp_one', 'kp_two'])
            const unit = `${home}/.config/systemd/user/kitman-runner-runner-1.service`
            const timeline: string[] = []
            const fs = yield* FileSystem.FileSystem
            const exists = Effect.runPromiseWith(yield* Effect.context<never>())

            yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])
            yield* fs.remove(unit)
            api.revoked.add('agent-1')

            const fetch = fakeFetch((url, init) =>
              `${init?.method} ${new URL(url).pathname}` === 'POST /v1/runners/runner-1/credential'
                ? exists(fs.exists(unit)).then(written => {
                    timeline.push(written ? 'provision, with the service written' : 'provision')

                    return api.fetch(url, init)
                  })
                : api.fetch(url, init)
            )

            const run = (command: string, args: readonly string[]) =>
              Effect.andThen(
                Effect.sync(() => timeline.push([command, ...args].join(' '))),
                services.manager.run(command, args)
              )

            yield* runEffect(['pair', 'kp_two', '--api-url', apiUrl]).pipe(
              withFetch(fetch),
              Effect.provideService(ServiceManager, { ...services.manager, run })
            )

            expect(changes(timeline)).toEqual([
              'provision',
              'systemctl --user daemon-reload',
              'systemctl --user enable kitman-runner-runner-1.service',
              'systemctl --user restart kitman-runner-runner-1.service'
            ])
          }),
        env
      )
  )

  it.live('run from a source checkout, installs kitman from the control plane and the service runs that install', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const release = runnerRelease(apiUrl, 'v9.8.7')
          const { kitman } = setup(['kp_one'], 'linux', release)
          const fs = yield* FileSystem.FileSystem
          const installed = `${home}/.local/share/kitman/versions/v9.8.7/kitman`

          yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])

          expect(yield* readText(installed)).toBe(release.binary(`linux/${hostArchitecture}`))
          expect((yield* fs.stat(installed)).mode & 0o111).not.toBe(0)
          expect(yield* fs.readLink(`${home}/.local/bin/kitman`)).toBe(installed)

          const unit = yield* readText(`${home}/.config/systemd/user/kitman-runner-runner-1.service`)

          expect(unit).toContain(
            `ExecStart=${home}/.local/bin/kitman runner start --runner runner-1 --api-url ${apiUrl}\n`
          )
          expect(unit).not.toContain(process.argv[1] ?? 'no script')
        }),
      env
    )
  )

  it.live('installs nothing and writes no service when the downloaded kitman does not match its sha256', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { services, kitman } = setup(['kp_one'], 'linux', runnerRelease(apiUrl, 'v9.8.7', '0'.repeat(64)))

          const fs = yield* FileSystem.FileSystem

          const message = yield* failureMessage(kitman(['pair', 'kp_one', '--api-url', apiUrl]))

          expect(message).toContain('does not match its sha256')
          expect(yield* fs.exists(`${home}/.local/share/kitman/versions/v9.8.7`)).toBe(false)
          expect(yield* fs.exists(`${home}/.local/bin/kitman`)).toBe(false)
          expect(services.calls).toEqual([])
        }),
      env
    )
  )

  it.live('paired again with a new code, replaces the session and reuses its Runner, provisioning nothing', () =>
    cliTest(
      home =>
        withHarnesses(
          home,
          Effect.gen(function* () {
            const { api, kitman } = setup(['kp_one', 'kp_two'])

            yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])
            const credential = agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-1')
            api.changes.length = 0

            yield* kitman(['pair', 'kp_two', '--api-url', apiUrl])

            expect(api.changes).toEqual(['POST /v1/pairing-codes/redeem', 'POST /v1/runners/runner-1/heartbeat'])
            expect(api.runners).toHaveLength(1)
            expect(sessionForApi(yield* readAuthStore(), apiUrl)?.accessToken).toBe('access-kp_two')
            expect(agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-1')).toEqual(credential)
            expect(yield* logged).toContain('Runner: already set up (laptop)')
          })
        ),
      env
    )
  )

  it.live('re-keys a Runner whose stored credential the server refuses, stores the new one and restarts it', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { api, services, kitman } = setup(['kp_one', 'kp_two'])

          yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])
          const refused = agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-1')
          api.revoked.add('agent-1')
          api.changes.length = 0
          services.calls.length = 0
          const before = (yield* logged).length

          yield* kitman(['pair', 'kp_two', '--api-url', apiUrl])

          const credential = agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-1')

          expect(api.changes).toEqual([
            'POST /v1/pairing-codes/redeem',
            'POST /v1/runners/runner-1/heartbeat',
            'POST /v1/runners/runner-1/credential'
          ])
          expect(credential).toMatchObject({ agentId: 'agent-2', hostId: 'host-2' })
          expect(credential?.publicKeyJwk).not.toEqual(refused?.publicKeyJwk)
          expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-1.service')

          const output = (yield* logged).slice(before)

          expect(output).not.toContain('Runner: already set up')
          expect(output).not.toContain('Runner service: already set up')
          expect(output).toContain('Runner: repaired (laptop, credential re-keyed)')
        }),
      env
    )
  )

  it.live('registers a new Runner when the hostname’s Runner is gone, and removes the old one’s service', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, kitman } = setup(['kp_one', 'kp_two'])

          yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])
          api.runners.length = 0
          api.changes.length = 0

          yield* kitman(['pair', 'kp_two', '--api-url', apiUrl])

          expect(api.changes).toEqual([
            'POST /v1/pairing-codes/redeem',
            'POST /v1/workspaces/ws-1/runners',
            'POST /v1/runners/runner-2/credential'
          ])
          expect(agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-2')).toBeDefined()
          expect(agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-1')).toBeUndefined()
          expect(yield* exists(`${home}/.config/systemd/user/kitman-runner-runner-2.service`)).toBe(true)
          expect(yield* exists(`${home}/.config/systemd/user/kitman-runner-runner-1.service`)).toBe(false)
        }),
      env
    )
  )

  it.live('after a pairing that failed past redeeming its code, finishes with kitman pair and no code', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, kitman } = setup(['kp_one'])
          api.failing.registrations = 1

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--api-url', apiUrl]))).toBeDefined()
          api.changes.length = 0

          yield* kitman(['pair', '--api-url', apiUrl])

          expect(api.changes).toEqual(['POST /v1/workspaces/ws-1/runners', 'POST /v1/runners/runner-1/credential'])
          expect(agentCredentialForApi(yield* readAuthStore(), apiUrl, 'herdr-runner:runner-1')).toBeDefined()
          expect(yield* exists(`${home}/.config/systemd/user/kitman-runner-runner-1.service`)).toBe(true)
        }),
      env
    )
  )

  it.live('with no code and no session, says a Pairing Code is needed and where to get one, changing nothing', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman } = setup([])

          const message = yield* failureMessage(kitman(['pair', '--api-url', apiUrl]))

          expect(message).toContain('needs a Pairing Code')
          expect(message).toContain('Runners page')
          expect(api.changes).toEqual([])
          expect(services.calls).toEqual([])
          expect(yield* exists(`${home}/.config/kitman`)).toBe(false)
        }),
      env
    )
  )

  const userServices = [
    {
      platform: 'linux',
      definition: '.config/systemd/user/kitman-runner-runner-1.service',
      start: () => [
        'systemctl --user daemon-reload',
        'systemctl --user enable kitman-runner-runner-1.service',
        'systemctl --user restart kitman-runner-runner-1.service'
      ]
    },
    {
      platform: 'darwin',
      definition: 'Library/LaunchAgents/dev.kitman.kitman-runner-runner-1.plist',
      start: (home: string) => [
        'launchctl bootout gui/501/dev.kitman.kitman-runner-runner-1',
        `launchctl bootstrap gui/501 ${home}/Library/LaunchAgents/dev.kitman.kitman-runner-runner-1.plist`
      ]
    }
  ] as const

  it.live.each(userServices)(
    'on $platform, installs and starts the Runner’s user service, leaves it running, and replaces it once it changes',
    ({ platform, definition, start }) =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { services, kitman } = setup(['kp_one', 'kp_two', 'kp_three'], platform)
            const pair = (code: string) => kitman(['pair', code, '--api-url', apiUrl])

            yield* pair('kp_one')

            expect(changes(services.calls)).toEqual(start(home))
            expect(yield* readText(`${home}/${definition}`)).toContain('/usr/bin')
            expect(yield* logged).toContain('Runner service: set up (started)')

            services.calls.length = 0
            yield* pair('kp_two')

            expect(changes(services.calls)).toEqual([])
            expect(yield* logged).toContain('Runner service: already set up (running)')

            services.calls.length = 0
            yield* pair('kp_three').pipe(
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromEnvRecord({ HOME: home, XDG_CONFIG_HOME: home, ...env, PATH: '/opt/bin' })
              )
            )

            expect(changes(services.calls)).toEqual(start(home))
            expect(yield* readText(`${home}/${definition}`)).toContain('/opt/bin')
            expect(yield* logged).toContain('Runner service: repaired (started)')
          }),
        env
      )
  )

  it.live.each(userServices)(
    'on $platform, leaves a service of the Runner’s name that runs another program, and says so',
    ({ platform, definition }) =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { services, kitman } = setup(['kp_one'], platform)
            const file = `${home}/${definition}`

            const other =
              platform === 'darwin'
                ? '<key>ProgramArguments</key><array><string>/usr/bin/ssh-agent</string></array>'
                : '[Service]\nExecStart=/usr/bin/ssh-agent -D\n'

            yield* makeDir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
            yield* writeText(file, other)

            yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])

            expect(yield* readText(file)).toBe(other)
            expect(services.calls).toEqual([])
            expect(yield* logged).toContain(
              `Runner service: skipped (${file} is not a service Kitman recognises as starting Runner runner-1`
            )
          }),
        env
      )
  )

  const loadedElsewhere = [
    {
      platform: 'linux',
      service: 'a unit in another directory that runs another program',
      name: 'kitman-runner-runner-1.service',
      definition: '[Service]\nExecStart=/usr/bin/ssh-agent -D\n'
    },
    {
      platform: 'linux',
      service: 'a unit in another directory whose drop-in runs another program',
      name: 'kitman-runner-runner-1.service',
      definition: '[Service]\nExecStart=/usr/bin/kitman runner start runner-1\n',
      dropIn: '[Service]\nExecStart=\nExecStart=/usr/bin/ssh-agent -D\n'
    },
    {
      platform: 'darwin',
      service: 'an agent in another directory that runs another program',
      name: 'dev.kitman.kitman-runner-runner-1.plist',
      definition: '<key>ProgramArguments</key><array><string>/usr/bin/ssh-agent</string></array>'
    }
  ] as const

  for (const { platform, service, name, definition, ...rest } of loadedElsewhere)
    it.live(`on ${platform}, leaves ${service}, neither shadowing nor stopping it, and says so`, () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { services, kitman } = setup(['kp_one'], platform)
            const file = `${home}/system/${name}`
            const dropIn = `${home}/other/override.conf`

            yield* makeDir(`${home}/system`)
            yield* makeDir(`${home}/other`)
            yield* writeText(file, definition)

            if ('dropIn' in rest) yield* writeText(dropIn, rest.dropIn)

            if (platform === 'linux') {
              yield* services.manager.run('systemctl', ['--user', 'restart', name])
              services.shown.set(name, `FragmentPath=${file}\nDropInPaths=${'dropIn' in rest ? dropIn : ''}\n`)
            } else {
              yield* services.manager.run('launchctl', ['bootstrap', 'gui/501', file])
              services.shown.set('dev.kitman.kitman-runner-runner-1', `\tpath = ${file}\n`)
            }

            services.calls.length = 0

            yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])

            expect(changes(services.calls)).toEqual([])
            expect(yield* exists(`${home}/${userServices[platform === 'linux' ? 0 : 1].definition}`)).toBe(false)
            expect(yield* logged).toContain(
              `Runner service: skipped (${file} is not a service Kitman recognises as starting Runner runner-1`
            )
          }),
        env
      )
    )

  it.live.each([
    { platform: 'linux', unreadable: 'its file', suffix: '' },
    { platform: 'linux', unreadable: 'a drop-in of it', suffix: '.d/override.conf' },
    { platform: 'darwin', unreadable: 'its file', suffix: '' }
  ] as const)(
    'on $platform, leaves a service of the Runner’s name when it cannot read $unreadable',
    ({ platform, suffix }) =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { services, kitman } = setup(['kp_one'], platform)
            const file = `${home}/${userServices[platform === 'linux' ? 0 : 1].definition}`
            const definition = '[Service]\nExecStart=/usr/bin/kitman runner start runner-1\n'

            yield* makeDir(platform === 'linux' ? `${file}.d` : file.slice(0, file.lastIndexOf('/')), {
              recursive: true
            })
            yield* writeText(file, definition)

            if (suffix !== '') yield* writeText(`${file}${suffix}`, '')

            yield* kitman(['pair', 'kp_one', '--api-url', apiUrl]).pipe(withUnreadable(`${file}${suffix}`))

            expect(yield* readText(file)).toBe(definition)
            expect(changes(services.calls)).toEqual([])
            expect(yield* logged).toContain(`Runner service: skipped (${file} is not a service Kitman recognises`)
          }),
        env
      )
  )

  it.live('stops at a spent code with the API’s reason, changing nothing', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { api, kitman } = setup([])

          const message = yield* failureMessage(kitman(['pair', 'kp_one', '--api-url', apiUrl]))

          expect(message).toContain('This Pairing Code was already used; mint another')
          expect(api.changes).toEqual(['POST /v1/pairing-codes/redeem'])
          expect(sessionForApi(yield* readAuthStore(), apiUrl)).toBeUndefined()
        }),
      env
    )
  )

  it.live('names what is missing when no Harness is logged in', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { kitman } = setup(['kp_one'])

          yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])

          expect(yield* logged).toContain('Harness: skipped (none logged in:')
        }),
      env
    )
  )

  it.live('with a Runner-targeted code, stores only the Runner credential and starts its service, never a login', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman } = setup(['kp_runner_again'])

          yield* kitman(['pair', 'kp_runner_again', '--api-url', apiUrl])

          const auth = yield* readAuthStore()

          expect(api.changes).toEqual(['POST /v1/pairing-codes/redeem'])
          expect(sessionForApi(auth, apiUrl)).toBeUndefined()
          expect(agentCredentialForApi(auth, apiUrl, 'herdr-runner:runner-7')).toMatchObject({
            agentId: 'agent-7',
            hostId: 'host-7',
            publicKeyJwk: api.pairedKeys[0]
          })
          expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-7.service')
          expect(yield* readText(`${home}/.config/systemd/user/kitman-runner-runner-7.service`)).toContain(
            `runner start --runner runner-7 --api-url ${apiUrl}`
          )
        }),
      env
    )
  )

  it.live('with --credential-file, writes the Runner credential to that file alone and installs no service', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman } = setup(['kp_runner_shared'])
          const file = `${home}/mounted/runner.json`

          yield* kitman(['pair', 'kp_runner_shared', '--credential-file', file, '--api-url', apiUrl])

          const written = yield* readJsonFile<{ readonly publicKeyJwk: unknown; readonly privateKeyJwk: unknown }>(file)
          const auth = yield* readAuthStore()

          expect(written).toMatchObject({ apiUrl, runnerId: 'runner-7', agentId: 'agent-7', hostId: 'host-7' })
          expect(written.publicKeyJwk).toEqual(api.pairedKeys[0])
          expect(written.privateKeyJwk).toMatchObject({ d: expect.any(String) })
          const { mode } = yield* Effect.flatMap(FileSystem.FileSystem, fs => fs.stat(file))

          expect(mode & 0o777).toBe(0o600)
          expect(api.changes).toEqual(['POST /v1/pairing-codes/redeem'])
          expect(services.calls).toEqual([])
          expect(yield* exists(`${home}/.config/systemd`)).toBe(false)
          expect(sessionForApi(auth, apiUrl)).toBeUndefined()
          expect(agentCredentialForApi(auth, apiUrl, 'herdr-runner:runner-7')).toBeUndefined()
        }),
      env
    )
  )
})

describe('kitman pair --deploy', () => {
  const app = { host: 'github.com', path: 'acme/app', target: 'production' }
  const variableNames = (count: number) => Array.from({ length: count }, (_, index) => `V${index}`).join(',')
  const rootDocker = Effect.provideService(RootDockerSocket, Effect.succeed('/var/run/docker.sock'))
  const noDocker = Effect.provideService(RootDockerSocket, Effect.undefined)

  it.live.each([
    { code: 'kp_runner_deploys', runnerId: 'runner-7' },
    { code: 'kp_one', runnerId: 'runner-1' }
  ])('with $code, joins to deploy only, records what it accepts and says Docker makes it root', ({ code, runnerId }) =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { services, kitman } = setup([code])

          yield* kitman(['pair', code, '--deploy', 'github.com/acme/app', 'production', '--api-url', apiUrl]).pipe(
            rootDocker
          )

          expect(yield* readJsonFile(`${home}/kitman/accepted-deploys.json`)).toEqual({ version: 1, deploys: [app] })
          expect(yield* isKeptToDeploys(runnerId)).toBe(true)
          expect(services.calls).toContain(`systemctl --user restart kitman-runner-${runnerId}.service`)

          const output = yield* logged

          expect(output).toContain('Deploys: set up (accepts github.com/acme/app to production)')
          expect(output).toContain('can reach the Docker socket /var/run/docker.sock, so it is root on this machine')
          expect(output).not.toContain('Harness:')
        }),
      env
    )
  )

  it.live('accepts the variables --allow names with the deploy', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { kitman } = setup(['kp_one'])
          const allow = ['--allow', 'NPM_TOKEN,REGION']

          yield* kitman([
            'pair',
            'kp_one',
            '--deploy',
            'github.com/acme/app',
            'production',
            ...allow,
            '--api-url',
            apiUrl
          ]).pipe(noDocker)

          expect(yield* acceptedDeploys).toEqual([{ ...app, variables: ['NPM_TOKEN', 'REGION'] }])
          expect(yield* logged).toContain('accepts github.com/acme/app to production with NPM_TOKEN, REGION')
        }),
      env
    )
  )

  it.live('registers a personal Runner with the role deploy beside the one that runs agents', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { api, kitman } = setup(['kp_one', 'kp_two'])

          yield* kitman(['pair', 'kp_one', '--api-url', apiUrl])
          yield* kitman(['pair', 'kp_two', '--deploy', 'github.com/acme/app', 'production', '--api-url', apiUrl]).pipe(
            noDocker
          )

          expect(api.runners).toMatchObject([
            { id: 'runner-1', name: 'laptop' },
            { id: 'runner-2', name: 'laptop', role: 'deploy', capabilities: { harnesses: [], deploy: true } }
          ])
          expect(yield* isKeptToDeploys('runner-1')).toBe(false)
          expect(yield* isKeptToDeploys('runner-2')).toBe(true)
          expect(yield* logged).not.toContain('Docker socket')
        }),
      env
    )
  )

  it.live('paired again without --deploy, a machine that only deploys gains no Runner that runs agents', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { api, kitman } = setup(['kp_one'])

          yield* kitman(['pair', 'kp_one', '--deploy', 'github.com/acme/app', 'production', '--api-url', apiUrl]).pipe(
            noDocker
          )
          yield* kitman(['pair', '--api-url', apiUrl]).pipe(noDocker)

          expect(api.runners).toHaveLength(1)
          expect(yield* acceptedDeploys).toEqual([app])
        }),
      env
    )
  )

  it.live.each([
    { args: ['--deploy', 'acme/app', 'production'], says: 'with its forge' },
    { args: ['--deploy', 'github.com/acme/app'], says: 'Name a repository and a Deploy Target' },
    { args: ['--deploy', 'github.com/acme/app', 'no target'], says: 'is no Deploy Target name' },
    { args: ['--deploy', 'github.com/acme/app', `eu/ghp_${'a1B2'.repeat(9)}`], says: 'is no Deploy Target name' },
    {
      args: ['--deploy', 'github.com/acme/app', 'production', '--allow', variableNames(201)],
      says: 'at most 200 variables'
    },
    { args: ['--deploy', 'github.com/acme/app', 'production', '--credential-file', 'r.json'], says: 'where it runs' }
  ])('refuses $args before it spends the code', ({ args, says }) =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { api, kitman } = setup(['kp_one'])

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--api-url', apiUrl, ...args]))).toContain(says)
          expect(api.changes).toEqual([])
        }),
      env
    )
  )

  it.live('refuses names past what the deploy may set with those accepted before, and spends no code', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { api, kitman } = setup(['kp_one'])
          const deploy = ['github.com/acme/app', 'production', '--allow']

          yield* kitman(['runner', 'deploys', 'accept', ...deploy, 'NPM_TOKEN'])

          expect(
            yield* failureMessage(
              kitman(['pair', 'kp_one', '--api-url', apiUrl, '--deploy', ...deploy, variableNames(200)])
            )
          ).toContain('at most 200 variables')
          expect(api.changes).toEqual([])
          expect(yield* acceptedDeploys).toEqual([{ ...app, variables: ['NPM_TOKEN'] }])
        }),
      env
    )
  )
})

/** A machine that starts VMs, whose services run as processes, and what a Kitman whose codes are `codes` says to it. */
const vmMachine = (
  home: string,
  options: {
    readonly codes?: readonly string[]
    readonly start?: Parameters<typeof engineProgram>[1]
    readonly changedArchive?: boolean
    /** Whether the user may still open the KVM device at the `nth` time, from 1. */
    readonly opens?: (nth: number) => boolean
    /** How the first check exits. */
    readonly check?: () => number
    readonly refusesLinger?: boolean
    /** The start of the ids of its Runners. */
    readonly named?: string
  } = {}
) =>
  Effect.gen(function* () {
    // New in each run: the ports of an Engine and Egress come from the Runner's id, and test runs share a machine's.
    const named = options.named ?? `r${SecureRandom.uuidV4Unsafe().slice(0, 5)}`
    const api = fakeKitman(options.codes ?? ['kp_one'], runnerRelease(apiUrl, 'v1.2.3', undefined, true, true), named)
    const services = yield* makeProcessServiceManager(home)

    const archive = yield* archiveOf(
      `${home}/release`,
      pinnedEngine.version,
      engineProgram(pinnedEngine.version, options.start)
    )

    const server = yield* archiveServer(options.changedArchive === true ? new Uint8Array([...archive, 0]) : archive)
    const pinned = { url: server.url, sha256: sha256(archive) }

    const memory = makeInMemoryEngine({
      run: ({ command, print }) =>
        command.at(-1) === 'check.sh'
          ? Effect.as(print('the total is wrong'), { exitCode: options.check?.() ?? 0 })
          : Effect.succeed({ exitCode: 0 })
    })

    const engine = yield* Effect.provide(Effect.service(Engine), memory.layer)
    let opened = 0

    const run = (command: string, args: readonly string[]) =>
      options.refusesLinger === true && args.includes('enable-linger')
        ? Effect.fail(new CommandFailed({ command, reason: 'Access denied' }))
        : services.manager.run(command, args)

    const download = yield* FetchHttpClient.Fetch

    const fetch = fakeFetch((url, init) => (url.startsWith(server.url) ? download(url, init) : api.fetch(url, init)))

    const kitman = (args: readonly string[]) =>
      runEffect([...args, '--api-url', apiUrl]).pipe(
        withFetch(fetch),
        Effect.provideService(ServiceManager, { ...services.manager, run }),
        Effect.provideService(EngineRelease, {
          version: pinnedEngine.version,
          archives: { x64: pinned, arm64: pinned }
        }),
        Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
        Effect.provideService(EnvironmentImageRelease, `registry.test/environment@sha256:${'0'.repeat(64)}`),
        Effect.provideService(
          RunnerKvmDevice,
          Effect.succeed({
            open: Effect.sync((): KvmAccess => {
              opened += 1

              return options.opens?.(opened) === false ? refusedKvm : { kind: 'open' }
            })
          })
        )
      )

    return { api, services, server, memory, engine, kitman, runner1: `${named}-1` }
  })

describe.skipIf(!unixSocketsAllowed || process.platform !== 'linux')('kitman pair --vm', () => {
  it.live('checks the machine, joins it with three services and runs a first check in an Environment', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, server, memory, engine, kitman, runner1 } = yield* vmMachine(home)

          yield* kitman(['pair', 'kp_one', '--vm'])

          for (const unit of servicesOf(runner1)) {
            expect(services.pid(unit)).toBeDefined()
            expect(services.enabled.has(unit)).toBe(true)
          }

          expect(steps(api)).toEqual(['checking_machine', 'installing', 'first_check', 'ready'])
          expect(api.settings.get(runner1)).toEqual({ sandbox: 'vm' })
          expect(memory.ran.map(({ command }) => command).at(-1)).toEqual(['sh', 'check.sh'])
          expect(yield* engine.list({})).toEqual([])

          const output = yield* logged

          expect(output).toMatch(/First check: passed in \d+\.\d s/u)
          expect(output).toContain(`systemctl --user edit kitman-runner-${runner1}.service`)
          expect(output).toContain('Environment=ANTHROPIC_API_KEY=<your key>')
          expect(output).toContain('releases.herdr.dev/core/install.sh')
          expect(yield* checksLeft(home)).toEqual(nothingLeft)
          // The Runner's Engine came from the archive the check had.
          expect(server.downloads()).toBe(1)
          expect(yield* exists(`${home}/.kitman/runner/data/engine-archive.tar.gz`)).toBe(false)
        }),
      env
    )
  )

  it.live('stops before it registers anything when access to KVM is lost after the first VM', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman } = yield* vmMachine(home, { opens: nth => nth <= 2 })

          const message = yield* failureMessage(kitman(['pair', 'kp_one', '--vm']))

          expect(message).toContain('no longer can')
          expect(message).toContain('/etc/udev/rules.d/99-kitman-kvm.rules')
          expect(message).toContain('run the same command again')
          expect(api.reports).toEqual([
            { step: 'checking_machine' },
            {
              step: 'failed',
              problem: {
                code: 'no_kvm',
                message: expect.stringContaining('no longer can'),
                fix: expect.stringContaining('udev rule')
              }
            }
          ])
          expect(api.changes).not.toContain('POST /v1/pairing-codes/redeem')
          expect(api.runners).toEqual([])
          expect(services.enabled.size).toBe(0)
          expect(yield* exists(`${home}/.kitman`)).toBe(false)
          expect(yield* checksLeft(home)).toEqual(nothingLeft)
        }),
      env
    )
  )

  it.live('downloads nothing on a machine whose KVM device this user may not open', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, server, kitman } = yield* vmMachine(home, { opens: () => false })

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--vm']))).toContain('may not open /dev/kvm')
          expect(steps(api)).toEqual(['checking_machine', 'failed'])
          expect(server.downloads()).toBe(0)
        }),
      env
    )
  )

  it.live('registers one Runner when it is run again after a failure of KVM, then of the first check', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          let kvm = false
          let exitCode = 1

          const { api, services, server, kitman, runner1 } = yield* vmMachine(home, {
            opens: () => kvm,
            check: () => exitCode
          })

          const pair = kitman(['pair', 'kp_one', '--vm'])

          expect(yield* failureMessage(pair)).toContain('may not open')
          kvm = true
          expect(yield* failureMessage(pair)).toContain('the total is wrong')
          expect(api.reports.at(-1)).toMatchObject({
            step: 'failed',
            problem: { code: 'first_check_failed', message: expect.stringContaining('the total is wrong') }
          })
          expect(steps(api).slice(2)).toEqual(['checking_machine', 'installing', 'first_check', 'failed'])
          exitCode = 0
          yield* pair

          expect(steps(api).slice(6)).toEqual(['checking_machine', 'installing', 'first_check', 'ready'])
          expect(api.runners).toHaveLength(1)
          expect(api.changes.filter(change => change === 'POST /v1/pairing-codes/redeem')).toHaveLength(1)
          expect(server.downloads()).toBe(1)

          for (const unit of servicesOf(runner1)) expect(services.pid(unit)).toBeDefined()
        }),
      env
    )
  )

  it.live('joins a machine for a shared Runner with that Runner’s credential alone, again after a failure too', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          let exitCode = 1

          const { api, services, kitman } = yield* vmMachine(home, {
            codes: ['kp_runner_vm'],
            check: () => exitCode
          })

          expect(yield* failureMessage(kitman(['pair', 'kp_runner_vm', '--vm']))).toContain('the total is wrong')
          exitCode = 0
          yield* kitman(['pair', 'kp_runner_vm', '--vm'])

          expect(api.settings.get('runner-7')).toEqual({ sandbox: 'vm' })
          expect(api.runners).toEqual([])
          expect(sessionForApi(yield* readAuthStore(), apiUrl)).toBeUndefined()
          expect(steps(api).at(-1)).toBe('ready')

          for (const unit of servicesOf('runner-7')) expect(services.pid(unit)).toBeDefined()
        }),
      env
    )
  )

  it.live('says how to join a machine whose home directory is too deep for the socket of an Engine', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman } = yield* vmMachine(home, { named: 'deep'.repeat(20) })

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--vm']))).toContain(
            'Set KITMAN_HOME to a shorter directory'
          )
          expect(steps(api)).toEqual(['checking_machine', 'installing', 'failed'])
          expect(services.enabled.size).toBe(0)
        }),
      env
    )
  )

  it.live(
    'says who can set a shared Runner back to vm when a person chose another sandbox before the command ran again',
    () =>
      cliTest(
        home =>
          Effect.gen(function* () {
            const { api, services, kitman } = yield* vmMachine(home, { codes: ['kp_runner_srt'], check: () => 1 })

            yield* failureMessage(kitman(['pair', 'kp_runner_srt', '--vm']))
            api.settings.set('runner-7', { sandbox: 'srt' })

            expect(yield* failureMessage(kitman(['pair', 'kp_runner_srt', '--vm']))).toContain(
              'kitman runner settings runner-7 --sandbox vm'
            )
            expect(steps(api).slice(4)).toEqual(['checking_machine', 'installing', 'failed'])
            expect(services.enabled.has('kitman-runner-runner-7.service')).toBe(true)
          }),
        env
      )
  )

  it.live('joins also when Kitman takes no reports, and prints how to keep the services after a refused linger', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, services, kitman, runner1 } = yield* vmMachine(home, { refusesLinger: true })
          api.failing.reports = true

          yield* kitman(['pair', 'kp_one', '--vm'])

          expect(services.pid(`kitman-runner-${runner1}.service`)).toBeDefined()
          expect(yield* logged).toMatch(/sudo loginctl enable-linger \S+/u)
          expect(yield* loggedErrors).toContain('Kitman was not told')
        }),
      env
    )
  )

  it.live('leaves no file or process when the VM does not start, and says why', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, kitman } = yield* vmMachine(home, { start: 'fails' })

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--vm']))).toContain('the VM did not boot')
          expect(api.reports.at(-1)).toMatchObject({ step: 'failed', problem: { code: 'no_kvm' } })
          expect(yield* checksLeft(home)).toEqual(nothingLeft)
          expect(yield* exists(`${home}/.kitman`)).toBe(false)
        }),
      env
    )
  )

  it.live('leaves no file or process when it is interrupted while its VM starts', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, kitman } = yield* vmMachine(home, { start: 'never ends' })
          const pairing = yield* Effect.forkChild(kitman(['pair', 'kp_one', '--vm']))

          // The Engine and its VM.
          const during = yield* checksLeft(home).pipe(
            Effect.repeat({ until: ({ processes }) => processes.length >= 2, schedule: Schedule.spaced('50 millis') }),
            Effect.timeout('20 seconds')
          )

          yield* Fiber.interrupt(pairing)

          expect(during.directories).toHaveLength(1)
          expect(yield* checksLeft(home)).toEqual(nothingLeft)
          expect(api.runners).toEqual([])
          expect(yield* exists(`${home}/.kitman`)).toBe(false)
        }),
      env
    )
  )

  it.live('leaves no file or process of an archive with a wrong hash, and unpacks none of it', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, kitman } = yield* vmMachine(home, { changedArchive: true })

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--vm']))).toContain(
            'does not match its pinned sha256'
          )
          expect(steps(api)).toEqual(['checking_machine', 'failed'])
          expect(api.runners).toEqual([])
          expect(yield* checksLeft(home)).toEqual(nothingLeft)
          expect(yield* exists(`${home}/.kitman`)).toBe(false)
        }),
      env
    )
  )

  it.live('removes what a command that was killed left, and nothing of one that still runs', () =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { kitman } = yield* vmMachine(home)
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const ended = yield* spawner.spawn(ChildProcess.make('true', []))
          yield* ended.exitCode
          const left = `${home}/${checkPrefix}${ended.pid}-01234567-left`
          const identity = (yield* processIdentity(process.pid)) ?? ''
          const mark = `${process.pid}-${digestSha256(identity, 'hex').slice(0, 8)}`
          const held = `${checkPrefix}${mark}-held`

          yield* makeDir(left)
          yield* writeText(`${left}/engine`, '#!/bin/sh\ntrap "" TERM\nwhile :; do sleep 1; done\n', { mode: 0o755 })
          yield* makeDir(`${home}/${held}`)
          const running = yield* spawner.spawn(ChildProcess.make(`${left}/engine`, [], { stdin: 'ignore' }))

          yield* kitman(['pair', 'kp_one', '--vm'])

          expect(yield* Effect.exit(running.exitCode)).toBeDefined()
          expect(yield* checksLeft(home)).toEqual({ directories: [held], processes: [] })
        }),
      env
    )
  )

  it.live.each([
    { args: ['--deploy', 'github.com/acme/app', 'production'], says: '--deploy joins a machine that runs none' },
    { args: ['--credential-file', 'r.json'], says: '--credential-file starts it elsewhere' }
  ])('refuses $args beside --vm before it spends the code', ({ args, says }) =>
    cliTest(
      home =>
        Effect.gen(function* () {
          const { api, kitman } = yield* vmMachine(home)

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--vm', ...args]))).toContain(says)
          expect(api.changes).toEqual([])
        }),
      env
    )
  )

  it.live('refuses a Mac before it spends the code', () =>
    cliTest(
      () =>
        Effect.gen(function* () {
          const { api, kitman } = setup(['kp_one'], 'darwin')

          expect(yield* failureMessage(kitman(['pair', 'kp_one', '--vm', '--api-url', apiUrl]))).toContain(
            'needs Linux'
          )
          expect(api.changes).toEqual([])
        }),
      env
    )
  )
})

describe('the hosted Kitman before it opens', () => {
  const closed = fakeFetch(
    () => new Response('<html>Sign in to continue</html>', { status: 403, headers: { 'content-type': 'text/html' } })
  )

  for (const args of [['pair', 'kp_one'], ['login']])
    it.live(`kitman ${args[0]} says to run your own and name it`, () =>
      cliTest(() =>
        Effect.gen(function* () {
          const failure = yield* failureMessage(runEffect(args).pipe(withFetch(closed)))

          expect(failure).toContain("isn't open yet")
          expect(failure).toContain('--api-url')
        })
      )
    )
})
