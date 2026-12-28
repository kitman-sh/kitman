import * as BunServices from '@effect/platform-bun/BunServices'
import { runCommand } from '@kitman/agent-runtime/command'
import { Engine, EnvironmentImage, GiB, type EnvironmentSpec } from '@kitman/agent-runtime/environment/engine'
import type { EngineFiles } from '@kitman/agent-runtime/environment/engine-files'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { defaultEnvironmentImage, environmentImageArchive } from '@kitman/agent-runtime/environment/environment-image'
import {
  EngineUnderTest,
  type EngineTests,
  readCommandOutput,
  testsOnEngine
} from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { inject } from 'vitest'
import { egressDecider } from './egress-decider.test-support'
import { egressService, engineService, systemctl } from './engine-service.test-support'
import { type EgressBinding, mediatedMachines } from './mediated-machines.test-support'

/** From a mirror of Docker Hub, which refuses many pulls. */
export const images = {
  alpine: EnvironmentImage.make(
    'mirror.gcr.io/library/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f'
  ),
  /** The linux/arm64 image of `alpine`. */
  alpineArm64: EnvironmentImage.make(
    'mirror.gcr.io/library/alpine:3.22@sha256:e233f2058b0628266762f745a2c17e623b418e0090f47d223909d1f9a7d4367e'
  ),
  docker: EnvironmentImage.make(
    'mirror.gcr.io/library/docker:28-dind@sha256:2a232a42256f70d78e3cc5d2b5d6b3276710a0de0596c145f627ecfae90282ac'
  ),
  /** Runs as a normal user, and has the Java of its agent and git. */
  jenkinsAgent: EnvironmentImage.make(
    'mirror.gcr.io/jenkins/inbound-agent@sha256:f049411749dda6fe6fb4693458f9da6fadc8dd54f9fd52afa687db28b14fe322'
  ),
  /** Runs as root, and has a CA store but no git. */
  curl: EnvironmentImage.make(
    'mirror.gcr.io/library/buildpack-deps:stable-curl@sha256:913983eb93286eb9744814b63737c6015887fa8af1ecbb06bdc4affa47501dd9'
  ),
  /** `curl` with git. */
  git: EnvironmentImage.make(
    'mirror.gcr.io/library/buildpack-deps:stable-scm@sha256:89616a31658cb4824ce7265ae639c9240d91662ac28a88538e644b5ae277e02f'
  ),
  /** Registers QEMU for other architectures; the one .github/workflows/images.yml builds with. */
  binfmt: EnvironmentImage.make(
    'mirror.gcr.io/tonistiigi/binfmt@sha256:400a4873b838d1b89194d982c45e5fb3cda4593fbfd7e08a02e76b03b21166f0'
  )
}

export const obstacle = await Effect.runPromise(environmentObstacle().pipe(Effect.provide(BunServices.layer)))

/** Why this machine cannot build or save an image, if it cannot. */
export const dockerObstacle =
  obstacle ??
  (await Effect.runPromise(
    runCommand('docker', ['info']).pipe(
      Effect.as(undefined),
      Effect.orElseSucceed(() => 'no Docker answers to make the image with'),
      Effect.provide(BunServices.layer)
    )
  ))

/** smolvm's own API on the Engine under test. */
export class Machines extends Context.Service<Machines, ReturnType<typeof mediatedMachines>>()('Machines') {}

/** Where the Engine under test has its files, for what its own interface does not give. */
export class EngineFilesUnderTest extends Context.Service<EngineFilesUnderTest, EngineFiles>()(
  'EngineFilesUnderTest'
) {}

/** The Egress beside the Engine under test, and the Runner both belong to. */
export class EgressUnderTest extends Context.Service<
  EgressUnderTest,
  Pick<Effect.Success<ReturnType<typeof egressService>>, 'files'> & {
    readonly runnerId: string
    readonly log: Effect.Effect<string>
    readonly stop: Effect.Effect<void>
    readonly start: Effect.Effect<void>
  }
>()('EgressUnderTest') {}

export const realEngine = Layer.unwrap(
  Effect.gen(function* () {
    const services = yield* Effect.context<BunServices.BunServices>()
    const { files, unit, runnerId } = yield* engineService()
    const egressUnderTest = yield* egressService(runnerId)
    const machines = mediatedMachines(files.socket)

    return Layer.mergeAll(
      engineLayer(files.socket, egressUnderTest.control),
      Layer.succeed(EgressUnderTest, {
        files: egressUnderTest.files,
        runnerId,
        log: egressUnderTest.log.pipe(Effect.orDie, Effect.provide(services)),
        stop: egressUnderTest.stop.pipe(Effect.orDie, Effect.provide(services)),
        start: egressUnderTest.start.pipe(Effect.orDie, Effect.provide(services))
      }),
      Layer.succeed(Machines, machines),
      Layer.succeed(EngineFilesUnderTest, files),
      Layer.succeed(EngineUnderTest, {
        image: images.alpine,
        snapshots: files.snapshots,
        restart: Effect.asVoid(systemctl('restart', unit)).pipe(Effect.orDie, Effect.provide(services)),
        kill: environment =>
          machines.inspect(environment).pipe(
            Effect.flatMap(({ pid }) => Effect.fromNullishOr(pid)),
            Effect.map(pid => void process.kill(pid, 'SIGKILL')),
            Effect.orDie
          )
      })
    )
  })
).pipe(Layer.provide(BunServices.layer))

/** The archive of Kitman's own Environment image, built once for every test file of this run. */
const sharedKitmanImage = Effect.gen(function* () {
  const archive = `${inject('sharedImages')}/environment.tar`

  // The files that need it run at once, in processes of their own.
  yield* runCommand(
    'flock',
    [
      `${archive}.lock`,
      'sh',
      '-c',
      '[ -e "$2" ] || exec "$1" archive "$2"',
      'sh',
      `${import.meta.dirname}/../../../scripts/platform-images.sh`,
      archive
    ],
    { timeout: '10 minutes' }
  )

  return archive
})

/** Kitman's own Environment image, among the images of the Engine under test. */
export const kitmanImage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const archive = environmentImageArchive(files)

  if (!(yield* fs.exists(archive))) yield* fs.link(yield* sharedKitmanImage, archive)

  return yield* defaultEnvironmentImage(files)
})

/** What a shell script prints in a started Environment of `image` with `given` mounted, and how it exits. */
export const environmentWith = Effect.fnUntraced(function* (
  image: EnvironmentImage,
  { env, mounts }: Required<Pick<EnvironmentSpec, 'env' | 'mounts'>>
) {
  const engine = yield* Engine

  const { id } = yield* Effect.acquireRelease(
    engine.create({
      runnerId: 'runner-1',
      work: { kind: 'other' },
      image,
      cpus: 2,
      memory: GiB.make(2),
      env,
      mounts
    }),
    environment => Effect.orDie(engine.remove(environment.id))
  )

  yield* engine.start(id)

  return (script: string) =>
    Effect.flatMap(engine.run(id, { command: ['sh', '-c', script] }), command => readCommandOutput(command))
})

export const required = Effect.runSync(Config.option(Config.String('KITMAN_TEST_ENVIRONMENTS'))).pipe(
  Option.contains('required')
)

export const noParent = '0'.repeat(32)

export const connect = 'echo hello | nc -w 5 192.0.2.1 443'

/** Starts a process that outlives the command, and prints its number and which boot of the VM it runs in. */
export const detach = `sleep 600 </dev/null >/dev/null 2>&1 &
echo $! >/dev/shm/detached
echo kept >/root/kept
cat /dev/shm/detached /proc/sys/kernel/random/boot_id`

/** Prints the same as `detach` while its process runs in the same boot, and fails once it does not. */
export const stillDetached = `kill -0 "$(cat /dev/shm/detached)" && grep -q kept /root/kept &&
cat /dev/shm/detached /proc/sys/kernel/random/boot_id`

/** A decider, and a new binding to it for each token. */
export const egress = Effect.map(egressDecider, ({ address, flows }) => ({
  flows,
  binding: (digit: string): EgressBinding => ({ address, token: digit.repeat(64), mediated: true })
}))

/** A started machine whose connections a decider of its own decides on. */
export const startedMachine = Effect.gen(function* () {
  const { image } = yield* EngineUnderTest
  const machines = yield* Machines
  const { binding, flows } = yield* egress
  const machine = yield* machines.create(image)
  const { pid, mediationMachineId } = yield* machines.start(machine, binding('a'))

  return { machines, machine, pid, mediationMachineId, binding, flows }
})

export const reference = 'secret://team/PLANTED_TOKEN'

/** Where Kitman's own image looks up every name. */
export const placeholderAddress = '198.18.0.2'

/** For VMs that open no TCP connection. */
export const unusedBinding: EgressBinding = { address: '127.0.0.1:9', token: 'a'.repeat(64), mediated: true }

export const realEngineName = 'the Engine as its service, with real VMs'

/** Runs `tests` on a real Engine of their file's own, beside those of the other files. */
export const realEngineTests = (tests: EngineTests<Machines | EngineFilesUnderTest | EgressUnderTest>) =>
  testsOnEngine(realEngineName, realEngine, { skip: obstacle !== undefined }, tests)
