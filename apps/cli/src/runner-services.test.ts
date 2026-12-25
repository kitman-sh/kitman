import { describe, expect, it } from '@effect/vitest'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { agentCredentialForApi, readAuthStore, storeAgentCredential, writeAuthStore } from './auth'
import { runEffect } from './commands'
import { ServiceManager } from './init'
import { generateAgentKeyPair } from './mcp-auth'
import {
  cliTest,
  failureMessage,
  fakeFetch,
  fakeServiceManager,
  logged,
  makeDir,
  readText,
  withFetch,
  writeText
} from './test-support'

const apiUrl = 'https://api.kitman.test'

const at = '2026-10-25T00:00:00.000Z'

const runner = (id: string, name: string, state: JsonObject = { kind: 'online' }) => ({
  id,
  workspaceId: 'ws-1',
  agentIdentityId: `agent-${id}`,
  credentialHostId: `host-${id}`,
  ownership: { kind: 'personal', ownerUserId: 'user-1' },
  teamGrantIds: [],
  name,
  status: 'active',
  state,
  credentialStatus: 'active',
  capabilities: { harnesses: [], sandboxBackends: ['host'] },
  labels: [],
  createdAt: at,
  updatedAt: at
})

/**
 * Kitman as the owner sees it: one Workspace holding `runners`, which it lists unless `listing` says otherwise. Each
 * Runner reads and removes itself with its own credential; a removed or revoked one's credential is refused.
 */
const fakeKitman = (runners: JsonObject[], listing: 'ok' | 'unavailable' = 'ok') => {
  const calls: string[] = []

  const fetch = fakeFetch((url, init) => {
    const route = `${init?.method ?? 'GET'} ${new URL(url).pathname}`
    calls.push(`${route}${new URL(url).origin === apiUrl ? '' : ` on ${new URL(url).origin}`}`)
    const authorization = new Headers(init?.headers).get('authorization') ?? ''
    const ownRead = /^GET \/v1\/runners\/([^/]+)\/state$/u.exec(route)?.[1]
    const ownRemoval = /^DELETE \/v1\/runners\/([^/]+)$/u.exec(route)?.[1]

    if (authorization.startsWith('Bearer ey')) {
      const index = runners.findIndex(each => each.id === (ownRead ?? ownRemoval))

      if (index < 0 || runners[index]?.credentialStatus === 'revoked')
        return new Response('agent revoked', { status: 401 })

      if (ownRead !== undefined) return Response.json(runners[index])
      runners.splice(index, 1)

      return Response.json({ removed: true })
    }

    if (authorization !== 'Bearer owner-token') return new Response('unauthenticated', { status: 401 })

    if (route === 'GET /v1/workspaces')
      return Response.json({ items: [{ id: 'ws-1', name: 'Acme', slug: 'acme', plan: 'free' }] })

    if (route === 'GET /v1/workspaces/ws-1/runners')
      return listing === 'ok' ? Response.json({ items: runners }) : new Response('unavailable', { status: 503 })

    const removed = /^DELETE \/v1\/runners\/(.+)$/u.exec(route)?.[1]
    const index = runners.findIndex(each => each.id === removed)

    if (removed !== undefined && index >= 0) {
      runners.splice(index, 1)

      return Response.json({ removed: true })
    }

    return Response.json({ error: { code: 'not_found', message: 'Runner not found' } }, { status: 404 })
  })

  return { calls, fetch }
}

const otherApiUrl = 'https://other.kitman.test'

const unitPath = (home: string, runnerId: string) => `${home}/.config/systemd/user/kitman-runner-${runnerId}.service`

const unit = (execStart: string, path = '/usr/bin') =>
  [
    '[Unit]',
    'Description=Kitman Runner',
    '',
    '[Service]',
    `ExecStart=${execStart}`,
    `Environment="PATH=${path}"`,
    'Restart=always',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')

const checkoutCommand = (runnerId: string) =>
  `/home/dev/.bun/bin/bun /home/dev/work/platform/apps/cli/src/index.ts runner start ${runnerId} --api-url ${apiUrl}`

const managedCommand = (home: string, runnerId: string) =>
  `${home}/.local/bin/kitman runner start --runner ${runnerId} --api-url ${apiUrl}`

const credentialName = (runnerId: string) => `herdr-runner:${runnerId}`

/** This machine: the owner's session, kitman installed at v1.2.3, and a stored credential for each of `runnerIds`. */
const machine = (home: string, runnerIds: readonly string[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'owner-token' } } })
    yield* makeDir(`${home}/.local/share/kitman/versions/v1.2.3`, { recursive: true })
    yield* writeText(`${home}/.local/share/kitman/versions/v1.2.3/kitman`, '#!/bin/sh\n')
    yield* makeDir(`${home}/.local/bin`, { recursive: true })
    yield* fs.symlink(`${home}/.local/share/kitman/versions/v1.2.3/kitman`, `${home}/.local/bin/kitman`)
    yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })

    for (const runnerId of runnerIds) {
      const keyPair = yield* generateAgentKeyPair

      yield* storeAgentCredential(apiUrl, credentialName(runnerId), {
        agentId: `agent-${runnerId}`,
        hostId: `host-${runnerId}`,
        privateKeyJwk: keyPair.privateKeyJwk,
        publicKeyJwk: keyPair.publicKeyJwk
      })
    }
  })

const setup = (runners: JsonObject[], listing: 'ok' | 'unavailable' = 'ok') => {
  const api = fakeKitman(runners, listing)
  const services = fakeServiceManager('linux')

  const kitman = (args: readonly string[]) =>
    runEffect([...args, '--api-url', apiUrl]).pipe(
      withFetch(api.fetch),
      Effect.provideService(ServiceManager, services.manager)
    )

  return { api, services, kitman }
}

const storedCredential = (runnerId: string) =>
  Effect.map(readAuthStore(), auth => agentCredentialForApi(auth, apiUrl, credentialName(runnerId)))

describe('adopting the Runner services on this machine', () => {
  it.live('moves a service that runs a source checkout onto the managed kitman and restarts it', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1'])
        yield* writeText(unitPath(home, 'runner-1'), unit(checkoutCommand('runner-1')))
        const { services, kitman } = setup([runner('runner-1', 'laptop')])

        yield* kitman(['runner', 'status'])

        expect(yield* readText(unitPath(home, 'runner-1'))).toContain(`ExecStart=${managedCommand(home, 'runner-1')}\n`)
        // Agent Steps launch `kitman mcp run` by name.
        expect(yield* readText(unitPath(home, 'runner-1'))).toContain(`Environment="PATH=${home}/.local/bin:`)
        expect(services.calls).toContain('systemctl --user daemon-reload')
        expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-1.service')
      })
    )
  )

  it.live('stops and removes the service and stored credential of a Runner Kitman no longer has', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-2'])
        yield* writeText(unitPath(home, 'runner-2'), unit(checkoutCommand('runner-2')))
        const { services, kitman } = setup([runner('runner-1', 'laptop')])
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'status'])

        expect(services.calls).toContain('systemctl --user disable --now kitman-runner-runner-2.service')
        expect(yield* fs.exists(unitPath(home, 'runner-2'))).toBe(false)
        expect(yield* storedCredential('runner-2')).toBeUndefined()
      })
    )
  )

  it.live('leaves a service already on the managed kitman unchanged', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-3'])
        const managed = unit(managedCommand(home, 'runner-3'), '/opt/custom/bin')
        yield* writeText(unitPath(home, 'runner-3'), managed)
        const { services, kitman } = setup([runner('runner-3', 'laptop')])

        yield* kitman(['runner', 'status'])

        expect(yield* readText(unitPath(home, 'runner-3'))).toBe(managed)
        expect(services.calls.filter(call => !call.includes(' is-active '))).toEqual([])
      })
    )
  )

  it.live('removes nothing while a Runner list cannot be read, and still moves services onto the managed kitman', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1', 'runner-2'])
        yield* writeText(unitPath(home, 'runner-1'), unit(checkoutCommand('runner-1')))
        yield* writeText(unitPath(home, 'runner-2'), unit(checkoutCommand('runner-2')))
        const { services, kitman } = setup([runner('runner-1', 'laptop')], 'unavailable')
        const fs = yield* FileSystem.FileSystem

        yield* Effect.ignore(kitman(['runner', 'status']))

        expect(yield* fs.exists(unitPath(home, 'runner-2'))).toBe(true)
        expect(yield* storedCredential('runner-2')).toBeDefined()
        expect(services.calls.some(call => call.includes('disable'))).toBe(false)
        expect(yield* readText(unitPath(home, 'runner-1'))).toContain(`ExecStart=${managedCommand(home, 'runner-1')}\n`)
      })
    )
  )
})

describe('kitman runner install', () => {
  const ownSlice = 'kitman\\x2drunner\\x2drunner\\x2d1.slice'
  const unitName = 'kitman-runner-runner-1.service'
  const runsIn = (slice: string) => `ControlGroup=/user.slice/user-1000.slice/user@1000.service/${slice}/${unitName}\n`

  const namingItsSlice = (home: string) =>
    unit(managedCommand(home, 'runner-1')).replace('[Service]\n', `[Service]\nSlice=${ownSlice}\n`)

  it.live(
    "moves a Runner's existing service into its slice, keeping every other line, and a second run changes nothing",
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* machine(home, ['runner-1'])

          const installed = unit(managedCommand(home, 'runner-1'), '/opt/custom/bin').replace(
            'Restart=always',
            'Environment=KITMAN_RUNNER_ALLOW_FULL_ACCESS=1\nEnvironment=HTTPS_PROXY=http://proxy.test:3128\nRestart=always\nSlice=app.slice'
          )

          yield* writeText(unitPath(home, 'runner-1'), installed)
          const { services, kitman } = setup([runner('runner-1', 'laptop')])
          services.shown.set(unitName, `Slice=${ownSlice}\n${runsIn(ownSlice)}`)

          yield* kitman(['runner', 'install', '--runner', 'runner-1'])

          const rewritten = yield* readText(unitPath(home, 'runner-1'))

          expect(rewritten).toBe(
            installed.replace('\nSlice=app.slice', '').replace('[Service]\n', `[Service]\nSlice=${ownSlice}\n`)
          )
          expect(services.calls).toContain('systemctl --user daemon-reload')
          expect(services.calls).toContain(`systemctl --user enable ${unitName}`)
          expect(services.calls).toContain(`systemctl --user restart ${unitName}`)

          services.calls.length = 0
          yield* kitman(['runner', 'install', 'runner-1'])

          expect(yield* readText(unitPath(home, 'runner-1'))).toBe(rewritten)
          expect(services.calls.filter(call => !/ (is-active|show) /u.test(call))).toEqual([])
          expect(yield* logged).toContain('already runs in its slice')
        })
      )
  )

  const loadedElsewhere = [
    { systemd: 'has not reloaded', shown: 'NeedDaemonReload=yes\n', reload: true },
    { systemd: 'loaded without restarting', shown: 'NeedDaemonReload=no\n', reload: false }
  ]

  for (const { systemd, shown, reload } of loadedElsewhere)
    it.live(`restarts into its slice a running service whose unit names it, which systemd ${systemd}`, () =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* machine(home, ['runner-1'])
          yield* writeText(unitPath(home, 'runner-1'), namingItsSlice(home))
          const { services, kitman } = setup([runner('runner-1', 'laptop')])
          yield* services.manager.run('systemctl', ['--user', 'restart', unitName])
          services.shown.set(unitName, `${shown}Slice=${ownSlice}\n${runsIn('app.slice')}`)
          services.calls.length = 0

          yield* kitman(['runner', 'install', '--runner', 'runner-1'])

          expect(yield* readText(unitPath(home, 'runner-1'))).toBe(namingItsSlice(home))
          expect(services.calls.includes('systemctl --user daemon-reload')).toBe(reload)
          expect(services.calls).toContain(`systemctl --user restart ${unitName}`)
          expect(yield* logged).toContain('restarted its service into its slice')
        })
      )
    )

  const overridden = [
    { unit: 'already names its slice', shown: 'NeedDaemonReload=no\n', definition: namingItsSlice },
    { unit: 'names its slice, newly overridden', shown: 'NeedDaemonReload=yes\n', definition: namingItsSlice },
    {
      unit: 'has no Slice=',
      shown: 'NeedDaemonReload=no\n',
      definition: (home: string) => unit(managedCommand(home, 'runner-1'))
    }
  ]

  for (const { unit: what, shown, definition } of overridden)
    it.live(
      `leaves a running service whose unit ${what} but a drop-in sets another Slice=, and says how to find it`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            yield* machine(home, ['runner-1'])
            yield* writeText(unitPath(home, 'runner-1'), definition(home))
            const { services, kitman } = setup([runner('runner-1', 'laptop')])
            yield* services.manager.run('systemctl', ['--user', 'restart', unitName])
            services.shown.set(unitName, `${shown}Slice=app.slice\n${runsIn('app.slice')}`)
            services.calls.length = 0

            yield* kitman(['runner', 'install', '--runner', 'runner-1'])

            expect(yield* readText(unitPath(home, 'runner-1'))).toBe(namingItsSlice(home))
            expect(services.calls.some(call => / (restart|enable) /u.test(call))).toBe(false)
            expect(yield* logged).toContain(`systemctl --user cat ${unitName}`)
          })
        )
    )

  it.live('refuses a Runner this machine runs no service for', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        const { kitman } = setup([])

        expect(yield* failureMessage(kitman(['runner', 'install', '--runner', 'runner-9']))).toContain(
          'No service for Runner runner-9 runs on this machine'
        )
      })
    )
  )
})

describe('adopting the Runner services of several control planes', () => {
  it.live('removes nothing until the Runners of every control plane a service names could be listed', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1', 'runner-2'])
        yield* writeText(unitPath(home, 'runner-1'), unit(`${managedCommand(home, 'runner-1')}`))
        yield* writeText(
          unitPath(home, 'runner-2'),
          unit(`${home}/.local/bin/kitman runner start --runner runner-2 --api-url ${otherApiUrl}`)
        )
        yield* writeText(unitPath(home, 'runner-0'), unit(managedCommand(home, 'runner-0')))
        const { services, kitman } = setup([runner('runner-1', 'laptop')])
        const fs = yield* FileSystem.FileSystem

        yield* Effect.ignore(kitman(['runner', 'status']))

        expect(yield* fs.exists(unitPath(home, 'runner-0'))).toBe(true)
        expect(services.calls.some(call => call.includes('disable'))).toBe(false)
      })
    )
  )
})

describe('a machine paired with a Runner-targeted code, with no sign-in', () => {
  const runnerOnly = (home: string) =>
    Effect.gen(function* () {
      yield* machine(home, ['runner-1'])
      yield* writeAuthStore({
        ...(yield* readAuthStore()),
        sessions: {}
      })
      yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
    })

  it.live("status shows the Runner's state as Kitman derives it, read with the Runner's own credential", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* runnerOnly(home)
        const { kitman } = setup([runner('runner-1', 'build box')])

        yield* kitman(['runner', 'status'])

        const output = yield* logged

        expect(output).toContain('build box (runner-1)')
        expect(output).toContain('state: online')
      })
    )
  )

  it.live('remove cleans up this machine once Kitman no longer has the Runner', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* runnerOnly(home)
        const { services, kitman } = setup([])
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'remove'])

        expect(services.calls).toContain('systemctl --user disable --now kitman-runner-runner-1.service')
        expect(yield* fs.exists(unitPath(home, 'runner-1'))).toBe(false)
        expect(yield* storedCredential('runner-1')).toBeUndefined()
      })
    )
  )

  it.live("remove cleans up only this machine, and says so, when Kitman refuses the Runner's credential", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* runnerOnly(home)
        const runners = [{ ...runner('runner-1', 'build box'), credentialStatus: 'revoked' }]
        const { services, kitman } = setup(runners)

        yield* kitman(['runner', 'remove'])

        const output = yield* logged

        expect(runners).toHaveLength(1)
        expect(services.calls).toContain('systemctl --user disable --now kitman-runner-runner-1.service')
        expect(yield* storedCredential('runner-1')).toBeUndefined()
        expect(output).not.toContain('from Kitman')
        expect(output).toContain('Removed Runner runner-1 from this machine')
        expect(output).toContain('Runners page')
      })
    )
  )

  it.live("remove removes a Runner Kitman still has with the Runner's own credential, then its service", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* runnerOnly(home)
        const runners = [runner('runner-1', 'build box')]
        const { api, services, kitman } = setup(runners)
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'remove'])

        expect(api.calls).toContain('DELETE /v1/runners/runner-1')
        expect(runners).toEqual([])
        expect(services.calls).toContain('systemctl --user disable --now kitman-runner-runner-1.service')
        expect(yield* fs.exists(unitPath(home, 'runner-1'))).toBe(false)
        expect(yield* storedCredential('runner-1')).toBeUndefined()
      })
    )
  )
})

describe('kitman runner status, logs, restart and remove', () => {
  it.live('status prints each Runner on this machine with its state, each Problem and its fix, and its install', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))

        const problem = {
          code: 'sandbox_missing',
          message: '`srt` is not available on this host: ripgrep (rg) is not on PATH.',
          fix: 'Install what it needs with `sudo apt install bubblewrap socat ripgrep`',
          startedAt: at
        }

        const { kitman } = setup([runner('runner-1', 'laptop', { kind: 'needs_attention', problems: [problem] })])

        yield* kitman(['runner', 'status'])

        const output = yield* logged

        expect(output).toContain('laptop (runner-1)')
        expect(output).toContain('state: needs attention')
        expect(output).toContain(`sandbox_missing: ${problem.message}`)
        expect(output).toContain(`fix: ${problem.fix}`)
        expect(output).toContain('kitman: v1.2.3')
        expect(output).toContain('service: systemd: not running')
      })
    )
  )

  it.live('status names the release channel each Runner follows', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
        const { kitman } = setup([{ ...runner('runner-1', 'laptop'), releaseChannel: 'next' }])

        yield* kitman(['runner', 'status'])

        expect(yield* logged).toContain('release channel: next')
      })
    )
  )

  it.live('restart restarts the service of the one Runner on this machine', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
        const { services, kitman } = setup([runner('runner-1', 'laptop')])

        yield* kitman(['runner', 'restart'])

        expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-1.service')
      })
    )
  )

  it.live('restart restarts the service of the Runner it names by its name, as status shows it', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1', 'runner-2'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
        yield* writeText(unitPath(home, 'runner-2'), unit(managedCommand(home, 'runner-2')))
        const { services, kitman } = setup([runner('runner-1', 'mk-desktop'), runner('runner-2', 'build box')])

        yield* kitman(['runner', 'restart', 'mk-desktop'])

        expect(services.calls).toContain('systemctl --user restart kitman-runner-runner-1.service')
        expect(services.calls).not.toContain('systemctl --user restart kitman-runner-runner-2.service')
      })
    )
  )

  it.live('restart without --runner names the Runners to choose from when this machine has several', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1', 'runner-2'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
        yield* writeText(unitPath(home, 'runner-2'), unit(managedCommand(home, 'runner-2')))
        const { services, kitman } = setup([runner('runner-1', 'laptop'), runner('runner-2', 'build box')])

        const message = yield* failureMessage(kitman(['runner', 'restart']))

        expect(message).toContain('--runner runner-1')
        expect(message).toContain('--runner runner-2')
        expect(services.calls.some(call => call.includes('restart'))).toBe(false)
      })
    )
  )

  it.live('logs follows the service journal', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
        const { services, kitman } = setup([runner('runner-1', 'laptop')])

        yield* kitman(['runner', 'logs', '--runner', 'runner-1', '--follow'])

        expect(services.calls).toContain('journalctl --user --unit kitman-runner-runner-1.service --follow')
      })
    )
  )

  it.live.each([
    { case: 'removes the Runner on Kitman', kept: true },
    { case: 'succeeds when Kitman no longer has the Runner', kept: false }
  ])('remove $case, then stops and deletes its service and stored credential', ({ kept }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
        const runners = kept ? [runner('runner-1', 'laptop')] : []
        const { api, services, kitman } = setup(runners)
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'remove', '--runner', 'runner-1'])

        expect(api.calls).toContain('DELETE /v1/runners/runner-1')
        expect(runners).toEqual([])
        expect(services.calls).toContain('systemctl --user disable --now kitman-runner-runner-1.service')
        expect(yield* fs.exists(unitPath(home, 'runner-1'))).toBe(false)
        expect(yield* storedCredential('runner-1')).toBeUndefined()
      })
    )
  )

  it.live('remove says how to remove the Engine it leaves running', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1'])
        yield* writeText(unitPath(home, 'runner-1'), unit(managedCommand(home, 'runner-1')))
        const engineUnit = `${home}/.config/systemd/user/kitman-engine-runner-1.service`
        yield* writeText(engineUnit, '[Unit]\nDescription=Kitman Engine\n')
        const { kitman } = setup([runner('runner-1', 'laptop')])

        yield* kitman(['runner', 'remove'])

        expect(yield* logged).toContain('kitman runner engine remove --runner runner-1')
        expect(yield* readText(engineUnit)).toContain('Kitman Engine')
      })
    )
  )

  it.live("remove removes the Runner on the control plane its service runs against, with that one's sign-in", () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        yield* writeAuthStore({ sessions: { [otherApiUrl]: { accessToken: 'owner-token' } } })
        yield* writeText(
          unitPath(home, 'runner-1'),
          unit(`${home}/.local/bin/kitman runner start --runner runner-1 --api-url ${otherApiUrl}`)
        )
        const runners = [runner('runner-1', 'laptop')]
        const { api, kitman } = setup(runners)

        yield* kitman(['runner', 'remove', '--runner', 'runner-1'])

        expect(api.calls).toContain(`DELETE /v1/runners/runner-1 on ${otherApiUrl}`)
        expect(runners).toEqual([])
      })
    )
  )
})
