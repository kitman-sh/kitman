import * as BunServices from '@effect/platform-bun/BunServices'
import { expect, it } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { Engine, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { type EngineFiles, engineFilesIn } from '@kitman/agent-runtime/environment/engine-files'
import { engineAnswers } from '@kitman/agent-runtime/environment/engine-health'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { installEngineVersion } from '@kitman/agent-runtime/environment/engine-install'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { defaultEnvironmentImage, environmentImageArchive } from '@kitman/agent-runtime/environment/environment-image'
import { requestEngine } from '@kitman/agent-runtime/environment/engine-request'
import { type EnvironmentSize, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import {
  EngineUnderTest,
  engineSuite,
  readCommandOutput
} from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { kvmDevice, makeVmHost } from '@kitman/agent-runtime/kvm-host'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { CliError } from './errors'
import { engineUnit, freePort } from './runner-engine'

/** From a mirror of Docker Hub, which refuses many pulls. */
const images = {
  alpine: EnvironmentImage.make(
    'mirror.gcr.io/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
  ),
  docker: EnvironmentImage.make(
    'mirror.gcr.io/library/docker:28-dind@sha256:2a232a42256f70d78e3cc5d2b5d6b3276710a0de0596c145f627ecfae90282ac'
  )
}

const systemctl = (...args: readonly string[]) => runCommand('systemctl', ['--user', ...args])

/** Why this machine cannot start VMs from the Engine's service, if it cannot. */
const obstacle = await Effect.runPromise(
  Effect.gen(function* () {
    if (process.platform !== 'linux') return 'the Engine runs only on Linux'

    if (!unixSocketsAllowed) return 'this process may not open a Unix socket'

    const fs = yield* FileSystem.FileSystem
    const kvm = yield* Effect.option(Effect.scoped(fs.open('/dev/kvm', { flag: 'r+' })))

    if (Option.isNone(kvm)) return 'this user cannot open /dev/kvm'
    const manager = yield* Effect.option(systemctl('show', '--property=Version'))

    return Option.isNone(manager) ? 'there is no systemd user manager' : undefined
  }).pipe(Effect.provide(BunServices.layer))
)

/** Why this machine cannot build Kitman's Environment image, if it cannot. */
const buildObstacle =
  obstacle ??
  (await Effect.runPromise(
    runCommand('docker', ['info']).pipe(
      Effect.as(undefined),
      Effect.orElseSucceed(() => 'no Docker answers to build the image with'),
      Effect.provide(BunServices.layer)
    )
  ))

/** The pinned Engine run as the service `kitman runner engine install` writes, for these tests alone. */
const engineService = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  const cache = yield* Config.String('XDG_CACHE_HOME').pipe(
    Config.orElse(() => Config.map(Config.String('HOME'), home => `${home}/.cache`))
  )

  const runtime = yield* Config.String('XDG_RUNTIME_DIR')
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kenv-' })
  // The download is kept between runs; its machines and images are not.
  const files = { ...engineFilesIn(directory), versions: `${cache}/kitman-test-environments/versions` }
  const runnerId = `test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const unit = `kitman-engine-${runnerId}.service`
  // Units here are gone after a reboot, should the tests be killed before they remove it.
  const units = `${runtime}/systemd/user`

  yield* installEngineVersion(files)
  yield* fs.makeDirectory(files.images)
  yield* fs.makeDirectory(units, { recursive: true })

  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const port = yield* freePort(runnerId)
      yield* fs.writeFileString(
        `${units}/${unit}`,
        engineUnit({ runnerId, files, version: pinnedEngine.version, port })
      )
      yield* systemctl('daemon-reload')
      yield* systemctl('start', unit)
    }),
    () =>
      Effect.gen(function* () {
        yield* Effect.ignore(systemctl('stop', unit))
        // Its Environments outlive it; with none left, systemd refuses this.
        yield* Effect.ignore(systemctl('kill', '--signal=SIGKILL', unit))
        yield* Effect.ignore(fs.remove(`${units}/${unit}`, { force: true }))
        yield* Effect.ignore(systemctl('daemon-reload'))
      })
  )

  if (!(yield* engineAnswers(files.socket, pinnedEngine.version, '30 seconds')))
    return yield* new CliError({ message: `${unit} does not answer on ${files.socket}` })

  return { files, unit }
})

const Machine = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/** The process on this machine that is an Environment's VM. */
const machineProcess = (socket: string, environment: string) =>
  requestEngine(socket, { method: 'GET', path: `/api/v1/machines/${environment}` }).pipe(
    Effect.flatMap(({ body }) => Schema.decodeEffect(Machine)(body.toString('utf8'))),
    Effect.map(({ pid }) => pid)
  )

/** Where the Engine under test has its files, for what its own interface does not give. */
class EngineFilesUnderTest extends Context.Service<EngineFilesUnderTest, EngineFiles>()('EngineFilesUnderTest') {}

const realEngine = Layer.unwrap(
  Effect.gen(function* () {
    const services = yield* Effect.context<BunServices.BunServices>()
    const { files, unit } = yield* engineService

    return Layer.mergeAll(
      engineLayer(files.socket),
      Layer.succeed(EngineFilesUnderTest, files),
      Layer.succeed(EngineUnderTest, {
        image: images.alpine,
        restart: Effect.asVoid(systemctl('restart', unit)).pipe(Effect.orDie, Effect.provide(services)),
        kill: environment =>
          machineProcess(files.socket, environment).pipe(
            Effect.map(pid => void process.kill(pid, 'SIGKILL')),
            Effect.orDie
          )
      })
    )
  })
).pipe(Layer.provide(BunServices.layer))

/** Waits for the image's own Docker, makes an image from files the Environment has, and runs it on Docker's network. */
const dockerRun = `i=0
until docker info >/dev/null 2>&1; do i=$((i + 1)); [ $i -lt 60 ] || exit 9; sleep 1; done
tar -C / -c bin/busybox lib | docker import - local >/dev/null
docker run --rm local /bin/busybox sh -c 'echo hello from $(/bin/busybox hostname -i | /bin/busybox cut -d. -f1)'`

/** Fills a buffer of 1 GiB over and over, which keeps one core busy, for 10 seconds. */
const takesOneGibAndOneCore = ['timeout', '10', 'dd', 'if=/dev/zero', 'of=/dev/null', 'bs=1G', 'count=1000000'] as const

const required = Effect.runSync(Config.option(Config.String('KITMAN_TEST_ENVIRONMENTS'))).pipe(
  Option.contains('required')
)

/** Runs a container from files the Environment has, as it reaches no registry. */
const containerRun = `tar -chC / $(ldd /bin/sh | grep -o '/[^ ]*') bin/sh 2>/dev/null | docker import - local >/dev/null
docker run --rm local /bin/sh -c 'echo hello'`

/** What mise finds a checkout to name, of tools it could not have fetched. */
const versionFiles = `mkdir -p /tmp/checkout && cd /tmp/checkout
echo 26.15.1 >.nvmrc
echo 3.14.11 >.python-version
echo 1.5.0 >.bun-version
printf '[tools]\\njq = "1.8.2"\\n' >mise.toml
MISE_OFFLINE=1 mise ls --current --no-header | awk '{ print $1, $2 }'`

it.runIf(required)('can start VMs on this machine, and build the image they boot', () => {
  expect(obstacle).toBeUndefined()
  expect(buildObstacle).toBeUndefined()
})

engineSuite('the Engine as its service, with real VMs', realEngine, {
  skip: obstacle !== undefined,
  more: it => {
    it.effect('passes the check of a machine for VMs', () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const host = makeVmHost(yield* kvmDevice)

        expect(yield* host.check({ usesVm: true, runnerId: 'runner-check', engine, engineFix: '' })).toBeUndefined()
        expect(yield* engine.list({ runnerId: 'runner-check' })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      "boots Kitman's own image, built here, with Docker, Git LFS and mise ready for a normal user",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(buildObstacle !== undefined, buildObstacle)

          const engine = yield* Engine
          const files = yield* EngineFilesUnderTest

          yield* runCommand(
            `${import.meta.dirname}/../../../scripts/platform-images.sh`,
            ['archive', environmentImageArchive(files)],
            { timeout: '10 minutes' }
          )

          const { id } = yield* Effect.acquireRelease(
            engine.create({
              runnerId: 'runner-1',
              work: { kind: 'other' },
              image: yield* defaultEnvironmentImage(files),
              cpus: 2,
              memory: GiB.make(2)
            }),
            environment => Effect.orDie(engine.remove(environment.id))
          )

          const shell = (script: string) =>
            Effect.flatMap(engine.run(id, { command: ['sh', '-c', script] }), command => readCommandOutput(command))

          const succeeds = { exit: { exitCode: 0 } }

          yield* engine.start(id)

          expect(yield* shell('docker info >/dev/null 2>&1 && id -un')).toMatchObject({
            output: 'kitman\n',
            ...succeeds
          })
          expect(yield* shell(containerRun)).toMatchObject({ output: 'hello\n', ...succeeds })
          expect(yield* shell('git lfs version')).toMatchObject({
            output: expect.stringMatching(/^git-lfs\/\d/u),
            ...succeeds
          })
          expect(yield* shell('mise --version')).toMatchObject({
            output: expect.stringMatching(/^\d+\.\d+\.\d+ linux-/u),
            ...succeeds
          })
          expect(yield* shell('docker buildx version && docker compose version')).toMatchObject(succeeds)
          expect(yield* shell(versionFiles)).toMatchObject({
            output: 'bun 1.5.0\njq 1.8.2\nnode 26.15.1\npython 3.14.11\n',
            ...succeeds
          })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect('measures the memory and processor time a program in an Environment uses', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sizes-' })
        const runnerId = 'runner-measured'
        const reported: EnvironmentSize[] = []

        const engine = Context.get(
          yield* Layer.build(
            measuredEngine({ runnerId, file: `${directory}/sizes.json` }).pipe(
              Layer.provide(Layer.succeed(SizeReports, { report: size => Effect.sync(() => void reported.push(size)) }))
            )
          ),
          Engine
        )

        const { id } = yield* Effect.acquireRelease(
          engine.create({
            runnerId,
            work: { kind: 'program', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
            image: images.alpine,
            cpus: 2,
            memory: GiB.make(2)
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(id)
        const command = yield* engine.run(id, { command: takesOneGibAndOneCore, name: 'busy' })
        yield* readCommandOutput(command).pipe(Effect.provideService(Engine, engine))
        yield* engine.remove(id)

        yield* Effect.sync(() => reported.length).pipe(
          Effect.repeat({ until: count => count === 2, schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('20 seconds')
        )

        const [program, whole] = reported

        for (const size of [program, whole]) {
          expect(size?.partial).toBe(false)
          expect(size?.peakMemoryMib).toBeGreaterThan(1024 * 0.8)
          expect(size?.peakMemoryMib).toBeLessThan(1024 * 1.2)
          expect(size?.cpuMillis).toBeGreaterThan(10_000 * 0.8)
          expect(size?.cpuMillis).toBeLessThan(10_000 * 1.2)
        }

        expect(program).toMatchObject({ name: 'busy', environment: id })
        expect(whole).toMatchObject({ environment: id, work: { kind: 'program', workUnitId: 'unit-1' } })
        expect(whole).not.toHaveProperty('name')
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect('runs `docker run` inside an Environment', () =>
      Effect.gen(function* () {
        const engine = yield* Engine

        const { id } = yield* Effect.acquireRelease(
          engine.create({
            runnerId: 'runner-1',
            work: { kind: 'other' },
            image: images.docker,
            cpus: 2,
            memory: GiB.make(2)
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(id)
        const command = yield* engine.run(id, { command: ['sh', '-c', dockerRun] })

        expect(yield* readCommandOutput(command)).toMatchObject({
          output: 'hello from 172\n',
          exit: { exitCode: 0 }
        })
      })
    )
  }
})
