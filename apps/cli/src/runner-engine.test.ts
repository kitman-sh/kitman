import { describe, expect, it } from '@effect/vitest'
import { CommandFailed, runCommand } from '@kitman/agent-runtime/command'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { askEngine as health } from '@kitman/agent-runtime/environment/engine-health'
import { EngineRelease, type EngineReleaseValue, pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import { RunnerProblemReport } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own, for the real fetch to download from
import { createServer } from 'node:http'
import { type AddressInfo, createServer as createTcpServer, type Server as TcpServer } from 'node:net'
import { runEffect } from './commands'
import { ServiceManager } from './init'
import { RunnerEgressProblem } from './runner-egress'
import { openMeasuredEngine } from './runner-engine'
import { makeProcessServiceManager } from './process-service-manager.test-support'
import { cliTest, exists, failureMessage, logged, makeDir, readText, withFetch, writeText } from './test-support'

const apiUrl = 'https://api.kitman.test'

/** New in each run: an Engine's port comes from its Runner's id, and other runs of these tests share this machine's ports. */
const run = `r${SecureRandom.uuidV4Unsafe().slice(0, 5)}`

const runner1 = `${run}-1`

const runner2 = `${run}-2`

const runnerUnit = `kitman-runner-${runner1}.service`

const engineUnit = `kitman-engine-${runner1}.service`

const egressUnit = `kitman-egress-${runner1}.service`

const egressDirectory = (home: string) => `${home}/.kitman/runner/data/egress/${runner1}`

const egressSocket = (home: string) => `${egressDirectory(home)}/control.sock`

const egressPort = (unit: string) => Number(/--port (\d+)/u.exec(unit)?.[1])

const unitPath = (home: string, unit: string) => `${home}/.config/systemd/user/${unit}`

const engineDirectory = (home: string, runnerId = runner1) => `${home}/.kitman/runner/data/engines/${runnerId}`

const socketPath = (home: string, runnerId?: string) => `${engineDirectory(home, runnerId)}/engine.sock`

/** Stands in for smolvm: answers `/health` on the socket `--listen` names, and holds its loopback port as smolvm does, over a socket file a killed one left. */
const engineProgram = (version: string) => `
import { rmSync } from 'node:fs'
import { createServer } from 'node:http'
const option = name => process.argv[process.argv.indexOf(name) + 1]
createServer(() => {}).listen(Number(option('--guest-rollout-port')), '127.0.0.1')
const socket = option('--listen').replace('unix://', '')
rmSync(socket, { force: true })
createServer((request, response) => {
  response.setHeader('content-type', 'application/json')
  response.end(JSON.stringify({ status: 'ok', version: '${version}', pid: process.pid }))
}).listen(socket)
process.on('SIGTERM', () => process.exit(0))
`

/** A release archive laid out as smolvm's own, one directory holding the `smolvm` launcher. */
const archiveOf = (directory: string, version: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const name = `smolvm-${version}-linux`

    yield* makeDir(`${directory}/${name}`, { recursive: true })
    yield* writeText(`${directory}/${name}/engine.mjs`, engineProgram(version))
    yield* writeText(
      `${directory}/${name}/smolvm`,
      `#!/bin/sh\nexec '${process.execPath}' "${'$'}{0%/*}/engine.mjs" "$@"\n`,
      { mode: 0o755 }
    )

    yield* runCommand('tar', ['-czf', `${directory}/${name}.tar.gz`, '-C', directory, name])

    return yield* fs.readFile(`${directory}/${name}.tar.gz`)
  })

/** Serves `archive` on this machine's loopback, counting its downloads. */
const archiveServer = (archive: Uint8Array) =>
  Effect.acquireRelease(
    Effect.callback<{ readonly url: string; readonly downloads: () => number; readonly close: () => void }>(resume => {
      let downloads = 0

      const server = createServer((_, response) => {
        downloads += 1
        response.end(archive)
      })

      server.listen(0, '127.0.0.1', () => {
        // SAFETY: a server listening on TCP has an AddressInfo.
        const { port } = server.address() as AddressInfo

        resume(
          Effect.succeed({
            url: `http://127.0.0.1:${port}/smolvm.tar.gz`,
            downloads: () => downloads,
            close: () => server.close()
          })
        )
      })
    }),
    server => Effect.sync(server.close)
  )

const sha256 = (bytes: Uint8Array) => digestSha256(bytes, 'hex')

/** This machine with `runnerIds` running as services, and a release server holding `archive`, pinned at `sha256`. */
const setup = (home: string, options: { readonly runnerIds?: readonly string[]; readonly changed?: boolean } = {}) =>
  Effect.gen(function* () {
    const archive = yield* archiveOf(`${home}/release`, pinnedEngine.version)
    const served = options.changed === true ? new Uint8Array([...archive, 0]) : archive
    const server = yield* archiveServer(served)
    const services = yield* makeProcessServiceManager(home)
    const pinned = { url: server.url, sha256: sha256(archive) }

    const release: EngineReleaseValue = { version: pinnedEngine.version, archives: { x64: pinned, arm64: pinned } }

    yield* makeDir(`${home}/bin`, { recursive: true })
    yield* writeText(`${home}/bin/kitman`, '#!/bin/sh\nexec sleep 600\n', { mode: 0o755 })
    yield* makeDir(`${home}/.config/systemd/user`, { recursive: true })

    for (const runnerId of options.runnerIds ?? [runner1]) {
      const unit = `kitman-runner-${runnerId}.service`
      yield* writeText(
        unitPath(home, unit),
        `[Unit]\nDescription=Kitman Runner\n\n[Service]\nExecStart=${home}/bin/kitman runner start --runner ${runnerId}\n`
      )
      yield* services.manager.run('systemctl', ['--user', 'restart', unit])
    }

    services.calls.length = 0

    const kitman = (args: readonly string[], manager: typeof ServiceManager.Service = services.manager) =>
      runEffect([...args, '--api-url', apiUrl]).pipe(
        withFetch(globalThis.fetch),
        Effect.provideService(ServiceManager, manager),
        Effect.provideService(EngineRelease, release)
      )

    return { services, server, served, archive, release, kitman }
  })

/** Another program on this machine's loopback `port`, until the scope closes. */
const holdPort = (port: number) =>
  Effect.acquireRelease(
    Effect.callback<TcpServer>(resume => {
      const server = createTcpServer()
      server.listen(port, '127.0.0.1', () => resume(Effect.succeed(server)))
    }),
    server => Effect.sync(() => server.close())
  )

/** Every file under `directory` with when it last changed. */
const filesUnder = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files = yield* fs.readDirectory(directory, { recursive: true })

    return yield* Effect.forEach(files.toSorted(), file =>
      Effect.map(fs.stat(`${directory}/${file}`), stat => [file, stat.ino, stat.mtime, stat.mode] as const)
    )
  })

describe.skipIf(!unixSocketsAllowed)('kitman runner engine install', () => {
  it.live(
    "installs the pinned Engine and runs it as its own service, answering on a socket only the Runner's user can open",
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const { services, kitman } = yield* setup(home)
          const fs = yield* FileSystem.FileSystem

          yield* kitman(['runner', 'engine', 'install'])

          const unit = yield* readText(unitPath(home, engineUnit))

          expect(unit).toContain(`Slice=kitman\\x2drunner\\x2d${run}\\x2d1.slice\n`)
          expect(unit).toContain(
            `ExecStart=${engineDirectory(home)}/versions/1.45.0/smolvm serve --state-dir ${engineDirectory(home)}/state start --listen unix://${socketPath(home)} `
          )
          expect(unit).toContain(` --local-image-dir ${engineDirectory(home)}/images\n`)
          expect(yield* exists(`${engineDirectory(home)}/images`)).toBe(true)
          expect(unit).toContain('Restart=on-failure\n')
          expect(unit).toContain('LimitNOFILE=524288\n')
          // Environments outlive a restart of the Engine.
          expect(unit).toContain('KillMode=process\n')
          expect(unit).toContain('Delegate=yes\n')
          expect(unit).not.toContain('kitman-runner-')
          expect(services.enabled.has(engineUnit)).toBe(true)
          expect(services.pid(engineUnit)).toBeDefined()
          expect(yield* health(socketPath(home))).toEqual({ version: '1.45.0' })
          expect((yield* fs.stat(engineDirectory(home))).mode & 0o777).toBe(0o700)
          expect((yield* fs.stat(socketPath(home))).mode & 0o077).toBe(0)
          expect(yield* fs.readDirectory(`${engineDirectory(home)}/versions`)).toEqual(['1.45.0'])
          expect(yield* logged).toContain(runner1)
        })
      )
  )

  it.live("keeps the Engine's process when the Runner's service restarts", () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        yield* kitman(['runner', 'engine', 'install'])
        const engine = services.pid(engineUnit)
        const runner = services.pid(runnerUnit)

        yield* kitman(['runner', 'restart'])

        expect(services.pid(runnerUnit)).not.toBe(runner)
        expect(engine).toBeDefined()
        expect(services.pid(engineUnit)).toBe(engine)
        expect(yield* health(socketPath(home))).toEqual({ version: '1.45.0' })
      })
    )
  )

  it.live('run again, changes no file, downloads nothing and restarts nothing', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, server, kitman } = yield* setup(home)
        yield* kitman(['runner', 'engine', 'install'])
        const engine = services.pid(engineUnit)
        const files = [yield* filesUnder(`${home}/.kitman`), yield* filesUnder(`${home}/.config`)]
        services.calls.length = 0

        yield* kitman(['runner', 'engine', 'install', '--runner', runner1])

        expect([yield* filesUnder(`${home}/.kitman`), yield* filesUnder(`${home}/.config`)]).toEqual(files)
        expect(server.downloads()).toBe(1)
        expect(services.pid(engineUnit)).toBe(engine)
        expect(services.calls.filter(call => !call.startsWith('systemctl --user show'))).toEqual([])
        expect(yield* logged).toContain('already')
      })
    )
  )

  it.live('starts an installed Engine that stopped, without downloading it again', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, server, kitman } = yield* setup(home)
        yield* kitman(['runner', 'engine', 'install'])
        const unit = yield* readText(unitPath(home, engineUnit))
        yield* services.manager.run('systemctl', ['--user', 'stop', engineUnit])

        yield* kitman(['runner', 'engine', 'install'])

        expect(server.downloads()).toBe(1)
        expect(yield* readText(unitPath(home, engineUnit))).toBe(unit)
        expect(yield* health(socketPath(home))).toEqual({ version: '1.45.0' })
      })
    )
  )

  it.live('unpacks beside earlier versions', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { kitman } = yield* setup(home)
        const fs = yield* FileSystem.FileSystem
        yield* makeDir(`${engineDirectory(home)}/versions/1.44.3`, { recursive: true })

        yield* kitman(['runner', 'engine', 'install'])

        expect((yield* fs.readDirectory(`${engineDirectory(home)}/versions`)).toSorted()).toEqual(['1.44.3', '1.45.0'])
      })
    )
  )

  it.live('gives each Runner on this machine an Engine of its own', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home, { runnerIds: [runner1, runner2] })
        yield* kitman(['runner', 'engine', 'install', '--runner', runner1])
        yield* kitman(['runner', 'engine', 'install', '--runner', runner2])

        const portOf = (unit: string) => /--guest-rollout-port (\d+)/u.exec(unit)?.[1]

        expect(portOf(yield* readText(unitPath(home, engineUnit)))).not.toBe(
          portOf(yield* readText(unitPath(home, `kitman-engine-${runner2}.service`)))
        )

        yield* kitman(['runner', 'engine', 'remove', '--runner', runner1])

        expect(services.pid(`kitman-engine-${runner2}.service`)).toBeDefined()
        expect(yield* health(socketPath(home, runner2))).toEqual({ version: '1.45.0' })
      })
    )
  )

  it.live('avoids a loopback port another program holds', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        yield* kitman(['runner', 'engine', 'install'])
        yield* services.manager.run('systemctl', ['--user', 'stop', engineUnit])
        const port = Number(/--guest-rollout-port (\d+)/u.exec(yield* readText(unitPath(home, engineUnit)))?.[1])

        yield* holdPort(port)

        yield* kitman(['runner', 'engine', 'install'])

        expect(yield* readText(unitPath(home, engineUnit))).not.toContain(`--guest-rollout-port ${port} `)
        expect(yield* health(socketPath(home))).toEqual({ version: '1.45.0' })
      })
    )
  )
})

describe.skipIf(!unixSocketsAllowed)('kitman runner engine install, for Egress', () => {
  it.live("runs Egress as its own service, which a restart of the Runner's leaves alone", () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        const fs = yield* FileSystem.FileSystem

        yield* kitman(['runner', 'engine', 'install'])

        const unit = yield* readText(unitPath(home, egressUnit))
        const pid = services.pid(egressUnit)
        const { address } = yield* egressControl(egressSocket(home)).binding

        expect(unit).toContain(`Slice=kitman\\x2drunner\\x2d${run}\\x2d1.slice\n`)
        expect(unit).toContain(` egress serve --runner ${runner1} --port `)
        expect(unit).toContain('Restart=always\n')
        expect(unit).toContain('SuccessExitStatus=130\n')
        expect(unit).not.toContain('kitman-runner-')
        expect(unit).not.toContain('kitman-engine-')
        expect(services.enabled.has(egressUnit)).toBe(true)
        expect(address).toBe(`127.0.0.1:${egressPort(unit)}`)
        expect((yield* fs.stat(egressDirectory(home))).mode & 0o777).toBe(0o700)

        yield* kitman(['runner', 'restart'])

        expect(pid).toBeDefined()
        expect(services.pid(egressUnit)).toBe(pid)
      })
    )
  )

  it.live('runs it from a copy of the kitman it was installed with, which it keeps', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        const fs = yield* FileSystem.FileSystem
        const compiled = `${home}/bin/compiled-kitman`
        const serving = `#!/bin/sh\nexec '${process.execPath}' '${import.meta.dirname}/index.ts' "$@"\n`
        yield* writeText(compiled, serving, { mode: 0o755 })

        const install = kitman(['runner', 'engine', 'install']).pipe(Effect.provideService(KitmanProgram, compiled))

        yield* install
        const [version = ''] = yield* fs.readDirectory(`${egressDirectory(home)}/versions`)
        const copy = `${egressDirectory(home)}/versions/${version}/kitman`
        const unit = yield* readText(unitPath(home, egressUnit))

        expect(unit).toContain(`ExecStart=${copy} egress serve `)

        yield* writeText(compiled, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
        yield* services.manager.run('systemctl', ['--user', 'stop', egressUnit])
        yield* install

        expect(yield* readText(copy)).toBe(serving)
        expect(yield* readText(unitPath(home, egressUnit))).toBe(unit)
        yield* egressControl(egressSocket(home)).binding
      })
    )
  )

  it.live('keeps its token over a stop, and makes a new one with a new port', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        const { binding } = egressControl(egressSocket(home))
        const stop = services.manager.run('systemctl', ['--user', 'stop', egressUnit])
        yield* kitman(['runner', 'engine', 'install'])
        const first = yield* binding

        yield* stop
        yield* kitman(['runner', 'engine', 'install'])
        expect(yield* binding).toEqual(first)

        yield* stop
        yield* holdPort(egressPort(yield* readText(unitPath(home, egressUnit))))
        yield* kitman(['runner', 'engine', 'install'])
        const moved = yield* binding

        expect(moved.address).not.toBe(first.address)
        expect(moved.token).not.toBe(first.token)
      })
    )
  )

  it.live('is reported as egress_down while it is stopped, until the command of its fix starts it', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        const problem = Effect.flatMap(RunnerEgressProblem, look => look(runner1, '10 seconds'))
        const soon = Effect.flatMap(RunnerEgressProblem, look => look(runner1, '200 millis'))

        expect(yield* soon).toMatchObject({
          code: 'egress_down',
          fix: expect.stringContaining(`kitman runner engine install --runner ${runner1}`)
        })

        yield* kitman(['runner', 'engine', 'install'])
        expect(yield* problem).toBeUndefined()

        yield* services.manager.run('systemctl', ['--user', 'stop', egressUnit])
        const down = yield* soon

        expect(down?.code).toBe('egress_down')
        expect(Schema.is(RunnerProblemReport)(down)).toBe(true)

        const [, command = '', ...args] = /`(systemctl) ([^`]*)`/u.exec(down?.fix ?? '') ?? []
        expect(args).toEqual([`--user restart ${egressUnit}`])
        yield* services.manager.run(
          command,
          args.flatMap(arg => arg.split(' '))
        )

        expect(yield* problem).toBeUndefined()
      })
    )
  )

  it.live('is installed when a Runner starts whose Engine an earlier kitman installed without one', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        const fs = yield* FileSystem.FileSystem
        yield* kitman(['runner', 'engine', 'install'])
        yield* services.manager.run('systemctl', ['--user', 'stop', egressUnit])
        yield* fs.remove(unitPath(home, egressUnit))
        yield* fs.remove(egressDirectory(home), { recursive: true })
        yield* services.manager.run('systemctl', ['--user', 'daemon-reload'])

        const opened = openMeasuredEngine(runner1, () => Effect.void).pipe(
          Effect.provideService(ServiceManager, services.manager)
        )

        expect(yield* opened).toBeDefined()
        yield* egressControl(egressSocket(home)).binding

        yield* services.manager.run('systemctl', ['--user', 'stop', egressUnit])
        yield* opened
        // Someone stopped that one.
        expect(services.pid(egressUnit)).toBeUndefined()
      })
    )
  )

  it.live('shows it in the status, and removes it with the Engine', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        yield* kitman(['runner', 'engine', 'install'])
        yield* kitman(['runner', 'engine', 'status'])

        expect(yield* logged).toContain(`socket: ${egressSocket(home)} (answers)`)

        yield* kitman(['runner', 'engine', 'remove'])

        expect(services.pid(egressUnit)).toBeUndefined()
        expect(services.enabled.has(egressUnit)).toBe(false)
        expect(yield* exists(unitPath(home, egressUnit))).toBe(false)
        expect(yield* exists(egressDirectory(home))).toBe(false)
      })
    )
  )
})

describe.skipIf(!unixSocketsAllowed)('kitman runner engine status', () => {
  it.live('shows the version, the service and whether the socket answers', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)

        yield* kitman(['runner', 'engine', 'status'])
        expect(yield* logged).toContain(`No Engine is installed for Runner ${runner1}`)

        yield* kitman(['runner', 'engine', 'install'])
        yield* kitman(['runner', 'engine', 'status'])

        const running = yield* logged

        expect(running).toContain('smolvm: 1.45.0')
        expect(running).toContain('service: systemd: active')
        expect(running).toContain('Environment image: This kitman is of no release')
        expect(running).toContain(`${engineDirectory(home)}/images/environment.tar`)
        expect(running).toContain(`socket: ${socketPath(home)} (answers)`)

        const released = `ghcr.io/kitman-sh/environment@sha256:${'a'.repeat(64)}`

        yield* services.manager.run('systemctl', ['--user', 'stop', engineUnit])
        yield* kitman(['runner', 'engine', 'status']).pipe(Effect.provideService(EnvironmentImageRelease, released))

        const stopped = yield* logged

        expect(stopped).toContain('(does not answer)')
        expect(stopped).toContain(`Environment image: ${released}`)
      })
    )
  )
})

describe.skipIf(!unixSocketsAllowed)('kitman runner engine remove', () => {
  it.live('removes the unit, the socket and every version, and leaves the Runner', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        yield* kitman(['runner', 'engine', 'install'])
        yield* makeDir(`${engineDirectory(home)}/versions/1.44.3`, { recursive: true })
        const runner = services.pid(runnerUnit)

        yield* kitman(['runner', 'engine', 'remove'])

        expect(yield* exists(unitPath(home, engineUnit))).toBe(false)
        expect(yield* exists(socketPath(home))).toBe(false)
        expect(yield* exists(`${engineDirectory(home)}/versions`)).toBe(false)
        expect(yield* exists(engineDirectory(home))).toBe(false)
        expect(services.pid(engineUnit)).toBeUndefined()
        expect(services.enabled.has(engineUnit)).toBe(false)
        // Environments the stopped Engine left behind.
        expect(services.calls).toContain(`systemctl --user kill --signal=SIGKILL ${engineUnit}`)
        expect(services.pid(runnerUnit)).toBe(runner)

        yield* kitman(['runner', 'engine', 'remove'])
        expect(yield* logged).toContain(`No Engine is installed for Runner ${runner1}`)
      })
    )
  )

  it.live('removes the Engine of a Runner whose service is gone', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { kitman } = yield* setup(home)
        const fs = yield* FileSystem.FileSystem
        yield* kitman(['runner', 'engine', 'install'])
        yield* fs.remove(unitPath(home, runnerUnit))

        yield* kitman(['runner', 'engine', 'remove', '--runner', runner1])

        expect(yield* exists(unitPath(home, engineUnit))).toBe(false)
        expect(yield* exists(engineDirectory(home))).toBe(false)
      })
    )
  )

  it.live('keeps every file when the service does not stop', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        yield* kitman(['runner', 'engine', 'install'])

        const message = yield* failureMessage(
          kitman(['runner', 'engine', 'remove'], {
            ...services.manager,
            run: (command, args) =>
              args.includes('stop')
                ? Effect.fail(new CommandFailed({ command: 'systemctl', reason: 'stop timed out' }))
                : services.manager.run(command, args)
          })
        )

        expect(message).toContain('stop timed out')
        expect(yield* exists(unitPath(home, engineUnit))).toBe(true)
        expect(yield* health(socketPath(home))).toEqual({ version: '1.45.0' })
      })
    )
  )
})

describe('kitman runner engine, refused', () => {
  it.live('installs nothing from a changed archive, and names the expected and the found hash', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, archive, served, kitman } = yield* setup(home, { changed: true })

        const message = yield* failureMessage(kitman(['runner', 'engine', 'install']))

        expect(message).toContain(sha256(archive))
        expect(message).toContain(sha256(served))
        expect(yield* exists(engineDirectory(home))).toBe(false)
        expect(yield* exists(unitPath(home, engineUnit))).toBe(false)
        expect(services.pid(engineUnit)).toBeUndefined()
      })
    )
  )

  it.live('without a systemd user manager says so and changes nothing', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { server, services, kitman } = yield* setup(home)

        const message = yield* failureMessage(
          kitman(['runner', 'engine', 'install'], {
            ...services.manager,
            run: () =>
              Effect.fail(new CommandFailed({ command: 'systemctl', reason: 'Failed to connect to user scope bus' }))
          })
        )

        expect(message).toContain('no systemd user manager')
        expect(message).toContain('Failed to connect to user scope bus')
        expect(server.downloads()).toBe(0)
        expect(yield* exists(`${home}/.kitman`)).toBe(false)
        expect(yield* exists(unitPath(home, engineUnit))).toBe(false)
      })
    )
  )

  it.live('refuses a machine that is not Linux', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { services, kitman } = yield* setup(home)
        yield* makeDir(`${home}/Library/LaunchAgents`, { recursive: true })
        yield* writeText(
          `${home}/Library/LaunchAgents/dev.kitman.kitman-runner-${runner1}.plist`,
          `<key>ProgramArguments</key><array><string>kitman</string><string>runner</string><string>start</string><string>${runner1}</string></array>`
        )

        expect(
          yield* failureMessage(kitman(['runner', 'engine', 'install'], { ...services.manager, platform: 'darwin' }))
        ).toContain('only on Linux')
      })
    )
  )

  it.live('names the actions it takes when given another', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const { kitman } = yield* setup(home)

        expect(yield* failureMessage(kitman(['runner', 'engine', 'upgrade']))).toContain('install, status or remove')
      })
    )
  )
})
