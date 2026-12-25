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
  withUnreadable,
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

const setup = (runners: JsonObject[], listing: 'ok' | 'unavailable' = 'ok', platform: 'linux' | 'darwin' = 'linux') => {
  const api = fakeKitman(runners, listing)
  const services = fakeServiceManager(platform)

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
        expect(changes(services.calls)).toEqual([])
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

const plist = (command: readonly string[]) =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>ProgramArguments</key><array>${command.map(word => `<string>${word}</string>`).join('')}</array>`,
    '</dict></plist>',
    ''
  ].join('\n')

const platforms = [
  { platform: 'linux', serviceFile: unitPath, define: (command: string) => unit(command) },
  {
    platform: 'darwin',
    serviceFile: (home: string, runnerId: string) =>
      `${home}/Library/LaunchAgents/dev.kitman.kitman-runner-${runnerId}.plist`,
    define: (command: string) => plist(command.split(' '))
  }
] as const

const changes = (calls: readonly string[]) => calls.filter(call => !/^id | (is-active|show|print) /u.test(call))

describe.each(platforms)('a $platform service named like a Runner service', ({ platform, serviceFile, define }) => {
  const install = (home: string, name: string, definition: string) =>
    Effect.gen(function* () {
      const file = serviceFile(home, name)
      yield* makeDir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
      yield* writeText(file, definition)

      return file
    })

  it.live.each([
    { runs: 'another program', name: 'ssh-agent', command: '/usr/bin/ssh-agent -D -a /run/user/1000/agent.sock' },
    {
      runs: 'another program given the arguments a Runner takes',
      name: 'runner-2',
      command: '/usr/bin/other runner start --runner runner-2'
    },
    { runs: 'another kitman command', name: 'runner-2', command: '/usr/bin/kitman runner logs --runner runner-2' },
    { runs: 'another Runner', name: 'backup', command: '/usr/bin/kitman runner start --runner runner-1' },
    {
      runs: 'the Runner of a credential file',
      name: 'runner-2',
      command: '/usr/bin/kitman runner start --runner runner-2 --credential-file /etc/runner.json'
    },
    {
      runs: 'a Runner whose option is worth the id in its name',
      name: 'runner-2',
      command: '/usr/bin/kitman runner start --team runner-2 runner-1'
    },
    {
      runs: 'a program that is no launcher, given a Runner command',
      name: 'runner-2',
      command: '/usr/bin/ssh build-box kitman runner start runner-2'
    },
    { runs: 'another program through a launcher', name: 'ssh-agent', command: '/usr/bin/env -u DISPLAY ssh-agent -D' },
    {
      runs: 'a program whose name only starts with kitman',
      name: 'runner-2',
      command: '/usr/bin/kitman-exporter runner start runner-2'
    }
  ])('is left as it is, and is no Runner to choose, when it runs $runs', ({ name, command }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-1', name])
        const definition = define(command)
        const file = yield* install(home, name, definition)
        yield* install(home, 'runner-1', define(managedCommand(home, 'runner-1')))
        const { services, kitman } = setup([runner('runner-1', 'laptop')], 'ok', platform)

        yield* kitman(['runner', 'status'])

        expect(yield* readText(file)).toBe(definition)
        expect(changes(services.calls)).toEqual([])
        expect(yield* storedCredential(name)).toBeDefined()
        expect(yield* logged).not.toContain(`(${name})`)

        yield* Effect.ignore(kitman(['runner', 'restart']))

        expect(changes(services.calls)).toHaveLength(1)
        expect(changes(services.calls)[0]).toContain('kitman-runner-runner-1')
      })
    )
  )

  it.live.each([
    { form: 'the managed kitman', command: managedCommand('/home/dev', 'runner-2') },
    { form: 'a source checkout', command: checkoutCommand('runner-2') },
    { form: 'a downloaded release binary', command: '/opt/kitman-runner-1.2.3-linux-amd64 runner start runner-2' },
    { form: 'options before its id', command: `/usr/bin/kitman runner start --team t1 --api-url ${apiUrl} runner-2` },
    { form: 'env', command: '/usr/bin/env -u DISPLAY LANG=C kitman runner start runner-2' },
    { form: 'nested launchers', command: '/usr/bin/nice -n 10 nohup /usr/bin/kitman runner start runner-2' },
    {
      form: 'bun run',
      command: '/home/dev/.bun/bin/bun --smol run /home/dev/platform/apps/cli/src/index.ts runner start runner-2'
    },
    { form: 'a shell given the kitman file', command: '/bin/sh /usr/bin/kitman runner start runner-2' },
    { form: 'mise', command: '/usr/bin/mise exec bun@1 -- kitman runner start runner-2' },
    { form: 'timeout', command: '/usr/bin/timeout -k 5 1d kitman runner start runner-2' },
    { form: 'taskset', command: '/usr/bin/taskset -c 0-3 kitman runner start runner-2' },
    { form: 'chrt', command: '/usr/bin/chrt --idle 0 kitman runner start runner-2' },
    { form: 'systemd-cat', command: '/usr/bin/systemd-cat -t runner kitman runner start runner-2' },
    { form: 'dbus-run-session', command: '/usr/bin/dbus-run-session -- kitman runner start runner-2' },
    { form: 'sudo', command: '/usr/bin/sudo -u dev LANG=C kitman runner start runner-2' }
  ])('is removed when it runs a Runner Kitman no longer has from $form', ({ command }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-2'])
        const file = yield* install(home, 'runner-2', define(command))
        const { services, kitman } = setup([], 'ok', platform)
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'status'])

        expect(yield* fs.exists(file)).toBe(false)
        expect(changes(services.calls)[0]).toMatch(/(disable --now|bootout) .*kitman-runner-runner-2/u)
        expect(yield* storedCredential('runner-2')).toBeUndefined()
      })
    )
  )
})

describe('the command a systemd unit runs', () => {
  const kitmanStart = '/usr/bin/kitman runner start --runner runner-2'

  it.live.each([
    {
      unit: 'resets ExecStart= to another program',
      execStart: `${kitmanStart}\nExecStart=\nExecStart=/usr/bin/other`,
      removed: false
    },
    { unit: 'also runs another program', execStart: `${kitmanStart}\nExecStart=/usr/bin/other`, removed: false },
    {
      unit: 'only mentions kitman in a comment',
      execStart: `/usr/bin/other\n# ExecStart=${kitmanStart}`,
      removed: false
    },
    {
      unit: 'continues the command on the next line',
      execStart: '/usr/bin/kitman runner start \\\n  --runner runner-2',
      removed: true
    },
    { unit: 'ignores the exit status', execStart: '-kitman runner start --runner runner-2', removed: true },
    {
      unit: 'names the process itself',
      execStart: '-@/usr/bin/kitman my-runner runner start --runner runner-2',
      removed: true
    },
    {
      unit: 'runs another program after it on the same line',
      execStart: `${kitmanStart} ; /usr/bin/other`,
      removed: false
    },
    {
      unit: 'sources a file, then becomes the Runner, in a login shell',
      execStart: `/usr/bin/bash -lc 'source "%h/.keychain/%H-sh"; exec /usr/bin/kitman runner start runner-2 --team t1'`,
      removed: true
    },
    {
      unit: 'escapes the quotes in its shell command, and redirects its output',
      execStart: String.raw`/bin/sh -euo pipefail -c "LANG=C exec \"/usr/bin/kitman\" runner start runner-2 >>/tmp/log 2>&1"`,
      removed: true
    },
    {
      unit: 'loops over it in a shell',
      execStart: `/bin/sh -c 'while true; do ${kitmanStart}; sleep 5; done'`,
      removed: true
    },
    {
      unit: 'starts another Runner in a shell',
      execStart: "/bin/sh -c 'exec kitman runner start runner-1'",
      removed: false
    },
    {
      unit: 'starts two Runners in a shell',
      execStart: `/bin/sh -c '${kitmanStart} & kitman runner start runner-1'`,
      removed: false
    },
    {
      unit: 'only prints the command in a shell',
      execStart: `/bin/sh -c 'echo "${kitmanStart}"; echo ${kitmanStart}; exec ssh-agent -D # ; ${kitmanStart}'`,
      removed: false
    },
    {
      unit: 'only writes the command to a file in a shell',
      execStart: "/bin/sh -c 'cat <<END\\n/usr/bin/kitman runner start runner-2\\nEND'",
      removed: false
    },
    {
      unit: 'gives it a credential file in its environment',
      execStart: `${kitmanStart}\nEnvironment=KITMAN_RUNNER_CREDENTIAL_FILE=/etc/runner.json`,
      removed: false
    },
    {
      unit: 'only mentions a credential file in a comment',
      execStart: `${kitmanStart}\n# Environment=KITMAN_RUNNER_CREDENTIAL_FILE=/etc/runner.json`,
      removed: true
    },
    {
      unit: 'starts the same Runner in either branch of a shell command',
      execStart: `/bin/sh -c 'if test -f /etc/team; then exec ${kitmanStart} --team a; else exec ${kitmanStart}; fi'`,
      removed: true
    },
    {
      unit: 'starts it through the shell builtin command',
      execStart: `/bin/sh -c 'command ${kitmanStart}'`,
      removed: true
    },
    {
      unit: 'only looks the command up in a shell',
      execStart: `/bin/sh -c 'command -v ${kitmanStart}; exec ssh-agent -D'`,
      removed: false
    },
    {
      unit: 'only looks the command up in a shell, in the default PATH',
      execStart: `/bin/sh -c 'command -pv ${kitmanStart}; command -p -v ${kitmanStart}; exec ssh-agent -D'`,
      removed: false
    },
    {
      unit: 'gives the command as the parameters of a shell that reads its script from its input',
      execStart: `/bin/sh -s ${kitmanStart}`,
      removed: false
    },
    { unit: 'starts it in fish', execStart: `/usr/bin/fish --command '${kitmanStart}'`, removed: true },
    {
      unit: 'names a control plane in its environment',
      execStart: `${kitmanStart}\nEnvironment=KITMAN_API_URL=${otherApiUrl}`,
      removed: false
    },
    {
      unit: 'names a control plane in its shell command',
      execStart: `/bin/sh -c 'export KITMAN_API_URL=${otherApiUrl}; exec ${kitmanStart}'`,
      removed: false
    },
    {
      unit: 'names a control plane in its environment, and another as its option',
      execStart: `${kitmanStart} --api-url ${apiUrl}\nEnvironment=KITMAN_API_URL=${otherApiUrl}`,
      removed: true
    }
  ])('of a Runner Kitman no longer has, in a unit that $unit: removed is $removed', ({ execStart, removed }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        yield* writeText(unitPath(home, 'runner-2'), unit(execStart))
        const { kitman } = setup([])
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'status'])

        expect(yield* fs.exists(unitPath(home, 'runner-2'))).toBe(!removed)
      })
    )
  )
})

describe('a systemd drop-in of a unit that starts a Runner Kitman no longer has', () => {
  it.live.each([
    {
      dropIn: 'runs another program instead',
      lines: ['ExecStart=', 'ExecStart=/usr/bin/ssh-agent -D'],
      removed: false
    },
    {
      dropIn: 'gives it a credential file',
      lines: ['Environment=KITMAN_RUNNER_CREDENTIAL_FILE=/etc/runner.json'],
      removed: false
    },
    { dropIn: 'sets something else', lines: ['MemoryMax=8G'], removed: true }
  ])('that $dropIn: removed is $removed', ({ lines, removed }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        const file = unitPath(home, 'runner-2')
        yield* writeText(file, unit(managedCommand(home, 'runner-2')))
        yield* makeDir(`${file}.d`, { recursive: true })
        yield* writeText(`${file}.d/override.conf`, ['[Service]', ...lines, ''].join('\n'))
        const { services, kitman } = setup([])
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'status'])

        expect(yield* fs.exists(file)).toBe(!removed)
        expect(changes(services.calls).length > 0).toBe(removed)
      })
    )
  )
})

describe('a unit that starts a Runner Kitman no longer has, by its file', () => {
  it.live('is left as it is when a drop-in of it cannot be read', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        const file = unitPath(home, 'runner-2')
        const dropIn = `${file}.d/override.conf`
        yield* writeText(file, unit(managedCommand(home, 'runner-2')))
        yield* makeDir(`${file}.d`, { recursive: true })
        yield* writeText(dropIn, '[Service]\nExecStart=\nExecStart=/usr/bin/ssh-agent -D\n')
        const { services, kitman } = setup([])

        yield* kitman(['runner', 'status']).pipe(withUnreadable(dropIn))

        expect(yield* readText(file)).toContain('kitman runner start')
        expect(changes(services.calls)).toEqual([])
      })
    )
  )

  it.live.each([{ action: 'status' }, { action: 'restart' }, { action: 'install' }, { action: 'remove' }])(
    'is left as it is by kitman runner $action while systemd has another program loaded under its name',
    ({ action }) =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* machine(home, ['runner-2'])
          const file = unitPath(home, 'runner-2')
          const other = `${home}/kitman-runner-runner-2.service`
          yield* writeText(file, unit(managedCommand(home, 'runner-2')))
          yield* writeText(other, unit('/usr/bin/ssh-agent -D'))
          const { services, kitman } = setup([])
          services.shown.set('kitman-runner-runner-2.service', `FragmentPath=${other}\n`)

          yield* Effect.ignore(kitman(['runner', action, '--runner', 'runner-2']))

          expect(yield* readText(file)).toContain('kitman runner start')
          expect(changes(services.calls)).toEqual([])
        })
      )
  )
})

describe('a unit that starts a Runner Kitman no longer has, by what systemd loaded', () => {
  const loadedName = 'kitman-runner-runner-2.service'

  it.live.each([
    {
      dropIn: 'in a directory with a space runs another program',
      name: 'my drop-ins/other.conf',
      text: '[Service]\nExecStart=\nExecStart=/usr/bin/ssh-agent -D\n',
      removed: false
    },
    { dropIn: 'is gone from disk', name: 'gone.conf', text: undefined, removed: false },
    { dropIn: 'sets something else', name: 'memory.conf', text: '[Service]\nMemoryMax=8G\n', removed: true }
  ])('with a drop-in from elsewhere that $dropIn: removed is $removed', ({ name, text, removed }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        const file = unitPath(home, 'runner-2')
        const dropIn = `${home}/${name}`
        yield* writeText(file, unit(managedCommand(home, 'runner-2')))
        yield* makeDir(`${home}/my drop-ins`, { recursive: true })

        if (text !== undefined) yield* writeText(dropIn, text)
        const { services, kitman } = setup([])
        services.shown.set(loadedName, `FragmentPath=${file}\nDropInPaths=${file}.d/50 own.conf ${dropIn}\n`)
        yield* makeDir(`${file}.d`, { recursive: true })
        yield* writeText(`${file}.d/50 own.conf`, '[Service]\nNice=5\n')
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'status'])

        expect(yield* fs.exists(file)).toBe(!removed)
        expect(changes(services.calls).length > 0).toBe(removed)
      })
    )
  )

  it.live.each([
    { setting: `Environment=KITMAN_API_URL=${otherApiUrl}`, option: true, removed: true },
    { setting: `Environment=KITMAN_API_URL=${otherApiUrl}`, option: false, removed: false },
    { setting: `Environment=LANG=C \\\n  KITMAN_API_URL=${otherApiUrl}`, option: false, removed: false },
    { setting: 'PassEnvironment=KITMAN_API_URL', option: true, removed: true },
    { setting: 'PassEnvironment=KITMAN_API_URL', option: false, removed: false },
    { setting: 'EnvironmentFile=/etc/runner.env', option: true, removed: true },
    { setting: 'EnvironmentFile=/etc/runner.env', option: false, removed: false },
    { setting: 'Environment=LANG=C', option: true, removed: true },
    { setting: 'Environment=LANG=C', option: false, removed: true },
    { setting: 'PassEnvironment=LANG', option: false, removed: true }
  ])(
    'with a drop-in from elsewhere that sets $setting, its command giving --api-url is $option: removed is $removed',
    ({ setting, option, removed }) =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* machine(home, [])
          const file = unitPath(home, 'runner-2')
          const dropIn = `${home}/service.d/all.conf`
          const command = `/usr/bin/kitman runner start runner-2${option ? ` --api-url ${apiUrl}` : ''}`
          yield* writeText(file, unit(command))
          yield* makeDir(`${home}/service.d`, { recursive: true })
          yield* writeText(dropIn, `[Service]\n${setting}\n`)
          const { services, kitman } = setup([])
          services.shown.set(loadedName, `FragmentPath=${file}\nDropInPaths=${dropIn}\n`)
          const fs = yield* FileSystem.FileSystem

          yield* kitman(['runner', 'status'])

          expect(yield* fs.exists(file)).toBe(!removed)
          expect(changes(services.calls).length > 0).toBe(removed)
        })
      )
  )

  it.live.each([{ action: 'status' }, { action: 'restart' }, { action: 'install' }, { action: 'remove' }])(
    'is left as it is by kitman runner $action while a service with no file runs under its name',
    ({ action }) =>
      cliTest(home =>
        Effect.gen(function* () {
          yield* machine(home, ['runner-2'])
          const file = unitPath(home, 'runner-2')
          yield* writeText(file, unit(managedCommand(home, 'runner-2')))
          const { services, kitman } = setup([])
          services.shown.set(loadedName, 'ActiveState=active\nFragmentPath=\nDropInPaths=\n')

          yield* Effect.ignore(kitman(['runner', action, '--runner', 'runner-2']))

          expect(yield* readText(file)).toContain('kitman runner start')
          expect(changes(services.calls)).toEqual([])
        })
      )
  )
})

describe('a unit whose command a systemd drop-in sets, for a Runner Kitman still has', () => {
  const nice = (home: string) => `/usr/bin/nice -n 5 ${managedCommand(home, 'runner-2')}`

  it.live.each([
    { runs: 'the managed kitman through a launcher', main: managedCommand, dropIn: nice },
    { runs: 'another kitman', main: managedCommand, dropIn: () => checkoutCommand('runner-2') },
    { runs: 'the managed kitman', main: () => checkoutCommand('runner-2'), dropIn: managedCommand }
  ])('is left as it is when the drop-in runs $runs', ({ main, dropIn }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-2'])
        const file = unitPath(home, 'runner-2')
        const definition = unit(main(home, 'runner-2'), '/opt/custom/bin')
        yield* writeText(file, definition)
        yield* makeDir(`${file}.d`, { recursive: true })
        yield* writeText(`${file}.d/override.conf`, `[Service]\nExecStart=\nExecStart=${dropIn(home, 'runner-2')}\n`)
        const { services, kitman } = setup([runner('runner-2', 'laptop')])

        yield* kitman(['runner', 'status'])

        expect(yield* readText(file)).toBe(definition)
        expect(changes(services.calls)).toEqual([])
        expect(yield* logged).not.toContain('Runner service: moved')
      })
    )
  )

  it.live('is still moved onto the managed kitman when the drop-in sets something else', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-2'])
        const file = unitPath(home, 'runner-2')
        yield* writeText(file, unit(checkoutCommand('runner-2')))
        yield* makeDir(`${file}.d`, { recursive: true })
        yield* writeText(`${file}.d/override.conf`, '[Service]\nMemoryMax=8G\n')
        const { kitman } = setup([runner('runner-2', 'laptop')])

        yield* kitman(['runner', 'status'])

        expect(yield* readText(file)).toContain(`${home}/.local/bin/kitman`)
        expect(yield* logged).toContain('Runner service: moved')
      })
    )
  )
})

describe('a launchd plist named for a Runner Kitman no longer has', () => {
  const kitmanStart = ['/usr/bin/kitman', 'runner', 'start', 'runner-2']

  it.live.each([
    {
      plist: 'names another executable as its Program',
      definition: plist(kitmanStart).replace('<dict>', '<dict><key>Program</key><string>/usr/bin/ssh-agent</string>'),
      removed: false
    },
    {
      plist: 'names kitman as its Program',
      definition: plist(['runner', ...kitmanStart.slice(1)]).replace(
        '<dict>',
        '<dict><key>Program</key><string>/usr/bin/kitman</string>'
      ),
      removed: true
    },
    {
      plist: 'starts the Runner only in a comment',
      definition: plist(['/usr/bin/ssh-agent', '-D']).replace('<dict>', `<dict><!-- ${plist(kitmanStart)} -->`),
      removed: false
    }
  ])('that $plist: removed is $removed', ({ definition, removed }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        const file = platforms[1].serviceFile(home, 'runner-2')
        yield* makeDir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
        yield* writeText(file, definition)
        const { kitman } = setup([], 'ok', 'darwin')
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'status'])

        expect(yield* fs.exists(file)).toBe(!removed)
      })
    )
  )
})

it.live('removes a launchd service that starts its Runner in a shell once Kitman no longer has the Runner', () =>
  cliTest(home =>
    Effect.gen(function* () {
      yield* machine(home, ['runner-2'])
      const file = platforms[1].serviceFile(home, 'runner-2')
      yield* makeDir(file.slice(0, file.lastIndexOf('/')), { recursive: true })
      yield* writeText(
        file,
        plist(['/bin/zsh', '-lc', '. &quot;$HOME/.env&quot; &amp;&amp; exec kitman runner start runner-2'])
      )
      const { kitman } = setup([], 'ok', 'darwin')
      const fs = yield* FileSystem.FileSystem

      yield* kitman(['runner', 'status'])

      expect(yield* fs.exists(file)).toBe(false)
    })
  )
)

describe('kitman runner remove beside a file of its service’s name that does not start it', () => {
  it.live.each([
    { credential: 'accepts', runners: () => [runner('runner-2', 'laptop')], signedIn: true },
    { credential: 'refuses', runners: () => [], signedIn: false }
  ])('leaves the file, and says so, when Kitman $credential its credential', ({ runners, signedIn }) =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, ['runner-2'])

        if (!signedIn) yield* writeAuthStore({ ...(yield* readAuthStore()), sessions: {} })
        const definition = unit('/opt/start-runner.sh')
        const file = unitPath(home, 'runner-2')
        yield* writeText(file, definition)
        const { services, kitman } = setup(runners())

        yield* kitman(['runner', 'remove', '--runner', 'runner-2'])

        expect(yield* readText(file)).toBe(definition)
        expect(services.calls).toEqual([])
        expect(yield* storedCredential('runner-2')).toBeUndefined()
        const output = yield* logged

        expect(output).toContain(`${file} is still installed`)
        expect(output).not.toMatch(/Removed Runner runner-2 from (Kitman and )?this machine[.\n]/u)
      })
    )
  )
})

describe('adopting the Runner services of several control planes', () => {
  it.live('asks the control plane a shell command names whether it still has the Runner', () =>
    cliTest(home =>
      Effect.gen(function* () {
        yield* machine(home, [])
        yield* writeText(
          unitPath(home, 'runner-2'),
          unit(`/bin/bash -lc 'exec kitman runner start runner-2 --api-url ${otherApiUrl}'`)
        )
        const { services, kitman } = setup([])
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'status'])

        expect(yield* fs.exists(unitPath(home, 'runner-2'))).toBe(true)
        expect(changes(services.calls)).toEqual([])
      })
    )
  )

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
