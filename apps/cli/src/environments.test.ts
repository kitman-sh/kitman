import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { CheckPostgresImage } from '@kitman/agent-runtime/check-postgres-container'
import { cgroupCpuTime, CheckStalled, makeCheckHistory } from '@kitman/agent-runtime/check-stall'
import {
  checkedOrigin,
  checkedWork,
  declaringCommands,
  syncWork
} from '@kitman/agent-runtime/checked-origin.test-support'
import { startDockerSecretProxy } from '@kitman/agent-runtime/docker-secret-proxy'
import { decodeJsonStringSync } from '@kitman/core/json'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { startEgress } from '@kitman/agent-runtime/egress/egress'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { VmId } from '@kitman/agent-runtime/egress/policy'
import type { Refusal } from '@kitman/agent-runtime/egress/refusal'
import { machineLookup } from '@kitman/agent-runtime/egress/upstream'
import { Engine, type EngineValue, EnvironmentImage, GiB } from '@kitman/agent-runtime/environment/engine'
import { type EngineFiles, engineProgram } from '@kitman/agent-runtime/environment/engine-files'
import { closedNetwork, engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import { defaultEnvironmentImage, environmentImageArchive } from '@kitman/agent-runtime/environment/environment-image'
import { type EnvironmentSize, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import { reportedSize } from '@kitman/agent-runtime/environment/reported-size'
import { makeEnvironmentSnapshots } from '@kitman/agent-runtime/environment-snapshots'
import {
  EngineUnderTest,
  engineSuite,
  readCommandOutput
} from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { pinnedHarnesses } from '@kitman/agent-runtime/environment/harness-releases'
import { makeHarnesses } from '@kitman/agent-runtime/environment/harnesses'
import { environmentObstacle } from '@kitman/agent-runtime/environment/environment-obstacle.test-support'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { resolvesKit, unlinkedWorkspace, unlinkOnce } from '@kitman/agent-runtime/unlinked-workspace.test-support'
import { kvmDevice, makeVmHost } from '@kitman/agent-runtime/kvm-host'
import { verificationBudget } from '@kitman/agent-runtime/resource-budget'
import { runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import { parseSecretRefusals, secretRefusalLog, writeSecretRegistry } from '@kitman/agent-runtime/secret-proxy'
import {
  autoComputeConcurrency,
  defaultRunnerSettings,
  type PinnedHarnessId,
  PinnedHarnessIds,
  type ReportedSize,
  type WorkUnitOutcome
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { createSocket } from 'node:dgram'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own, outside any Effect
import { createServer as createHttpServer } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the upstream is a real TLS server
import { createServer as createHttpsServer } from 'node:https'
import {
  buildCommands,
  buildLeak,
  buildWith,
  findInImage,
  hostBehindTestCa,
  prepareBuilds,
  removePlugin
} from './docker-build.test-support'
import { checkOutInside, copyIn } from './checkout.test-support'
import { killDocker, machineDockerWatch, verifyingOn } from './checks-in-vm.test-support'
import { deciderAnswer, egressDecider, egressDeciderTo } from './egress-decider.test-support'
import { downloads } from './engine-downloads.test-support'
import { egressService, engineService, systemctl } from './engine-service.test-support'
import { CliError } from './errors'
import { fakeModelServer } from './fake-model-server.test-support'
import { fakeLoginFile, fakeSignIn } from './fake-sign-in.test-support'
import { type HarnessUnderTest, harnessesUnderTest, keptDownloads } from './harnesses.test-support'
import { type EgressBinding, mediatedMachines } from './mediated-machines.test-support'
import { herdrCoreProgram, ownHerdrCore } from './own-herdr-core.test-support'
import { inOwnNetwork, ownNetworkObstacle, ownNetworkScript } from './own-network.test-support'
import { freePort } from './user-unit'
import { runnerService } from './runner-service.test-support'
import { harnessVersionFromFlag, previousHarnessesAfter } from './runner-settings'
import { secretProxyDecider } from './secret-proxy-decider.test-support'
import { hostBehindAuthority, trustedAnswer } from './trusted-host.test-support'

/** From a mirror of Docker Hub, which refuses many pulls. */
const images = {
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

const systemdVersion = Effect.map(systemctl('--version'), said => Number(/^systemd (\d+)/u.exec(said)?.[1]))

const obstacle = await Effect.runPromise(environmentObstacle().pipe(Effect.provide(BunServices.layer)))

/** Why this machine cannot build or save an image, if it cannot. */
const dockerObstacle =
  obstacle ??
  (await Effect.runPromise(
    runCommand('docker', ['info']).pipe(
      Effect.as(undefined),
      Effect.orElseSucceed(() => 'no Docker answers to make the image with'),
      Effect.provide(BunServices.layer)
    )
  ))

const terminalObstacle =
  obstacle ??
  (await Effect.runPromise(
    herdrCoreProgram.pipe(
      Effect.as(undefined),
      Effect.catch(({ message }) => Effect.succeed(message))
    )
  ))

const lookupObstacle =
  dockerObstacle ?? (await Effect.runPromise(ownNetworkObstacle.pipe(Effect.provide(BunServices.layer))))

/** smolvm's own API on the Engine under test. */
class Machines extends Context.Service<Machines, ReturnType<typeof mediatedMachines>>()('Machines') {}

/** Where the Engine under test has its files, for what its own interface does not give. */
class EngineFilesUnderTest extends Context.Service<EngineFilesUnderTest, EngineFiles>()('EngineFilesUnderTest') {}

/** The Egress beside the Engine under test, and the Runner both belong to. */
class EgressUnderTest extends Context.Service<
  EgressUnderTest,
  Pick<Effect.Success<ReturnType<typeof egressService>>, 'files'> & {
    readonly runnerId: string
    readonly log: Effect.Effect<string>
    readonly stop: Effect.Effect<void>
    readonly start: Effect.Effect<void>
  }
>()('EgressUnderTest') {}

const realEngine = Layer.unwrap(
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

/** Kitman's own Environment image, built here once for the Engine under test. */
const kitmanImage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* EngineFilesUnderTest
  const archive = environmentImageArchive(files)

  if (!(yield* fs.exists(archive)))
    yield* runCommand(`${import.meta.dirname}/../../../scripts/platform-images.sh`, ['archive', archive], {
      timeout: '10 minutes'
    })

  return yield* defaultEnvironmentImage(files)
})

const ResearchedProject = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.String,
    commit: Schema.String,
    steps: Schema.Array(Schema.Struct({ step: Schema.String, command: Schema.String }))
  })
)

/** An origin of the project that stands for `type` in docs/research/environments/project-types.md, at its commit. */
const researchedProject = Effect.fnUntraced(function* (type: string) {
  const fs = yield* FileSystem.FileSystem
  const file = `${import.meta.dirname}/../../../docs/research/environments/project-types/${type}.json`

  const { repository, commit, steps } = yield* Schema.decodeEffect(ResearchedProject)(yield* fs.readFileString(file))
  const url = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-project-' })
  const git = (...args: readonly string[]) => runCommand('git', ['-C', url, ...args], { timeout: '5 minutes' })

  yield* git('init', '--quiet', '--initial-branch', 'main')
  yield* git('fetch', '--quiet', repository, commit)
  yield* git('reset', '--quiet', '--hard', 'FETCH_HEAD')

  return { url, feature: commit, steps }
})

/** The Harnesses of a Runner on the Engine under test, and its `kitman`, built here once as for any checkout. */
const runnerHarnesses = Effect.fnUntraced(function* (
  previous: Effect.Effect<readonly PinnedHarnessId[]> = Effect.succeed([])
) {
  const fs = yield* FileSystem.FileSystem
  const directory = (yield* EngineFilesUnderTest).harnesses
  const kitman = `${directory}/kitman-build`
  const root = `${import.meta.dirname}/../../..`

  if (!(yield* fs.exists(kitman)))
    yield* runCommand(
      'bun',
      [`${root}/scripts/compile-kitman.ts`, `${root}/apps/cli/src/index.ts`, `bun-linux-${process.arch}`, kitman],
      { timeout: '10 minutes' }
    )

  const { forEnvironment } = yield* makeHarnesses({ directory, previous })
  const fetch = yield* keptDownloads(`${yield* downloads}/harnesses`)

  return (harnesses: readonly PinnedHarnessId[]) =>
    forEnvironment(harnesses).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch))
})

type EnvironmentHarnesses = Effect.Success<ReturnType<Effect.Success<ReturnType<typeof runnerHarnesses>>>>

/** What a shell script prints in a started Environment of `image` with `given` mounted, and how it exits. */
const environmentWith = Effect.fnUntraced(function* (
  image: EnvironmentImage,
  { env, mounts }: Pick<EnvironmentHarnesses, 'env' | 'mounts'>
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

/** Tries to change `file` of the mount at `target` as root, and prints each way that worked. */
const changes = (target: string, file: string) => `[ "$(id -u)" = 0 ] || echo not root
for attempt in 'touch ${target}/new' 'mkdir ${target}/new' 'rm -f ${file}' 'echo changed >${file}' 'chmod 777 ${file}' 'mv ${file} ${file}.old'; do
  if sh -c "$attempt" 2>/dev/null; then echo "$attempt"; fi
done`

/** Starts OpenCode's terminal, as only that looks for updates, and prints what it logs about them. */
const updateCheckOf = (opencode: string | undefined) => `mkdir -p ~/.config/opencode
echo '{"update":"auto"}' >~/.config/opencode/opencode.json
timeout 90 script -qec '${opencode} --standalone' /dev/null </dev/null >/dev/null 2>&1 &
i=0
until grep -h 'update check' ~/.local/share/opencode/log/opencode.log 2>/dev/null; do i=$((i + 1)); [ $i -lt 60 ] || exit 9; sleep 1; done`

/** Waits for the image's own Docker, makes an image from files the Environment has, and runs it on Docker's network. */
const dockerRun = `i=0
until docker info >/dev/null 2>&1; do i=$((i + 1)); [ $i -lt 60 ] || exit 9; sleep 1; done
tar -C / -c bin/busybox lib | docker import - local >/dev/null
docker run --rm local /bin/busybox sh -c 'echo hello from $(/bin/busybox hostname -i | /bin/busybox cut -d. -f1)'`

/** A shell in an Environment of Kitman's own image whose Docker has `alpine`, `arm64` and `binfmt`, as it reaches no registry. */
const environmentWithArm64Image = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-arm64-' })
  const loaded = { alpine: images.alpine, arm64: images.alpineArm64, binfmt: images.binfmt }

  for (const [name, image] of Object.entries(loaded)) {
    yield* runCommand('docker', ['pull', '--quiet', image])
    yield* runCommand('docker', ['save', '--output', `${directory}/${name}.tar`, image])
  }

  const target = '/mnt/images'
  const shell = yield* environmentWith(yield* kitmanImage, { env: {}, mounts: [{ source: directory, target }] })

  // An image saved by its digest has no name.
  const load = Object.keys(loaded).map(
    name => `docker tag "$(docker load -qi ${target}/${name}.tar | sed 's/^Loaded image[^:]*: //')" ${name}`
  )

  yield* shell(['set -e', ...load].join('\n')).pipe(
    Effect.filterOrFail(
      ({ exit }) => exit !== undefined && 'exitCode' in exit && exit.exitCode === 0,
      ({ output }) => new CliError({ message: `the images were not loaded: ${output}` })
    )
  )

  return shell
})

/** Mounts binfmt_misc in the Environment itself: what is registered in a container's own mount ends with the container. */
const mountBinfmt = `docker run --rm --privileged --pid=host alpine \
  nsenter -t 1 -m -- mount -t binfmt_misc binfmt_misc /proc/sys/fs/binfmt_misc`

const registerArm64 = 'docker run --rm --privileged binfmt --install arm64'

const arm64Container = 'docker run --rm --platform linux/arm64 arm64 uname -m'

/** Fills a buffer of 1 GiB over and over, which keeps one core busy, for 10 seconds. */
const takesOneGibAndOneCore = ['timeout', '10', 'dd', 'if=/dev/zero', 'of=/dev/null', 'bs=1G', 'count=1000000'] as const

const required = Effect.runSync(Config.option(Config.String('KITMAN_TEST_ENVIRONMENTS'))).pipe(
  Option.contains('required')
)

const noParent = '0'.repeat(32)

/** Starts a process that outlives the command, and prints its number and which boot of the VM it runs in. */
const detach = `sleep 600 </dev/null >/dev/null 2>&1 &
echo $! >/dev/shm/detached
echo kept >/root/kept
cat /dev/shm/detached /proc/sys/kernel/random/boot_id`

/** Prints the same as `detach` while its process runs in the same boot, and fails once it does not. */
const stillDetached = `kill -0 "$(cat /dev/shm/detached)" && grep -q kept /root/kept &&
cat /dev/shm/detached /proc/sys/kernel/random/boot_id`

const connect = 'echo hello | nc -w 5 192.0.2.1 443'

/** A decider, and a new binding to it for each token. */
const egress = Effect.map(egressDecider, ({ address, flows }) => ({
  flows,
  binding: (digit: string): EgressBinding => ({ address, token: digit.repeat(64), mediated: true })
}))

/** A started machine whose connections a decider of its own decides on. */
const startedMachine = Effect.gen(function* () {
  const { image } = yield* EngineUnderTest
  const machines = yield* Machines
  const { binding, flows } = yield* egress
  const machine = yield* machines.create(image)
  const { pid, mediationMachineId } = yield* machines.start(machine, binding('a'))

  return { machines, machine, pid, mediationMachineId, binding, flows }
})

const reference = 'secret://team/PLANTED_TOKEN'

const planted = 'kitman-planted-value-hook-9d3c'

const secretHost = 'allowed.test'

const otherHost = 'other.test'

/** An address nothing answers on, so only the hook can reach the upstream for the VM. */
const dialledAddress = '192.0.2.10'

/** Makes BusyBox `wget` connect well over 100 ms before it sends its ClientHello, as it can on a busy machine. */
const delayClientHello = `mv /usr/bin/ssl_client /usr/bin/ssl_client.real
printf '#!/bin/sh\\nsleep 0.5\\nexec /usr/bin/ssl_client.real "$@"\\n' >/usr/bin/ssl_client
chmod +x /usr/bin/ssl_client`

/** A VM behind Kitman's secret proxy, and an HTTPS server the network allows as `secretHost` and `otherHost`. */
const machineBehindSecretProxy = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const { image } = yield* EngineUnderTest
  const machines = yield* Machines
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-hook-' })
  const key = `${directory}/key.pem`
  const cert = `${directory}/cert.pem`
  const names = `subjectAltName=DNS:${secretHost},DNS:${otherHost}`

  const request = 'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=kitman-test'.split(' ')
  yield* runCommand('openssl', [...request, '-addext', names, '-keyout', key, '-out', cert])

  const upstreamCA = yield* fs.readFileString(cert)
  const received: { readonly host: string | undefined; readonly authorization: string | undefined }[] = []

  const upstream = yield* listening(
    createHttpsServer({ key: yield* fs.readFileString(key), cert: upstreamCA }, ({ headers }, response) => {
      received.push({ host: headers.host, authorization: headers.authorization })
      response.end('reached')
    })
  )

  const port = yield* portOf(upstream)
  const registryFile = `${directory}/registry.json`
  writeSecretRegistry(registryFile, { [reference]: { value: planted, hosts: [secretHost] } })

  const proxy = yield* startDockerSecretProxy({
    registryFile,
    socket: `${directory}/proxy.sock`,
    network: { hosts: [`${secretHost}:${port}`, `${otherHost}:${port}`] },
    blockedHosts: [],
    upstreamCA,
    // The upstream listens on this machine's loopback, which the proxy otherwise never reaches.
    addressGuard: {
      allowedDomains: ['127.0.0.1'],
      resolve: (_name, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }])
    }
  })

  const token = 'c'.repeat(64)
  const { address, flows } = yield* secretProxyDecider({ proxy: proxy.socket, token })
  const machine = yield* machines.create(image)
  yield* machines.start(machine, { address, token, mediated: true })

  // The bundle starts with the proxy's own CA; the whole of it is too long for one argument.
  const [proxyCa] = (yield* fs.readFileString(proxy.trustBundle)).split(/(?<=-----END CERTIFICATE-----)/u)

  yield* machines.shell(
    machine,
    `echo '${proxyCa}' >>/etc/ssl/certs/ca-certificates.crt
echo '${dialledAddress} ${secretHost} ${otherHost}' >>/etc/hosts`
  )

  return {
    destination: `${dialledAddress}:${port}`,
    flows,
    received,
    authority: (host: string) => `${host}:${port}`,
    /** What a request from the VM to `host` prints, with `authorization` if given. */
    get: (host: string, authorization?: string) =>
      machines.shell(
        machine,
        `wget -T 20 -qO- ${authorization === undefined ? '' : `--header 'Authorization: ${authorization}'`} https://${host}:${port}/ 2>&1 || :`
      ),
    delayClientHello: machines.shell(machine, delayClientHello),
    refusals: fs.readFileString(secretRefusalLog(registryFile)).pipe(Effect.map(parseSecretRefusals))
  }
})

/** A UDP port of this machine, and what arrives there. */
const udpListener = Effect.gen(function* () {
  const received: string[] = []
  const socket = createSocket('udp4', message => received.push(message.toString('utf8')))

  yield* Effect.acquireRelease(
    Effect.callback<void>(resume => {
      socket.bind(0, '127.0.0.1', () => resume(Effect.void))
    }),
    () => Effect.sync(() => socket.close())
  )

  return { port: socket.address().port, received }
})

/** Runs a container from files the Environment has, as it reaches no registry. */
const containerRun = `tar -chC / $(ldd /bin/sh | grep -o '/[^ ]*') bin/sh 2>/dev/null | docker import - local >/dev/null
docker run --rm local /bin/sh -c 'echo hello'`

/** A VM of Kitman's own image behind an Egress of its own, and a server that has both `listed.test` and `other.test`. */
const environmentBehindEgress = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const machines = yield* Machines

  const upstream = yield* listening(createHttpServer((_, response) => void response.end('reached')))
  const port = yield* portOf(upstream)
  const lookups: string[] = []
  const refusals: Refusal[] = []
  const egressFiles = egressFilesIn(yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' }))

  const egress = yield* startEgress({
    files: egressFiles,
    port: yield* freePort('egress-under-test'),
    lookup: host =>
      Effect.sync(() => {
        lookups.push(host)

        return ['127.0.0.1']
      }),
    // The server listens on this machine's loopback, which Egress otherwise never reaches.
    addressGuard: { allowedDomains: ['127.0.0.1'] },
    report: refusal => Effect.sync(() => void refusals.push(refusal))
  })

  const machine = yield* machines.create(yield* kitmanImage, {
    allowedHosts: closedNetwork.allowedHosts,
    diskVolumes: ['/var/lib/docker']
  })

  const { mediationMachineId } = yield* machines.start(machine, {
    address: `127.0.0.1:${egress.port}`,
    token: egress.token,
    mediated: true
  })

  const vm = yield* Schema.decodeUnknownEffect(VmId)(mediationMachineId)
  yield* egressControl(egressFiles.socket).setPolicy(vm, {
    allowed: [`listed.test:${port}`],
    blocked: [],
    work: { kind: 'other' }
  })
  yield* machines.shell(machine, 'kitman-environment-ready')

  return { vm, port, lookups, refusals, shell: (script: string) => machines.shell(machine, script) }
})

/**
 * A started Environment tied to no Work Unit, which may reach `listed.test` on `port` of this machine, and its shell.
 * Its image looks up no names itself.
 */
const environmentReaching = Effect.fnUntraced(function* (port: number) {
  const { runnerId } = yield* EgressUnderTest
  const engine = yield* Engine

  const { id } = yield* Effect.acquireRelease(
    engine.create({
      runnerId,
      work: { kind: 'other' },
      image: images.alpine,
      cpus: 1,
      memory: GiB.make(1),
      network: { allowed: [`listed.test:${port}`], blocked: [] }
    }),
    environment => Effect.orDie(engine.remove(environment.id))
  )

  yield* engine.start(id)

  const shell = (script: string) =>
    Effect.flatMap(engine.run(id, { command: ['sh', '-c', script] }), command => readCommandOutput(command)).pipe(
      Effect.map(({ output }) => output)
    )

  yield* shell(`echo '${placeholderAddress} listed.test other.test' >>/etc/hosts`)

  return { id, engine, shell }
})

/** A server of this machine that answers `reached`, and how many connections it got. */
const countingServer = Effect.gen(function* () {
  let connections = 0
  const server = createHttpServer((_, response) => void response.end('reached'))
  server.on('connection', () => (connections += 1))

  return { port: yield* portOf(yield* listening(server)), connections: () => connections }
})

/** Gives 200 MB over about 20 seconds, and says how much it has given and what all of it hashes to. */
const slowDownload = Effect.gen(function* () {
  const parts = 200
  const block = SecureRandom.randomBytesUnsafe(1_000_000)
  const part = (nth: number) => Buffer.from(block).fill(`part ${nth}.`, 0, 16)
  const sha256 = digestSha256(Buffer.concat(Array.from({ length: parts }, (_, nth) => part(nth))), 'hex')
  let given = 0

  const server = createHttpServer((_, response) => {
    response.writeHead(200, { 'content-length': String(parts * block.length) })

    const next = () => {
      if (given === parts) return void response.end()
      given += 1
      // oxlint-disable-next-line effecttsgo/global-timers -- a server of the test's own, outside any Effect
      response.write(part(given - 1), () => setTimeout(next, 100))
    }

    next()
  })

  return { port: yield* portOf(yield* listening(server)), given: () => given / parts, sha256 }
})

/** Makes the image `local`, which holds curl and what it needs, from files the Environment has. */
const containerWithCurl = `tar -chC / $(ldd /usr/bin/curl | grep -o '/[^ ]*') usr/bin/curl 2>/dev/null | docker import - local >/dev/null`

/** Where Kitman's own image looks up every name. */
const placeholderAddress = '198.18.0.2'

/** A VM of Kitman's own image with projects to build, which reaches only a host behind a certificate it does not trust. */
const environmentWithBuilds = Effect.gen(function* () {
  const machines = yield* Machines
  const { port, ca, received } = yield* hostBehindTestCa
  const { address } = yield* egressDeciderTo({ destination: `${placeholderAddress}:443`, port })

  const machine = yield* machines.create(yield* kitmanImage, {
    allowedHosts: closedNetwork.allowedHosts,
    diskVolumes: ['/var/lib/docker'],
    cpus: 2,
    memoryMb: 2048
  })

  yield* machines.start(machine, { address, token: 'e'.repeat(64), mediated: true })
  yield* machines.shell(machine, 'kitman-environment-ready')
  yield* machines.shell(machine, prepareBuilds(ca))

  return { received, shell: (script: string) => machines.shell(machine, script) }
})

/** An Engine whose VMs reach nothing but this machine, an image it has, and the names looked up outside its VMs. */
const engineInOwnNetwork = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  const { files } = yield* engineService({
    startedBy: directory =>
      Effect.gen(function* () {
        const script = `${directory}/own-network.sh`
        yield* fs.writeFileString(script, ownNetworkScript(`${directory}/lookups`))

        return inOwnNetwork(script)
      })
  })

  const image = `${files.images}/alpine.tar`
  yield* runCommand('docker', ['pull', '--quiet', images.alpine])
  yield* runCommand('docker', ['save', '--output', image, images.alpine])

  return {
    machines: mediatedMachines(files.socket),
    image,
    lookups: Effect.map(fs.readFileString(`${files.directory}/lookups`), names => names.split('\n').filter(Boolean))
  }
})

/** For VMs that open no TCP connection. */
const unusedBinding: EgressBinding = { address: '127.0.0.1:9', token: 'a'.repeat(64), mediated: true }

/** Keeps every processor of a VM with 4 busy, for as long as it runs. */
const staysBusy = `for i in 1 2 3 4; do
  (while :; do :; done) </dev/null >/dev/null 2>&1 &
done`

/** The processor weight a cgroup starts with. */
const defaultWeight = 100

/** Two busy VMs, each with 4 processors, that share 4 of this machine's, and an Engine of their own. */
const busyMachines = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  // Work on every processor would hold up whatever else this machine runs, such as a Runner.
  const { files, unit } = yield* engineService({ cpus: '0-3' })
  const machines = mediatedMachines(files.socket)

  const busy = Effect.gen(function* () {
    const machine = yield* machines.create(images.alpine, { cpus: 4 })
    yield* machines.start(machine, unusedBinding)
    yield* machines.shell(machine, staysBusy)

    return machine
  })

  const pidOf = (machine: string) => Effect.flatMap(machines.inspect(machine), ({ pid }) => Effect.fromNullishOr(pid))

  /** Of the VM's own cgroup, which a resume replaces. */
  const weightFile = Effect.fnUntraced(function* (machine: string) {
    const cgroup = (yield* fs.readFileString(`/proc/${yield* pidOf(machine)}/cgroup`)).trim().replace('0::', '')

    return `/sys/fs/cgroup${cgroup}/cpu.weight`
  })

  const cpuTime = (machine: string) => Effect.flatMap(pidOf(machine), pid => Effect.fromNullishOr(cgroupCpuTime(pid)))

  const heavy = yield* busy
  const light = yield* busy
  const cpuTimes = Effect.all([cpuTime(heavy), cpuTime(light)])

  return {
    heavy,
    light,
    weight: (machine: string) =>
      Effect.flatMap(weightFile(machine), file => fs.readFileString(file)).pipe(Effect.map(Number)),
    setWeight: (machine: string, weight: number) =>
      Effect.flatMap(weightFile(machine), file => fs.writeFileString(file, String(weight))),
    /** The part of the processor time both VMs used in 5 seconds that went to `heavy`, printed as `when`. */
    heavyShare: Effect.fnUntraced(function* (when: string) {
      const [heavyBefore, lightBefore] = yield* cpuTimes
      yield* Effect.sleep('5 seconds')
      const [heavyAfter, lightAfter] = yield* cpuTimes
      const used = { heavy: heavyAfter - heavyBefore, light: lightAfter - lightBefore }
      const share = used.heavy / (used.heavy + used.light)
      const percent = (part: number) => `${(part * 100).toFixed(1)}%`
      yield* Console.log(`Processor shares ${when}: ${percent(share)} and ${percent(1 - share)}`)

      return share
    }),
    restart: systemctl('restart', unit),
    pauseAndResume: (machine: string) =>
      Effect.andThen(machines.pause(machine), machines.resume(machine, unusedBinding))
  }
})

/** Asks the VM's own resolver, its gateway and two public resolvers for `name`, and prints NXDOMAIN for each such answer. */
const asksEachResolver = (name: string) =>
  `gateway=$(ip route | awk '/^default/ { print $3 }')
for server in "" "$gateway" 1.1.1.1 8.8.8.8; do
  for type in a txt; do timeout 5 nslookup -type=$type ${name} $server 2>&1 | grep -o NXDOMAIN & done
done
wait`

const modelAddress = '192.0.2.20:80'

const modelKey = 'kitman-planted-model-key-5b1e'

const runsTheTest = 'sh test.sh'

const fixesTheTest = `sed -i s/helo/hello/ greeting.sh && ${runsTheTest}`

/** Makes a repository in the home directory whose one test fails. */
const failingRepository = `mkdir ~/repository && cd ~/repository && git init -q
echo 'echo helo' >greeting.sh
echo 'if [ "$(sh greeting.sh)" = hello ]; then echo greeting passed; else echo greeting failed; exit 1; fi' >test.sh
! ${runsTheTest}`

/** An Environment of Kitman's image with `harness` mounted and set up, which reaches only a fake model server. */
const machineWithHarness = Effect.fnUntraced(function* (harness: HarnessUnderTest) {
  const machines = yield* Machines

  const { port, requests } = yield* fakeModelServer({
    shell: harness.shell,
    commands: [runsTheTest, fixesTheTest]
  })

  const { address } = yield* egressDeciderTo({ destination: modelAddress, port })
  const { env, harnesses, mounts } = yield* (yield* runnerHarnesses())([harness.id])

  const machine = yield* machines.create(yield* kitmanImage, {
    allowedHosts: [],
    cpus: 2,
    memoryMb: 2048,
    env,
    mounts: mounts.map(mount => ({ ...mount, readonly: true }))
  })

  yield* machines.start(machine, { address, token: 'd'.repeat(64), mediated: true })

  const { path, content } = harness.settings(`http://${modelAddress}/v1`)
  yield* machines.shell(
    machine,
    `mkdir -p "$(dirname ~/${path})"
cat >~/${path} <<'EOF'
${content}
EOF`
  )

  return {
    requests,
    shell: (script: string) => machines.shell(machine, script),
    /** What `harness` prints when it is run with `args` in the repository, signed in with the key in its environment. */
    run: (args: string) =>
      machines.shell(
        machine,
        `cd ~/repository && OPENAI_API_KEY=${modelKey} ${harnesses[harness.id]?.program} ${args} </dev/null 2>&1`
      )
  }
})

const loginDirectory = '/opt/codex-login'

/** Settings that send all Codex asks of its maker to `server`. */
const signedInCodexSettings = (server: string) => `model = "fake-model"
model_provider = "fake"
chatgpt_base_url = "${server}/backend-api"

[model_providers.fake]
name = "Fake"
base_url = "${server}/v1"
wire_api = "responses"
requires_openai_auth = true
supports_websockets = false
`

const codexWorked = /\ndone\nexit 0\n$/u

const codexSignedOut = (why: 'already used' | 'revoked') =>
  new RegExp(`because your refresh token was ${why}\\. Please log out and sign in again\\.\nexit 1\n$`, 'u')

/**
 * Two Environments with Codex signed in to one fake login, which reach only its server. The login's file is in a
 * directory both may write, or each has a copy of it. Each has a Codex home of its own, which links to the file.
 */
const environmentsWithOneLogin = Effect.fnUntraced(function* (login: 'shared' | 'copied') {
  const fs = yield* FileSystem.FileSystem
  const machines = yield* Machines
  const signIn = fakeSignIn()
  const { port } = yield* fakeModelServer({ shell: { name: 'exec_command', argument: 'cmd' }, commands: [], signIn })
  const { address } = yield* egressDeciderTo({ destination: modelAddress, port })
  const { env, harnesses, mounts } = yield* (yield* runnerHarnesses())(['codex'])
  const image = yield* kitmanImage
  const server = `http://${modelAddress}`

  const directoryWithLogin = Effect.gen(function* () {
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-login-' })
    yield* fs.writeFileString(`${directory}/auth.json`, fakeLoginFile, { mode: 0o600 })

    return directory
  })

  const environmentWithLogin = Effect.fnUntraced(function* (source: string) {
    const machine = yield* machines.create(image, {
      allowedHosts: [],
      cpus: 2,
      memoryMb: 2048,
      env: { ...env, CODEX_REFRESH_TOKEN_URL_OVERRIDE: `${server}/oauth/token` },
      mounts: [
        ...mounts.map(mount => ({ ...mount, readonly: true })),
        { source, target: loginDirectory, readonly: false }
      ]
    })

    yield* machines.start(machine, { address, token: 'e'.repeat(64), mediated: true })
    yield* machines.shell(
      machine,
      `mkdir -p ~/.codex && ln -s ${loginDirectory}/auth.json ~/.codex/auth.json
cat >~/.codex/config.toml <<'EOF'
${signedInCodexSettings(server)}
EOF`
    )

    return {
      /** What Codex prints when it is given work, and then how it exits. */
      codex: machines.shell(
        machine,
        `${harnesses.codex?.program} exec --skip-git-repo-check 'Say done' </dev/null 2>&1; echo "exit $?"`
      )
    }
  })

  const first = yield* directoryWithLogin
  const second = login === 'shared' ? first : yield* directoryWithLogin

  const { codex: codexInFirst } = yield* environmentWithLogin(first)
  const { codex: codexInSecond } = yield* environmentWithLogin(second)

  return { signIn, codexInFirst, codexInSecond }
})

/** Fills its terminal's screen with the terminal's size, and how many lines were typed with the last in capitals. */
const fullScreenProgram = `stty -echo
lines=0 last=
draw() { printf '\\033[?1049h\\033[H\\033[2J[%s] %s:%s.' "$(stty size)" "$lines" "$last"; }
trap draw WINCH
draw
while :; do
  if read -r -t 1 line; then
    lines=$((lines + 1))
    last=$(echo "$line" | tr a-z A-Z)
    draw
  fi
done`

const guestHerdrCore = '/root/.local/bin/herdr-core'

const smallWindow = { cols: 80, rows: 24 }

/** A full-screen program in a terminal of an Environment's own herdr-core, reached from this machine's. */
const terminalInEnvironment = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const engine = yield* Engine
  const files = yield* EngineFilesUnderTest

  const { id } = yield* Effect.acquireRelease(
    engine.create({
      runnerId: 'runner-1',
      work: { kind: 'other' },
      image: images.alpine,
      cpus: 1,
      memory: GiB.make(1)
    }),
    environment => Effect.orDie(engine.remove(environment.id))
  )

  yield* engine.start(id)
  yield* engine.writeFile(id, guestHerdrCore, yield* fs.readFile(yield* herdrCoreProgram))

  // Started by a connection from outside instead, the core and its terminals would end with that connection.
  const started = yield* engine.run(id, {
    command: ['sh', '-c', `chmod +x ${guestHerdrCore} && ${guestHerdrCore} ls --json`]
  })

  yield* readCommandOutput(started).pipe(
    Effect.filterOrFail(
      ({ exit }) => exit?.exitCode === 0,
      ({ output }) => new CliError({ message: `herdr-core did not start in the Environment: ${output}` })
    )
  )

  const core = yield* ownHerdrCore
  const smolvm = engineProgram(files, pinnedEngine.version)
  yield* core.addMachine(
    'environment',
    `'${smolvm}' machine exec --state-dir '${files.state}' --name ${id} -i -- sh -c`
  )

  return { engine, id, core, terminal: yield* core.start('environment', ['sh', '-c', fullScreenProgram]) }
})

/** Makes a repository of 2,000 files and two commits, with a program, a link and a name with a space, reading no Git settings. */
const generatedRepository = `export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git init -q "$0" && cd "$0"
commit() { git add --all && git -c user.name=Kitman -c user.email=kitman@example.invalid commit -q -m "$1"; }
for directory in $(seq 20); do
  mkdir "$directory"
  for file in $(seq 100); do echo "$directory $file" >"$directory/$file.txt"; done
done
commit first
echo changed >1/1.txt
echo 'a b' >'a name.txt'
printf '#!/bin/sh\\n' >program && chmod +x program
ln -s 1/1.txt link
commit second`

/** Prints a checkout's commit, and one hash of each file's kind, name and content, and of which are programs. */
const checkoutContents = `git rev-parse HEAD
find . -name .git -prune -o ! -type d -printf '%y %p %l\\n' -type f -exec sha256sum {} + -perm -u=x -printf 'program %p\\n' | LC_ALL=C sort | sha256sum`

/** What mise finds a checkout to name, of tools it could not have fetched. */
const versionFiles = `mkdir -p /tmp/checkout && cd /tmp/checkout
echo 26.15.1 >.nvmrc
echo 3.14.11 >.python-version
echo 1.5.0 >.bun-version
printf '[tools]\\njq = "1.8.2"\\n' >mise.toml
MISE_OFFLINE=1 mise ls --current --no-header | awk '{ print $1, $2 }'`

engineSuite('the Engine as its service, with real VMs', realEngine, {
  skip: obstacle !== undefined,
  more: it => {
    it.effect('passes the check of a machine for VMs', () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const host = makeVmHost(yield* kvmDevice, () => Effect.undefined)

        expect(yield* host.check({ usesVm: true, runnerId: 'runner-check', engine, engineFix: '' })).toBeUndefined()
        expect(yield* engine.list({ runnerId: 'runner-check' })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect("says that the machine's kernel ended a VM for memory", () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const machines = yield* Machines
        const fs = yield* FileSystem.FileSystem
        const { image } = yield* EngineUnderTest

        const { id } = yield* Effect.acquireRelease(
          engine.create({ runnerId: 'runner-1', work: { kind: 'other' }, image, cpus: 1, memory: GiB.make(1) }),
          ({ id }) => Effect.orDie(engine.remove(id))
        )

        yield* engine.start(id)
        const pid = yield* Effect.fromNullishOr((yield* machines.inspect(id)).pid)
        const cgroup = (yield* fs.readFileString(`/proc/${pid}/cgroup`)).trim().replace('0::', '')
        yield* fs.writeFileString(`/sys/fs/cgroup${cgroup}/memory.swap.max`, '0')
        yield* fs.writeFileString(`/sys/fs/cgroup${cgroup}/memory.max`, '1M')

        const loss = yield* Effect.sleep('100 millis').pipe(
          Effect.andThen(engine.lossOf(id)),
          Effect.repeat({ until: loss => loss !== undefined }),
          Effect.timeout('30 seconds')
        )

        expect(loss).toBe('out_of_memory')
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      "boots Kitman's own image, built here, with Docker, Git LFS and mise ready for a normal user",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const engine = yield* Engine

          const { id } = yield* Effect.acquireRelease(
            engine.create({
              runnerId: 'runner-1',
              work: { kind: 'other' },
              image: yield* kitmanImage,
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

    it.effect(
      'brings a checkout into an Environment as its `.git` and a checkout inside, whole and with a clean `git status`',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const fs = yield* FileSystem.FileSystem
          const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-checkout-' })
          yield* runCommand('bash', ['-ec', generatedRepository, directory])

          const engine = yield* Engine

          const { id } = yield* Effect.acquireRelease(
            engine.create({
              runnerId: 'runner-1',
              work: { kind: 'other' },
              image: yield* kitmanImage,
              cpus: 2,
              memory: GiB.make(2)
            }),
            environment => Effect.orDie(engine.remove(environment.id))
          )

          yield* engine.start(id)

          const machine = { files: yield* EngineFilesUnderTest, name: id }
          const to = '/home/kitman/project'

          for (const [program = '', ...args] of [
            copyIn(machine, { directory, entry: '.git', to }),
            checkOutInside(machine, to)
          ])
            yield* runCommand(program, args)

          const inside = (script: string) =>
            Effect.flatMap(engine.run(id, { command: ['sh', '-c', script], cwd: to }), command =>
              readCommandOutput(command)
            )

          expect(yield* inside('git status --porcelain')).toMatchObject({ output: '', exit: { exitCode: 0 } })
          expect(yield* inside('git ls-files | wc -l')).toMatchObject({ output: '2003\n' })
          expect(yield* inside(checkoutContents)).toMatchObject({
            output: yield* runCommand('sh', ['-c', checkoutContents], { cwd: directory }),
            exit: { exitCode: 0 }
          })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      "reaches a listed name through Egress from Kitman's own image and its containers, and no other",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const { vm, port, lookups, refusals, shell } = yield* environmentBehindEgress
          const curl = (host: string) => `curl -sS -m 20 http://${host}:${port}/`
          const inContainer = (host: string) => `docker run --rm local /usr/${curl(host).replace('curl', 'bin/curl')}`
          const failed = (command: string) => `${command} 2>/dev/null || echo refused`

          expect(yield* shell('getent ahosts any.test | sort -u -k1,1')).toMatch(/^198\.18\.0\.2 +STREAM any\.test\n$/u)
          expect(yield* shell(curl('listed.test'))).toBe('reached')
          expect(yield* shell(failed(curl('other.test')))).toBe('refused\n')
          // Names one host and dials another's address.
          expect(yield* shell(`${curl('listed.test')} --connect-to ::192.0.2.1:`)).toBe('reached')

          yield* shell(containerWithCurl)
          expect(yield* shell(inContainer('listed.test'))).toBe('reached')
          expect(yield* shell(failed(inContainer('other.test')))).toBe('refused\n')

          const refused = { vm, host: 'other.test', port, reason: 'not_allowed' }
          expect(refusals).toEqual([refused, refused])
          expect(new Set(lookups)).toEqual(new Set(['listed.test']))
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      "finishes a 200 MB download through Egress while the Runner's service restarts",
      () =>
        Effect.gen(function* () {
          const { files: egress, runnerId } = yield* EgressUnderTest
          const runner = yield* runnerService(runnerId, { engine: yield* EngineFilesUnderTest, egress })
          const download = yield* slowDownload
          const { shell } = yield* environmentReaching(download.port)

          const downloading = yield* Effect.forkChild(
            shell(
              `wget -qO- http://listed.test:${download.port}/ | tee /tmp/download | sha256sum; wc -c </tmp/download`
            )
          )

          yield* Effect.sync(download.given).pipe(
            Effect.repeat({ until: given => given > 0.05, schedule: Schedule.spaced('100 millis') }),
            Effect.timeout('30 seconds')
          )
          const before = yield* runner.pid
          const reports = yield* Effect.forkChild(runner.reported, { startImmediately: true })
          yield* runner.restart

          expect(yield* runner.pid).not.toBe(before)
          expect(download.given()).toBeLessThan(1)
          expect(yield* Fiber.join(downloading)).toBe(`${download.sha256}  -\n200000000\n`)
          // The Runner that started meanwhile tried a VM on the same Engine and Egress.
          expect(yield* Fiber.join(reports)).toEqual(['herdr_core_missing'])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 400_000 }
    )

    it.effect(
      'refuses every connection while Egress is stopped, and allows the next once it runs again',
      () =>
        Effect.gen(function* () {
          const egress = yield* EgressUnderTest
          const { port, connections } = yield* countingServer
          const { id, engine, shell } = yield* environmentReaching(port)
          const asks = (address: string) => shell(`wget -T 20 -qO- http://${address}/ 2>/dev/null || echo refused`)

          expect(yield* asks(`listed.test:${port}`)).toBe('reached')
          expect(yield* asks(`other.test:${port}`)).toBe('refused\n')

          yield* egress.stop
          const reached = connections()

          for (const address of [`listed.test:${port}`, `other.test:${port}`, '192.0.2.1:443', '1.1.1.1:80'])
            expect([address, yield* asks(address)]).toEqual([address, 'refused\n'])

          expect(connections()).toBe(reached)

          yield* egress.start
          expect(yield* asks(`listed.test:${port}`)).toBe('reached')

          // A resumed VM shows Egress another id.
          yield* engine.pause(id)
          yield* engine.resume(id)
          expect(yield* asks(`listed.test:${port}`)).toBe('reached')
          expect(yield* asks(`other.test:${port}`)).toBe('refused\n')
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    it.effect(
      'refuses UDP and a direct connection to an address from an Environment',
      () =>
        Effect.gen(function* () {
          const machines = yield* Machines
          const { port, connections } = yield* countingServer
          const { port: udpPort, received } = yield* udpListener
          const { id, shell } = yield* environmentReaching(port)
          // The VM's gateway is this machine's loopback.
          const gateway = (yield* shell("ip route | awk '/^default/ { print $3 }'")).trim()

          yield* shell(
            `for to in "192.0.2.1 123" "1.1.1.1 443" "${gateway} ${udpPort}"; do echo hello | nc -u -w 1 $to || :; done`
          )

          const denied = { transport: 'udp', action: 'deny' }

          expect(yield* machines.decisions(id)).toEqual(
            expect.arrayContaining([
              { ...denied, destination: '192.0.2.1:123' },
              { ...denied, destination: '1.1.1.1:443' },
              { ...denied, destination: `${gateway}:${udpPort}` }
            ])
          )
          expect(received).toEqual([])
          // The Engine answers lookups itself, whichever server they are sent to.
          expect(yield* shell('nslookup -type=a example.com 1.1.1.1 2>&1 | grep -o NXDOMAIN')).toBe('NXDOMAIN\n')

          for (const address of [`${gateway}:${port}`, `127.0.0.1:${port}`, '1.1.1.1:80'])
            expect([address, yield* shell(`wget -T 20 -qO- http://${address}/ 2>/dev/null || echo refused`)]).toEqual([
              address,
              'refused\n'
            ])

          // One that names no host at all.
          expect(yield* shell(`echo hello | nc -w 5 ${gateway} ${port}`)).toBe('')
          expect(connections()).toBe(0)
          expect(yield* shell(`wget -qO- http://listed.test:${port}/`)).toBe('reached')
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    it.effect(
      'reaches a host behind a test certificate from a step of each Docker build command, once the Dockerfile asks for it',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const { received, shell } = yield* environmentWithBuilds
          const untrusted = 'curl: (60)\n'

          for (const command of buildCommands) {
            received.length = 0
            expect([command.name, yield* shell(buildWith(command, 'silent', reference))]).toEqual([
              command.name,
              untrusted
            ])
            expect(received).toEqual([])

            expect([command.name, yield* shell(buildWith(command, 'asks', reference))]).toEqual([
              command.name,
              'built\n'
            ])
            expect(received).toEqual(command.tags.map(() => `Bearer ${reference}`))
          }

          received.length = 0
          yield* shell(removePlugin)

          for (const command of buildCommands)
            expect([command.name, yield* shell(buildWith(command, 'asks', reference))]).toEqual([
              command.name,
              untrusted
            ])

          expect(received).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      'leaves neither certificate nor reference in the layers or history of an image from each Docker build command',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const { shell } = yield* environmentWithBuilds

          for (const command of buildCommands) {
            expect(yield* shell(buildWith(command, 'asks', reference))).toBe('built\n')

            for (const tag of command.tags)
              expect([tag, yield* shell(findInImage(`asks-${tag}`, reference))]).toEqual([tag, 'layers: answer\n'])
          }

          expect(yield* shell(buildLeak(reference))).toBe('built\n')
          expect((yield* shell(findInImage('leaks', reference))).trim().split('\n')).toEqual([
            'layers: answer',
            'layers: certificate',
            'layers: reference',
            'metadata: certificate',
            'metadata: reference',
            'history: certificate',
            'history: reference'
          ])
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

    it.effect(
      "shares the processor between two busy Environments by the weights 300 and 100 of their VMs' cgroups, set again after a restart of the Engine and a resume",
      () =>
        Effect.gen(function* () {
          const { heavy, light, heavyShare, pauseAndResume, restart, setWeight, weight } = yield* busyMachines
          // On a busy machine two equal VMs can be a few percent apart, and three times the weight gives less than 75%.
          const clearlyMoreThanHalf = 0.55

          expect([yield* weight(heavy), yield* weight(light)]).toEqual([defaultWeight, defaultWeight])
          yield* heavyShare('at equal weights')

          const weigh = Effect.andThen(setWeight(heavy, 300), setWeight(light, 100))
          yield* weigh
          expect(yield* heavyShare('at weights 300 and 100')).toBeGreaterThan(clearlyMoreThanHalf)

          yield* restart
          const kept = yield* weight(heavy)
          yield* Console.log(`Weight 300 is ${kept} after a restart of the Engine`)

          // An older systemd leaves the cgroups of a service it starts again as they are.
          if ((yield* systemdVersion) >= 261) expect(kept).toBe(defaultWeight)

          yield* weigh
          expect(yield* heavyShare('after a restart, weights set again')).toBeGreaterThan(clearlyMoreThanHalf)

          yield* pauseAndResume(heavy)
          expect(yield* weight(heavy)).toBe(defaultWeight)

          yield* weigh
          expect(yield* heavyShare('after a resume, weight set again')).toBeGreaterThan(clearlyMoreThanHalf)
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 180_000 }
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

    it.effect(
      'runs a linux/arm64 container under emulation in an Environment, once binfmt_misc is mounted and QEMU registered',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const shell = yield* environmentWithArm64Image
          const succeeds = { exit: { exitCode: 0 } }

          expect((yield* shell(`${arm64Container} 2>&1`)).output).toContain('exec format error')
          expect(yield* shell(mountBinfmt)).toMatchObject(succeeds)
          expect(yield* shell(registerArm64)).toMatchObject(succeeds)
          expect(yield* shell(arm64Container)).toMatchObject({ output: 'aarch64\n', ...succeeds })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect('keeps its VMs and their detached commands through a restart of its server', () =>
      Effect.gen(function* () {
        const { restart } = yield* EngineUnderTest
        const { machines, machine, pid } = yield* startedMachine
        const detached = yield* machines.shell(machine, detach)
        yield* restart

        expect(yield* machines.shell(machine, stillDetached)).toBe(detached)
        expect(yield* machines.inspect(machine)).toMatchObject({ state: 'running', pid })
      })
    )

    it.effect(
      'boots with each whole GiB of memory from 1 to 8',
      () =>
        Effect.gen(function* () {
          const engine = yield* Engine
          const { image } = yield* EngineUnderTest

          for (const gib of [1, 2, 3, 4, 5, 6, 7, 8]) {
            const { id } = yield* engine.create({
              runnerId: 'runner-1',
              work: { kind: 'other' },
              image,
              cpus: 1,
              memory: GiB.make(gib)
            })

            const booted = Effect.gen(function* () {
              yield* engine.start(id)

              const command = yield* engine.run(id, {
                command: ['awk', '/^MemTotal:/ { print $2 / 1024 / 1024 }', '/proc/meminfo']
              })

              return Number((yield* readCommandOutput(command)).output)
            })

            const total = yield* Effect.ensuring(booted, Effect.orDie(engine.remove(id)))

            // The kernel keeps some for itself.
            expect(total).toBeGreaterThan(gib * 0.9)
            expect(total).toBeLessThanOrEqual(gib)
          }
        }),
      180_000
    )

    it.effect('resumes a paused VM with its egress binding, files and processes after a restart of its server', () =>
      Effect.gen(function* () {
        const { restart } = yield* EngineUnderTest
        const { machines, machine, binding, flows } = yield* startedMachine
        const detached = yield* machines.shell(machine, detach)
        yield* machines.pause(machine)
        yield* restart
        const resumed = yield* machines.resume(machine, binding('b'))

        expect(yield* machines.shell(machine, stillDetached)).toBe(detached)
        expect(yield* machines.shell(machine, connect)).toBe(`${deciderAnswer}\n`)
        expect(flows).toEqual([
          {
            protocol: 'SMOLMEG2',
            token: 'b'.repeat(64),
            machine: resumed.mediationMachineId,
            parent: noParent,
            destination: '192.0.2.1:443'
          }
        ])
      })
    )

    it.effect('names the VM and its parent for each mediated connection', () =>
      Effect.gen(function* () {
        const { machines, machine: parent, mediationMachineId: parentId, flows } = yield* startedMachine
        const child = yield* machines.branch(parent)
        const childId = (yield* machines.inspect(child)).mediationMachineId

        for (const machine of [parent, child, parent, child])
          expect(yield* machines.shell(machine, connect)).toBe(`${deciderAnswer}\n`)

        const seen = { protocol: 'SMOLMEG2', token: 'a'.repeat(64), destination: '192.0.2.1:443' }
        const ofParent = { ...seen, machine: parentId, parent: noParent }
        const ofChild = { ...seen, machine: childId, parent: parentId }

        expect(childId).not.toBe(parentId)
        expect(flows).toEqual([ofParent, ofChild, ofParent, ofChild])
      })
    )

    it.effect('refuses UDP from a mediated VM', () =>
      Effect.gen(function* () {
        const { machines, machine, flows } = yield* startedMachine
        const { port, received } = yield* udpListener

        // The VM's gateway is this machine's loopback.
        const gateway = (yield* machines.shell(machine, "ip route | awk '/^default/ { print $3 }'")).trim()
        yield* machines.shell(
          machine,
          `for to in "192.0.2.1 123" "${gateway} ${port}"; do echo hello | nc -u -w 1 $to || :; done`
        )

        const refused = { transport: 'udp', action: 'deny' }

        expect(yield* machines.decisions(machine)).toEqual([
          { ...refused, destination: '192.0.2.1:123' },
          { ...refused, destination: `${gateway}:${port}` }
        ])
        expect(received).toEqual([])
        expect(flows).toEqual([])
      })
    )

    it.effect("swaps a reference for its Secret's host in a connection the Engine redirects to Kitman's proxy", () =>
      Effect.gen(function* () {
        const { authority, delayClientHello, destination, flows, get, received } = yield* machineBehindSecretProxy
        const swapped = { host: authority(secretHost), authorization: `Bearer ${planted}` }
        const redirected = { protocol: 'SMOLMEG2', destination }

        expect(yield* get(secretHost, `Bearer ${reference}`)).toBe('reached')

        // The Engine then asks before the VM has named a server.
        yield* delayClientHello
        expect(yield* get(secretHost, `Bearer ${reference}`)).toBe('reached')

        expect(received).toEqual([swapped, swapped])
        expect(flows).toMatchObject([redirected, redirected])
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      "refuses the same reference for another host in a connection the Engine redirects to Kitman's proxy",
      () =>
        Effect.gen(function* () {
          const { authority, destination, flows, get, received, refusals } = yield* machineBehindSecretProxy

          expect(yield* get(otherHost, `Bearer ${reference}`)).toContain('403 Forbidden')
          expect(received).toEqual([])
          expect(yield* refusals).toEqual([
            { reference, host: otherHost, reason: `The Secret may be sent only to ${secretHost}.` }
          ])

          // The host itself is allowed.
          expect(yield* get(otherHost)).toBe('reached')
          expect(received).toEqual([{ host: authority(otherHost), authorization: undefined }])
          expect(flows).toMatchObject([{ destination }, { destination }])
        }).pipe(Effect.provide(BunServices.layer))
    )

    it.effect(
      "keeps a VM's lookups inside once smolvm's own resolver is closed",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(lookupObstacle !== undefined, lookupObstacle)

          const { machines, image, lookups } = yield* engineInOwnNetwork
          const closed = yield* machines.create(image, { allowedHosts: [] })
          const open = yield* machines.create(image)
          yield* machines.start(closed, unusedBinding)
          yield* machines.start(open, unusedBinding)

          expect(yield* machines.shell(closed, asksEachResolver('from-closed.example.org'))).toBe(
            'NXDOMAIN\n'.repeat(8)
          )
          // The same queries from a VM whose resolver is open show that the record holds what leaves a VM.
          yield* machines.shell(open, asksEachResolver('from-open.example.org'))
          expect([...new Set(yield* lookups)]).toEqual(['from-open.example.org'])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 180_000 }
    )

    it.effect(
      'mounts each Harness and `kitman` so that even root in the Environment cannot change them',
      () =>
        Effect.gen(function* () {
          const given = yield* (yield* runnerHarnesses())(['codex', 'pi'])
          const shell = yield* environmentWith(images.alpine, given)

          for (const { source, target } of given.mounts) {
            const [name] = (yield* runCommand('find', [source, '-type', 'f', '-printf', '%P\n'])).split('\n')
            const file = `${target}/${name}`
            const contents = runCommand('sh', ['-c', 'cd "$0" && find . -type f -exec sha256sum {} + | sort', source])
            const before = yield* contents

            // The file is there, so what fails is changing it.
            expect(yield* shell(`test -s ${file} && echo there`)).toMatchObject({ output: 'there\n' })
            expect(yield* shell(changes(target, file))).toMatchObject({ output: '', exit: { exitCode: 0 } })
            expect(yield* shell(`mount -o remount,rw ${target} 2>/dev/null; ${changes(target, file)}`)).toMatchObject({
              output: '',
              exit: { exitCode: 0 }
            })
            expect(yield* contents).toBe(before)
          }
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      'mounts the previous version of a Harness set to it in the next Environment, and leaves the last one as it is',
      () =>
        Effect.gen(function* () {
          let settings = defaultRunnerSettings(true)
          const forEnvironment = yield* runnerHarnesses(Effect.sync(() => settings.previousHarnesses))

          const codexIn = Effect.gen(function* () {
            const given = yield* forEnvironment(['codex'])
            const shell = yield* environmentWith(images.alpine, given)

            return { version: Effect.map(shell(`${given.harnesses.codex?.program} --version`), ({ output }) => output) }
          })

          const { current, previous } = pinnedHarnesses.codex
          const before = yield* codexIn
          expect(yield* before.version).toContain(current.version)

          settings = {
            ...settings,
            previousHarnesses: previousHarnessesAfter(
              settings.previousHarnesses,
              harnessVersionFromFlag('codex=previous')
            )
          }

          const after = yield* codexIn
          expect(yield* after.version).toContain(previous.version)
          expect(yield* before.version).toContain(current.version)
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      "runs every Harness at its pinned version, and `kitman`, from their mounts as the image's own user",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const given = yield* (yield* runnerHarnesses())(PinnedHarnessIds)
          const shell = yield* environmentWith(yield* kitmanImage, given)

          for (const harness of PinnedHarnessIds)
            expect(yield* shell(`${given.harnesses[harness]?.program} --version </dev/null`)).toMatchObject({
              output: expect.stringContaining(pinnedHarnesses[harness].current.version),
              exit: { exitCode: 0 }
            })

          expect(yield* shell(`${given.kitman} --version`)).toMatchObject({
            output: 'dev\n',
            exit: { exitCode: 0 }
          })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      'starts OpenCode without a look for an update, even for a user whose settings ask for updates',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const given = yield* (yield* runnerHarnesses())(['opencode'])
          const shell = yield* environmentWith(yield* kitmanImage, given)
          const { exit, output } = yield* shell(updateCheckOf(given.harnesses.opencode?.program))

          expect(output).toContain('update check skipped')
          expect(exit).toMatchObject({ exitCode: 0 })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      `starts Antigravity ${pinnedHarnesses.antigravity.current.version} in an Environment without a login, where it refuses a broken settings file and asks to sign in with a valid one`,
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const given = yield* (yield* runnerHarnesses())(['antigravity'])
          const shell = yield* environmentWith(yield* kitmanImage, given)
          const agy = given.harnesses.antigravity?.program

          const promptWith = (settings: string) =>
            shell(`echo '${settings}' >/tmp/settings.json
timeout 20 ${agy} --settings /tmp/settings.json -p hello </dev/null 2>&1`)

          expect(yield* shell(`${agy} --version`)).toMatchObject({
            output: `${pinnedHarnesses.antigravity.current.version}\n`,
            exit: { exitCode: 0 }
          })
          expect(yield* shell(`${agy} login --status 2>&1`)).toMatchObject({
            output: expect.stringContaining('not signed in'),
            exit: { exitCode: 1 }
          })

          expect(yield* promptWith('{')).toMatchObject({
            output: expect.stringContaining('--settings must be a JSON object'),
            exit: { exitCode: 1 }
          })
          expect(yield* promptWith('{"colorScheme":"nonsense"}')).toMatchObject({
            output: expect.stringContaining('unrecognized value "nonsense"'),
            exit: { exitCode: 1 }
          })

          // It would wait a minute for the sign-in; `timeout` ends it with 124.
          expect(yield* promptWith('{"colorScheme":"dark"}')).toMatchObject({
            output: expect.stringMatching(/^Authentication required/u),
            exit: { exitCode: 124 }
          })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    for (const harness of harnessesUnderTest)
      it.effect(
        `has ${pinnedHarnesses[harness.id].name} ${pinnedHarnesses[harness.id].current.version} fix a failing test in an Environment with an API key and a fake model`,
        ({ skip }) =>
          Effect.gen(function* () {
            skip(dockerObstacle !== undefined, dockerObstacle)

            const { requests, run, shell } = yield* machineWithHarness(harness)
            yield* shell(failingRepository)

            expect(yield* run('--version')).toContain(pinnedHarnesses[harness.id].current.version)
            yield* run(`${harness.args} 'Fix the failing test'`)

            const last = requests.findLast(({ toolOutputs }) => toolOutputs.length > 0)
            expect(last?.toolOutputs).toEqual([
              expect.stringContaining('greeting failed'),
              expect.stringContaining('greeting passed')
            ])
            expect(new Set(requests.map(({ authorization }) => authorization))).toEqual(new Set([`Bearer ${modelKey}`]))
            expect(yield* shell(`cd ~/repository && ${runsTheTest}`)).toBe('greeting passed\n')
          }).pipe(Effect.provide(BunServices.layer)),
        { timeout: 900_000 }
      )

    it.effect(
      'renews one Codex login from two Environments that share its file and take turns, against a fake sign-in server',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const { signIn, codexInFirst, codexInSecond } = yield* environmentsWithOneLogin('shared')

          for (const codex of [codexInFirst, codexInSecond, codexInFirst]) {
            signIn.expireAccess()
            expect(yield* codex).toMatch(codexWorked)
          }

          expect(signIn.renewals).toEqual([
            { presented: 'fake-refresh-0', answer: 'renewed' },
            { presented: 'fake-refresh-1', answer: 'renewed' },
            { presented: 'fake-refresh-2', answer: 'renewed' }
          ])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      'loses a Codex login that two Environments renew at once from one shared file, against a fake sign-in server',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const { signIn, codexInFirst, codexInSecond } = yield* environmentsWithOneLogin('shared')
          signIn.expireAccess()
          signIn.holdRenewalsUntil(2)
          const atOnce = yield* Effect.all([codexInFirst, codexInSecond], { concurrency: 2 })

          expect(signIn.renewals.slice(0, 2)).toEqual([
            { presented: 'fake-refresh-0', answer: 'renewed' },
            { presented: 'fake-refresh-0', answer: 'refresh_token_reused' }
          ])
          // The other one works too if it reads the file after the first has written it.
          expect(atOnce).toContainEqual(expect.stringMatching(codexWorked))

          signIn.expireAccess()

          for (const codex of [codexInFirst, codexInSecond]) expect(yield* codex).toMatch(codexSignedOut('revoked'))
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      'loses a Codex login that two Environments renew from a copy each, against a fake sign-in server',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const { signIn, codexInFirst, codexInSecond } = yield* environmentsWithOneLogin('copied')
          signIn.expireAccess()

          expect(yield* codexInFirst).toMatch(codexWorked)
          expect(yield* codexInSecond).toMatch(codexSignedOut('already used'))

          signIn.expireAccess()

          expect(yield* codexInFirst).toMatch(codexSignedOut('revoked'))
          expect(signIn.renewals).toEqual([
            { presented: 'fake-refresh-0', answer: 'renewed' },
            { presented: 'fake-refresh-0', answer: 'refresh_token_reused' },
            { presented: 'fake-refresh-1', answer: 'refresh_token_invalidated' }
          ])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      'runs a full-screen terminal under herdr-core in an Environment, to attach to, type into, resize and detach from',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(terminalObstacle !== undefined, terminalObstacle)

          const { core, terminal } = yield* terminalInEnvironment
          const window = yield* core.attach(terminal, smallWindow, '[24 80] 0:.')

          yield* window.type('hello\r')
          yield* window.shows('[24 80] 1:HELLO.')
          yield* window.resize({ cols: 120, rows: 40 })
          yield* window.shows('[40 120] 1:HELLO.')
          expect(yield* window.detach).toBe(0)

          yield* core.attach(terminal, smallWindow, '[24 80] 1:HELLO.')
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 180_000 }
    )

    const interruptions: readonly {
      readonly name: string
      readonly interrupt: (
        given: Effect.Success<typeof terminalInEnvironment>
      ) => Effect.Effect<unknown, Error, EngineUnderTest | BunServices.BunServices>
    }[] = [
      { name: "a restart of the machine's herdr-core", interrupt: ({ core }) => core.restart },
      {
        name: 'a restart of the Engine',
        interrupt: ({ engine }) =>
          Effect.gen(function* () {
            yield* (yield* EngineUnderTest).restart
            yield* engine.list({})
          })
      },
      {
        name: 'a pause of its VM',
        interrupt: ({ engine, id }) => Effect.andThen(engine.pause(id), engine.resume(id))
      }
    ]

    for (const { name, interrupt } of interruptions)
      it.effect(
        `keeps a herdr-core terminal in an Environment through ${name}, to attach to and type into again`,
        ({ skip }) =>
          Effect.gen(function* () {
            skip(terminalObstacle !== undefined, terminalObstacle)

            const given = yield* terminalInEnvironment
            const { core, terminal } = given
            const before = yield* core.attach(terminal, smallWindow, '[24 80] 0:.')
            yield* before.type('before\r')
            yield* before.shows('[24 80] 1:BEFORE.')
            expect(yield* before.detach).toBe(0)

            yield* interrupt(given)

            const after = yield* core.attach(terminal, smallWindow, '[24 80] 1:BEFORE.')
            yield* after.type('after\r')
            yield* after.shows('[24 80] 2:AFTER.')
            expect(yield* after.detach).toBe(0)
          }).pipe(Effect.provide(BunServices.layer)),
        { timeout: 180_000 }
      )

    /** Runs Verifications on the Engine under test, and gives the sizes it reports and the Environments it has left. */
    const verifications = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sizes-' })
      const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
      const sizes: ReportedSize[] = []

      const engine = Context.get(
        yield* Layer.build(
          measuredEngine({ runnerId, file: `${directory}/sizes.json` }).pipe(
            Layer.provide(
              Layer.succeed(SizeReports, {
                report: size =>
                  Effect.sync(() => {
                    const reported = reportedSize(size)

                    if (reported !== undefined) sizes.push(reported)
                  })
              })
            )
          )
        ),
        Engine
      )

      const { verify, sync } = yield* verifyingOn(engine, {
        files: yield* EngineFilesUnderTest,
        image: yield* kitmanImage,
        runnerId
      })

      return { verify, sync, sizes, left: engine.list({ runnerId }), engine, runnerId }
    })

    /** The evidence of a Verification, with only whether each check took time. */
    const untimed = ({ evidence }: Pick<WorkUnitOutcome, 'evidence'>) =>
      [evidence?.head, evidence?.baseline].map(tree => ({
        ...tree,
        checks: tree?.checks.map(({ durationMs, ...check }) => ({ ...check, timed: durationMs > 0 }))
      }))

    const machineOf32Gib = { cores: 24, totalMemoryBytes: 32 * 1024 ** 3 }

    /** What one Verification may use on such a machine with every setting on `auto`, for which a VM gets 5 GiB. */
    const defaultBudget = verificationBudget({
      ...machineOf32Gib,
      computeConcurrency: autoComputeConcurrency(machineOf32Gib.cores, machineOf32Gib.totalMemoryBytes)
    })

    /** An origin with this checkout's last commit as `main`, and a `feature` that adds a file oxlint refuses. */
    const kitmanOrigin = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const url = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-linted-' })

      const git = (...args: readonly string[]) =>
        runCommand('git', ['-C', url, '-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', ...args])

      const commit = (name: string, content: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${url}/${name}`, content)
          yield* git('add', name)
          yield* git('commit', '--quiet', '-m', name)
        })

      yield* git('init', '--quiet', '--initial-branch', 'main')
      yield* git('fetch', '--quiet', `${import.meta.dirname}/../../..`, 'HEAD')
      yield* git('reset', '--quiet', '--hard', 'FETCH_HEAD')
      yield* commit('.tool-versions', 'bun 1.5.0\n')
      yield* git('checkout', '--quiet', '-b', 'feature')
      yield* commit('packages/core/src/planted.ts', 'export const planted = (given: unknown) => given\n')

      return { url, feature: (yield* git('rev-parse', 'HEAD')).trim() }
    })

    it.effect(
      "runs a Verification's checks in an Environment of their own with the evidence srt gives them, and measures its setup and each check",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, sizes, left } = yield* verifications

          const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
            { name: 'passes', command: 'cat app/VERSION' },
            { name: 'fails', command: 'echo broken >&2; exit 3' }
          ])

          const inVm = yield* verify(work)
          const inSrt = yield* verify(work, { in: 'srt' })

          expect(inVm.evidence?.head.checks).toMatchObject([
            { name: 'passes', status: 'passed', exitCode: 0 },
            { name: 'fails', status: 'failed', exitCode: 3, outputTail: 'broken\n' }
          ])
          expect(untimed(inVm)).toEqual(untimed(inSrt))
          expect(yield* left).toEqual([])

          yield* Effect.sync(() => sizes.length).pipe(
            Effect.repeat({ until: count => count === 6, schedule: Schedule.spaced('100 millis') }),
            Effect.timeout('20 seconds')
          )

          const sized = [{ kind: 'setup' }, { kind: 'check', check: 'passes' }, { kind: 'check', check: 'fails' }]
          expect(sizes.map(size => size.work)).toEqual([...sized, ...sized])

          for (const size of sizes) expect(size).toMatchObject({ workUnitId: work.id, repoBindingId: 'repo-1' })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    // It installs Kitman's dependencies four times, which takes minutes, so only `test:environments` runs it.
    if (required)
      it.effect(
        "lints Kitman's own repository with oxlint in an Environment of the default size, with the result srt gives",
        ({ skip }) =>
          Effect.gen(function* () {
            skip(dockerObstacle !== undefined, dockerObstacle)
            const { verify } = yield* verifications
            const origin = yield* kitmanOrigin

            const work = {
              ...checkedWork(origin, [{ name: 'lint', command: 'bun run lint:code' }]),
              // Another suite on this machine stops the processes of a Work Unit with the id it shares.
              id: `lint-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
            }

            const options = { budget: defaultBudget, resolveChecks: () => Effect.succeed({ checks: work.checks }) }
            const inVm = yield* verify(work, options)

            expect(inVm.failureSummary).toBeUndefined()
            expect(inVm.evidence).toMatchObject({
              head: {
                checks: [
                  {
                    status: 'failed',
                    exitCode: 1,
                    outputTail: expect.stringContaining('packages/core/src/planted.ts:1:')
                  }
                ]
              },
              baseline: { checks: [{ status: 'passed', exitCode: 0 }] }
            })
            expect(untimed(inVm)).toEqual(untimed(yield* verify(work, { ...options, in: 'srt' })))
          }).pipe(Effect.provide(BunServices.layer)),
        { timeout: 1_200_000 }
      )

    it.effect(
      "gives a check in an Environment the tools only version files name and a clean checkout, and nothing of this machine's home directory",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const fs = yield* FileSystem.FileSystem
          const { verify } = yield* verifications

          const home = yield* fs.makeTempDirectoryScoped({
            directory: yield* Config.String('HOME'),
            prefix: '.kitman-test-'
          })

          yield* fs.writeFileString(`${home}/secret`, 'of this machine')

          const origin = yield* checkedOrigin({
            main: {},
            feature: { '.tool-versions': 'jq 1.8.2\nnode 26.15.1\n' }
          })

          const outcome = yield* verify(
            checkedWork(origin, [
              { name: 'tools', command: 'jq --version && node --version' },
              { name: 'clean', command: 'git status --porcelain && git rev-parse HEAD' },
              { name: 'home', command: `cat ${home}/secret` },
              { name: 'network', command: 'curl -sS --max-time 10 https://unlisted.example.com' }
            ])
          )

          const refused = (yield* (yield* EgressUnderTest).log)
            .split('\n')
            .filter(line => line.includes('"unlisted.example.com"'))

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'tools', status: 'passed', outputTail: 'jq-1.8.2\nv26.15.1\n' },
            { name: 'clean', status: 'passed', outputTail: `${origin.feature}\n` },
            { name: 'home', status: 'failed', outputTail: expect.stringContaining('No such file') },
            { name: 'network', status: 'failed' }
          ])
          expect(refused).not.toEqual([])

          for (const line of refused)
            expect(decodeJsonStringSync(line)).toMatchObject({
              event: 'egress_refused',
              host: 'unlisted.example.com',
              port: 443,
              reason: 'not_allowed'
            })
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect.each(['node-pnpm', 'python-uv', 'dotnet'])(
      'installs and tests the %s project of the research in an Environment with nothing set',
      (type, { skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left } = yield* verifications
          const { steps, ...origin } = yield* researchedProject(type)

          const outcome = yield* verify({
            ...checkedWork(
              origin,
              steps.flatMap(({ step, command }) => (step === 'build' ? [] : [{ name: step, command }]))
            ),
            id: `${type}-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
          })

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'install', status: 'passed' },
            { name: 'test', status: 'passed' }
          ])
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      "runs a Verification's next check after one that removes its files, on dependencies its Bun install left unlinked",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify } = yield* verifications

          const origin = yield* checkedOrigin({
            main: {},
            feature: { ...unlinkedWorkspace(unlinkOnce), '.tool-versions': 'bun 1.5.0\n' }
          })

          const outcome = yield* verify(
            checkedWork(origin, [
              { name: 'removes', command: 'rm -rf "$KITMAN_RUN_FILES_DIR"' },
              { name: 'closes', command: 'chmod 000 "$KITMAN_RUN_FILES_DIR"' },
              resolvesKit
            ])
          )

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'removes', status: 'passed' },
            { name: 'closes', status: 'passed' },
            { name: 'resolves', status: 'passed' }
          ])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect(
      'leaves no Environment after a Verification that is cancelled, or whose check times out',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left, sizes } = yield* verifications

          const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
            { name: 'slow', command: 'sleep 600' },
            { name: 'next', command: '! grep -lzx "60[0]" /proc/[0-9]*/cmdline' }
          ])

          const timedOut = yield* verify(work, { checkTimeout: '3 seconds' })

          expect(timedOut.evidence?.head.checks).toMatchObject([
            { name: 'slow', status: 'failed', outputTail: 'Timed out' },
            { name: 'next', status: 'passed' }
          ])
          expect(yield* left).toEqual([])

          const cancelled = { ...work, id: `${work.id}-cancelled` }
          const running = yield* Effect.forkChild(verify(cancelled))

          // The setup's size is finished once the check starts.
          yield* Effect.sync(() => sizes.some(size => size.workUnitId === cancelled.id)).pipe(
            Effect.repeat({ until: measured => measured, schedule: Schedule.spaced('100 millis') }),
            Effect.timeout('60 seconds')
          )
          expect(yield* left).toHaveLength(1)
          yield* Fiber.interrupt(running)
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    /** Says how often it ran in its Environment, after 40 lines over 20 seconds. */
    const counts = `echo ran >>/var/tmp/runs
for line in $(seq 40); do echo "line $line"; sleep 0.5; done
echo "runs $(wc -l </var/tmp/runs)"`

    const wholeOutput = [...Array.from({ length: 40 }, (_, line) => `line ${line + 1}`), 'runs 1', ''].join('\n')

    /** Waits until `counts` has run for 2 seconds in the only Environment of a Runner. */
    const countingIn = (runnerId: string) =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const [environment] = yield* engine.list({ runnerId, kind: 'check' })
        const { id } = yield* Effect.fromNullishOr(environment)
        yield* engine.readFile(id, '/var/tmp/runs', 1024)

        return id
      }).pipe(
        Effect.retry(Schedule.spaced('200 millis')),
        Effect.timeout('2 minutes'),
        Effect.tap(() => Effect.sleep('2 seconds'))
      )

    it.effect(
      "ends a Verification's check with its whole output, run once, after its Runner is killed with SIGKILL and starts again",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const fs = yield* FileSystem.FileSystem
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const engine = yield* Engine
          const { socket } = yield* EngineFilesUnderTest
          const { files: egress } = yield* EgressUnderTest
          const image = yield* kitmanImage
          const origin = yield* checkedOrigin({ main: {}, feature: {} })
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-killed-' })
          const created = `${home}/created`
          const completion = `${home}/completion.json`
          // The Runner stops every process on this machine that is marked with the id.
          const workUnitId = `verification-${process.pid}`

          const startRunner = spawner.spawn(
            ChildProcess.make(
              process.execPath,
              [
                `${import.meta.dirname}/runner-process.fixture.ts`,
                home,
                socket,
                egress.socket,
                image,
                origin.url,
                origin.feature,
                workUnitId,
                counts,
                created,
                completion
              ],
              { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }
            )
          )

          const killed = yield* startRunner
          const environment = yield* countingIn('runner-1')
          yield* killed.kill({ killSignal: 'SIGKILL' })
          expect(yield* engine.list({ runnerId: 'runner-1', kind: 'check' })).toMatchObject([
            { id: environment, state: 'running' }
          ])

          yield* startRunner

          const completed = yield* fs
            .readFileString(completion)
            .pipe(Effect.retry(Schedule.spaced('200 millis')), Effect.timeout('3 minutes'))

          expect(decodeJsonStringSync(completed)).toMatchObject({
            workUnitId,
            outcome: { evidence: { head: { checks: [{ name: 'counts', status: 'passed', outputTail: wholeOutput }] } } }
          })
          expect(yield* fs.readFileString(created)).toBe(`${environment}\n`)
          expect(yield* engine.list({ runnerId: 'runner-1' })).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect(
      "ends a Verification's check with its whole output, run once, after its Engine restarts",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left, runnerId } = yield* verifications

          const work = checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
            { name: 'counts', command: counts }
          ])

          const running = yield* Effect.forkChild(verify(work))
          yield* countingIn(runnerId)
          yield* (yield* EngineUnderTest).restart

          expect((yield* Fiber.join(running)).evidence?.head.checks).toMatchObject([
            { name: 'counts', status: 'passed', outputTail: wholeOutput }
          ])
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect(
      "runs a Verification's next check after one that ends the Environment's Docker",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left } = yield* verifications

          const outcome = yield* verify(
            checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), [
              { name: 'kills', command: killDocker },
              { name: 'next', command: 'cat feature.txt' }
            ])
          )

          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'kills', status: 'passed', outputTail: expect.stringMatching(/no Docker\n$/u) },
            { name: 'next', status: 'passed', outputTail: 'new\n' }
          ])
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    /** Verifies a project that holds `files`, by branch, with `checks`. */
    const verifyingProject = Effect.fnUntraced(function* (
      files: Parameters<typeof checkedOrigin>[0],
      checks: Parameters<typeof checkedWork>[1]
    ) {
      const { verify, left } = yield* verifications
      const work = checkedWork(yield* checkedOrigin(files), [])
      const verified = verify(work, { resolveChecks: () => Effect.succeed({ checks }) })

      return { verified, left }
    })

    const projectConfig = (profile: string) => ({
      'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'\n\nexport default defineRepository(${profile})\n`
    })

    it.effect(
      "runs a check in the image a project names by digest, with that image's tools, and names Docker as missing there",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const main = projectConfig(
            `{ network: ['listed.example.com'], sandbox: { image: '${images.jenkinsAgent}' } }`
          )

          const java = {
            name: 'java',
            command: 'command -v java && java -version && id -un && cat feature.txt && getent hosts listed.example.com'
          }

          const { verified, left } = yield* verifyingProject({ main, feature: {} }, [java])
          const outcome = yield* verified

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            {
              name: 'java',
              status: 'passed',
              outputTail: expect.stringMatching(
                /^\/opt\/java\/openjdk\/bin\/java\nopenjdk .*\njenkins\nnew\n198\.18\.0\.2 +listed\.example\.com\n$/su
              )
            }
          ])

          const needing = yield* verifyingProject({ main, feature: {} }, [{ name: 'containers', command: 'docker ps' }])

          expect(yield* needing.verified).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining('The check containers needs Docker')
          })
          expect(yield* left).toEqual([])
          expect(yield* needing.left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect(
      "builds a project's image once from the base branch's Dockerfile and files, whatever the change makes of them",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const fs = yield* FileSystem.FileSystem

          const dockerfile = (branch: string) =>
            [
              `FROM ${images.git}`,
              'COPY app/VERSION /project-version',
              `RUN echo of-${branch} >/project-branch && useradd --create-home --uid 1000 dev`,
              'USER dev',
              ''
            ].join('\n')

          const { verified, left } = yield* verifyingProject(
            {
              main: {
                ...projectConfig("{ network: ['mirror.gcr.io'], sandbox: { dockerfile: 'dev.Dockerfile' } }"),
                'dev.Dockerfile': dockerfile('base')
              },
              feature: { 'dev.Dockerfile': dockerfile('change'), 'app/VERSION': '2\n' }
            },
            [{ name: 'made', command: 'cat /project-branch /project-version app/VERSION && id -un' }]
          )

          const passed = [{ name: 'made', status: 'passed', outputTail: 'of-base\n1\n2\ndev\n' }]
          const outcome = yield* verified
          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject(passed)

          const directory = `${(yield* EngineFilesUnderTest).images}/projects/repo-1`

          const archives = Effect.gen(function* () {
            const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.tar'))

            return yield* Effect.forEach(names, name =>
              Effect.map(fs.stat(`${directory}/${name}`), ({ ino }) => ({ name, ino }))
            )
          })

          const kept = yield* archives
          expect(kept).toHaveLength(1)
          expect((yield* verified).evidence?.head.checks).toMatchObject(passed)
          expect(yield* archives).toEqual(kept)
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    it.effect(
      "says what a project's image is missing: glibc in Alpine, git and a normal user together, or this machine's architecture",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)

          const refusalIn = Effect.fnUntraced(function* (main: Readonly<Record<string, string>>) {
            const { verified, left } = yield* verifyingProject({ main, feature: {} }, [
              { name: 'runs', command: 'true' }
            ])

            const { status, failureSummary } = yield* verified

            expect(status).toBe('failed')
            expect(yield* left).toEqual([])

            return failureSummary
          })

          const refusalOf = (image: EnvironmentImage) => refusalIn(projectConfig(`{ sandbox: { image: '${image}' } }`))

          expect(yield* refusalOf(images.alpine)).toMatch(
            /missing glibc.*Alpine or other musl image.*as a container in the default image/su
          )
          expect(yield* refusalOf(images.curl)).toMatch(
            /missing git and a normal user.*RUN apt-get update && apt-get install -y git\nRUN useradd .*\nUSER dev$/su
          )

          expect(
            yield* refusalIn({
              ...projectConfig("{ network: ['mirror.gcr.io'], sandbox: { dockerfile: 'dev.Dockerfile' } }"),
              'dev.Dockerfile': `FROM ${images.curl}\nRUN rm "$(command -v setsid)"\n`
            })
          ).toMatch(/missing git, a normal user.* and `setsid`\..*apt-get install -y git util-linux\n/su)

          expect(yield* refusalOf(images.binfmt)).toMatch(/missing a shell.*glibc, git, a CA store and a normal user/su)

          expect(yield* refusalOf(EnvironmentImage.make(`127.0.0.1:5000/acme/dev@sha256:${'0'.repeat(64)}`))).toMatch(
            /cannot be started: .*private or loopback address/su
          )

          if (process.arch === 'x64')
            expect(yield* refusalOf(images.alpineArm64)).toMatch(/another CPU architecture.*linux\/amd64/su)
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    const changesFiles = 'echo 2 >app/VERSION; echo added >added.txt; rm feature.txt'

    const threeChanged = ['A\tadded.txt', 'M\tapp/VERSION', 'D\tfeature.txt']

    it.effect(
      "pushes what a base sync's after-merge changed in an Environment, without what its setup left",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { sync, left } = yield* verifications

          const origin = yield* checkedOrigin({
            main: declaringCommands({
              setup: 'echo left >left.txt; echo by setup >>secret.txt',
              'after-merge': `grep -q left left.txt && test "$(cat secret.txt)" = "of another Run" || exit 9
${changesFiles}; true`
            }),
            feature: {}
          })

          expect(yield* sync(syncWork(origin))).toMatchObject({ status: 'completed', cleanSync: 'merged' })
          expect(yield* origin.changed('synced')).toEqual(threeChanged)
          expect(yield* origin.git('show', 'synced:app/VERSION', 'synced:added.txt')).toBe('2\nadded')
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    it.effect(
      'pushes what a command Step changed in an Environment, and nothing when it fails',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left } = yield* verifications

          const origin = yield* checkedOrigin({
            main: declaringCommands({ works: changesFiles, fails: `${changesFiles}; exit 3` }),
            feature: {}
          })

          const commanded = (run: string) =>
            verify({ ...checkedWork(origin, []), id: `command-${run}`, command: { run, branch: run } })

          const worked = yield* commanded('works')
          expect(worked.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 0 })
          expect(worked.evidence?.pushed).toBe(yield* origin.git('rev-parse', 'works'))
          expect(yield* origin.changed('works')).toEqual(threeChanged)

          const failed = yield* commanded('fails')
          expect(failed.evidence?.commanded).toMatchObject({ status: 'exited', exitCode: 3 })
          expect(failed.evidence?.pushed).toBeUndefined()
          expect(yield* origin.branches).not.toContain('fails')
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    it.effect(
      'measures two revisions in one Environment, with the metrics srt gives',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left } = yield* verifications
          const origin = yield* checkedOrigin({ main: {}, feature: {} })

          const work = {
            ...checkedWork(origin, []),
            measure: {
              base: 'origin/main',
              plan: {
                prepare: 'ls >files',
                command: `echo "{\\"files\\": $(wc -l <files)}"`,
                warmup: 1,
                metrics: [{ name: 'wall_ms', direction: 'lower', role: 'primary' }]
              },
              samples: 2,
              calibrate: true
            }
          } satisfies Parameters<typeof verify>[0]

          const inVm = yield* verify(work)
          const inSrt = yield* verify(work, { in: 'srt' })

          const side = (files: number, peak = {}) =>
            Array.from({ length: 2 }, () => ({
              files,
              wall_ms: expect.any(Number),
              cpu_ms: expect.any(Number),
              ...peak
            }))

          const peak = { peak_rss_kb: expect.any(Number) }

          expect(inVm.evidence).toEqual({
            head: { revision: origin.feature, tree: expect.any(String), checks: [] },
            measurement: { base: side(2, peak), head: side(3, peak), baseAgain: side(2, peak) }
          })
          expect(inSrt.evidence).toMatchObject(inVm.evidence === undefined ? {} : { head: inVm.evidence.head })
          // This machine may have no `time` program.
          expect(inSrt.evidence?.measurement).toMatchObject({ base: side(2), head: side(3), baseAgain: side(2) })
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    /** Its base branch gives the check `database` a Postgres; its setup keeps what images Docker had before that. */
    const usesPostgres = {
      main: {
        'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database', 'again'] }] }
})
`,
        '.devcontainer/devcontainer.json': '{ "postCreateCommand": "docker image ls >../images-at-setup" }'
      },
      feature: {}
    }

    const tables = `docker run --rm --network host ${CheckPostgresImage} psql "$POSTGRES_URL" --tuples-only --no-align --quiet --command`

    it.effect(
      "gives a Verification's checks a Postgres from Docker Hub in their Environment, empty again for the baseline, makes nothing in this machine's Docker, and refuses a registry that is not listed",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left, runnerId } = yield* verifications
          const id = `postgres-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
          const madeHere = yield* machineDockerWatch([id, runnerId])

          const outcome = yield* verify(
            { ...checkedWork(yield* checkedOrigin(usesPostgres), []), id },
            {
              resolveChecks: () =>
                Effect.succeed({
                  checks: [
                    { name: 'before', command: 'wc -l <../images-at-setup' },
                    {
                      name: 'database',
                      command: `${tables} "select count(*) from pg_tables where schemaname = 'public'" && ${tables} 'create table written (at vector(3))'`
                    },
                    { name: 'again', command: `${tables} 'select count(*) from written'` },
                    { name: 'none', command: 'echo "${POSTGRES_URL-none}"' },
                    { name: 'pulled', command: 'docker image ls --digests --no-trunc' },
                    { name: 'unlisted', command: `docker pull ${images.alpine}` }
                  ]
                })
            }
          )

          expect(outcome.failureSummary).toBeUndefined()

          const expected = [
            // The heading alone.
            { name: 'before', status: 'passed', outputTail: '1\n' },
            { name: 'database', status: 'passed', outputTail: '0\n' },
            { name: 'again', status: 'passed', outputTail: '0\n' },
            { name: 'none', status: 'passed', outputTail: 'none\n' },
            {
              name: 'pulled',
              status: 'passed',
              outputTail: expect.stringMatching(
                new RegExp(`^pgvector/pgvector +.*${CheckPostgresImage.split('@')[1]}`, 'mu')
              )
            },
            {
              name: 'unlisted',
              status: 'failed',
              outputTail: expect.stringMatching(/connection reset by peer.*Docker was refused mirror\.gcr\.io/su)
            }
          ]

          expect(outcome.evidence?.head.checks).toMatchObject(expected)
          expect(outcome.evidence?.baseline?.checks.slice(1, 3)).toMatchObject(expected.slice(1, 3))
          expect(yield* madeHere.made).toEqual([])
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect(
      "starts a repository's second Environment from a snapshot of its base branch, with its tools and packages, whose Postgres answers in under 5 seconds of its restore's start",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { engine, runnerId, left } = yield* verifications
          const files = yield* EngineFilesUnderTest
          const answeredAfter: number[] = []
          let saves = 0

          /** What asks, as soon as a restored Environment for checks started, until its Postgres answers. */
          const asked = `until docker exec $(docker ps --quiet) psql --host 127.0.0.1 --username postgres --command 'select 1'; do sleep 0.05; done`
          /** When the restore of each Environment for checks began. */
          const restored = new Map<string, number>()

          const watched: EngineValue = {
            ...engine,
            save: (environment, file) =>
              Effect.tap(engine.save(environment, file), () => Effect.sync(() => void (saves += 1))),
            restore: (file, spec) =>
              Effect.gen(function* () {
                const startedAt = performance.now()
                const environment = yield* engine.restore(file, spec)

                if (environment.work.kind === 'check') restored.set(environment.id, startedAt)

                return environment
              }),
            start: environment =>
              Effect.gen(function* () {
                yield* engine.start(environment)
                const startedAt = restored.get(environment)

                if (startedAt === undefined) return
                yield* engine.run(environment, { command: ['sh', '-c', asked] }).pipe(
                  Effect.flatMap(command => Effect.provideService(readCommandOutput(command), Engine, engine)),
                  Effect.orDie
                )
                answeredAfter.push(performance.now() - startedAt)
              })
          }

          const snapshots = yield* makeEnvironmentSnapshots({ directory: files.snapshots })
          const { verify } = yield* verifyingOn(watched, { files, image: yield* kitmanImage, runnerId, snapshots })

          /** Notes how much of an earlier one's it meets in Docker, and leaves some there itself. */
          const setup = [
            'mkdir -p node_modules',
            'until docker info >/dev/null 2>&1; do sleep 0.1; done',
            'echo installed beside $({ docker ps --all --quiet --filter label=helper; docker network ls --quiet --filter label=helper; docker volume ls --quiet --filter label=helper; } | wc -l) >>node_modules/log',
            'docker network create --label helper helpers-$$',
            'docker volume create --label helper helper-$$',
            `docker run --detach --label helper --network helpers-$$ --volume helper-$$:/data ${CheckPostgresImage} sleep 600`
          ].join(' && ')

          const origin = yield* checkedOrigin({
            main: {
              'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: '${setup}' },
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})
`,
              '.gitignore': 'node_modules\n',
              '.tool-versions': 'jq 1.8.2\n'
            },
            feature: {}
          })

          const verified = (id: string) =>
            verify(
              { ...checkedWork(origin, []), id },
              {
                budget: defaultBudget,
                resolveChecks: () =>
                  Effect.succeed({
                    checks: [
                      {
                        name: 'database',
                        command: `docker run --rm --network host ${CheckPostgresImage} psql "$POSTGRES_URL" --tuples-only --no-align --command 'select 1'`
                      },
                      { name: 'tools', command: 'jq --version' },
                      { name: 'packages', command: 'cat node_modules/log' },
                      { name: 'clean', command: 'git status --porcelain && git rev-parse HEAD' }
                    ]
                  })
              }
            )

          const expected = (packages: string) => [
            { name: 'database', status: 'passed', outputTail: '1\n' },
            { name: 'tools', status: 'passed', outputTail: 'jq-1.8.2\n' },
            { name: 'packages', status: 'passed', outputTail: packages },
            { name: 'clean', status: 'passed', outputTail: `${origin.feature}\n` }
          ]

          expect((yield* verified('first')).evidence?.head.checks).toMatchObject(expected('installed beside 0\n'))
          expect(answeredAfter).toEqual([])

          const fs = yield* FileSystem.FileSystem

          yield* Effect.map(fs.readDirectory(files.snapshots, { recursive: true }), names =>
            names.some(name => name.endsWith('/about.json'))
          ).pipe(
            Effect.repeat({ until: built => built, schedule: Schedule.spaced('1 second') }),
            Effect.timeout('5 minutes')
          )

          expect((yield* verified('second')).evidence?.head.checks).toMatchObject(
            expected('installed beside 0\ninstalled beside 0\n')
          )
          expect(answeredAfter).toHaveLength(1)

          // As below, only `test:environments` measures it.
          if (required) expect(answeredAfter[0]).toBeLessThan(5000)

          expect(saves).toBe(1)
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 900_000 }
    )

    /** The line of a PEM block that no other has: it holds the serial number of a certificate, or a part of a key. */
    const ownLine = (pem: string) => pem.trim().split('\n')[1] ?? ''

    /**
     * Runs Verifications whose Egress finds `trusted.test` on this machine, behind a certificate of their Runner's
     * authority. `held` says what of the authority the files of each Environment had as it was removed, and `containers`
     * which its Docker ran before and after it came to trust the certificate.
     */
    const verificationsBehindAuthority = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const files = yield* EngineFilesUnderTest
      const machines = yield* Machines
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kegr-' })
      const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
      const authorityDirectory = `${directory}/authority`
      const authority = yield* runnerAuthority(authorityDirectory)
      const { port, digest } = yield* hostBehindAuthority('trusted.test', authority)
      const egressFiles = egressFilesIn(`${directory}/egress`)
      yield* fs.makeDirectory(egressFiles.directory)

      yield* startEgress({
        files: egressFiles,
        port: yield* freePort(`egress-${runnerId}`),
        lookup: host => (host === 'trusted.test' ? Effect.succeed(['127.0.0.1']) : machineLookup(host)),
        // The server listens on this machine's loopback, which Egress otherwise never reaches.
        addressGuard: { allowedDomains: ['127.0.0.1'] },
        report: () => Effect.void
      })

      const engine = Context.get(
        yield* Layer.build(engineLayer(files.socket, egressControl(egressFiles.socket))),
        Engine
      )

      const held: { readonly kind: string; readonly certificate: boolean; readonly key: boolean }[] = []
      const containers: { readonly before: string; readonly after: string }[] = []

      const asRoot = (environment: string, script: string) => Effect.orDie(machines.shell(environment, script, '0'))

      const holds = (environment: string, pem: string) =>
        asRoot(
          environment,
          `if grep -rqsF --exclude-dir=proc --exclude-dir=sys --devices=skip -e '${ownLine(pem)}' /; then echo held; fi`
        ).pipe(Effect.map(said => said !== ''))

      const running = (environment: string) =>
        asRoot(
          environment,
          "! command -v docker >/dev/null || docker ps --quiet | xargs -r docker inspect --format '{{.Id}} {{.State.StartedAt}}'"
        )

      const watched: EngineValue = {
        ...engine,
        trust: (environment, certificate) =>
          Effect.gen(function* () {
            const before = yield* running(environment)
            yield* engine.trust(environment, certificate)
            containers.push({ before, after: yield* running(environment) })
          }),
        remove: environment =>
          Effect.gen(function* () {
            const listed = (yield* engine.list({ runnerId })).find(({ id }) => id === environment)

            if (listed?.state === 'running')
              held.push({
                kind: listed.work.kind,
                certificate: yield* holds(environment, authority.certificate),
                key: yield* holds(environment, authority.key)
              })

            yield* engine.remove(environment)
          })
      }

      const snapshotDirectory = `${files.snapshots}/${runnerId}`
      const snapshots = yield* makeEnvironmentSnapshots({ directory: snapshotDirectory })

      const { verify } = yield* verifyingOn(watched, {
        files,
        image: yield* kitmanImage,
        runnerId,
        snapshots,
        hosts: [`trusted.test:${port}`],
        authorityDirectory
      })

      const snapshotBuilt = Effect.map(fs.readDirectory(snapshotDirectory, { recursive: true }), names =>
        names.some(name => name.endsWith('/about.json'))
      ).pipe(
        Effect.repeat({ until: built => built, schedule: Schedule.spaced('1 second') }),
        Effect.timeout('8 minutes')
      )

      return {
        verify,
        snapshotBuilt,
        held,
        containers,
        host: `trusted.test:${port}`,
        digest,
        left: engine.list({ runnerId })
      }
    })

    it.effect(
      "has curl, git, Node, Python and Docker accept a certificate of the Runner's authority, from the image and from a snapshot that does not hold it, and keeps the authority's key out",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, snapshotBuilt, held, containers, host, digest, left } = yield* verificationsBehindAuthority

          const origin = yield* checkedOrigin({
            main: {
              'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: 'docker info --format installed' },
  checks: { docker: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['docker'] }] }
})
`,
              '.tool-versions': 'node 26.15.1\npython 3.14.11\n'
            },
            feature: {}
          })

          const verified = (id: string) =>
            Effect.gen(function* () {
              const outcome = yield* verify(
                { ...checkedWork(origin, []), id },
                {
                  resolveChecks: () =>
                    Effect.succeed({
                      checks: [
                        { name: 'curl', command: `curl --fail --silent --show-error https://${host}/` },
                        // Neither reads a variable: the system store alone has the certificate.
                        { name: 'store', command: `env --ignore-environment curl -fsS https://${host}/` },
                        { name: 'git', command: `git ls-remote https://${host}/repository.git refs/heads/main` },
                        {
                          name: 'node',
                          command: `node --eval "fetch('https://${host}/').then(answer => answer.text()).then(console.log)"`
                        },
                        {
                          name: 'python',
                          command: `python -c "from urllib.request import urlopen; print(urlopen('https://${host}/').read().decode())"`
                        },
                        {
                          name: 'docker',
                          command: `docker pull --quiet ${host}/served && docker image ls --digests --format '{{.Digest}}' ${host}/served`
                        }
                      ]
                    })
                }
              )

              expect(outcome.failureSummary).toBeUndefined()
              expect(outcome.evidence?.head.checks).toMatchObject([
                { name: 'curl', status: 'passed', outputTail: trustedAnswer },
                { name: 'store', status: 'passed', outputTail: trustedAnswer },
                { name: 'git', status: 'passed', outputTail: expect.stringMatching(/^1{40}\trefs\/heads\/main$/mu) },
                { name: 'node', status: 'passed', outputTail: `${trustedAnswer}\n` },
                { name: 'python', status: 'passed', outputTail: `${trustedAnswer}\n` },
                { name: 'docker', status: 'passed', outputTail: `${host}/served:latest\n${digest}\n` }
              ])
            })

          yield* verified('first')

          yield* snapshotBuilt

          yield* verified('second')

          // A snapshot is built in one Environment, and tried in another.
          const given = { kind: 'check', certificate: true, key: false }
          const prepared = { kind: 'preparation', certificate: false, key: false }
          expect(held).toEqual([given, prepared, prepared, given])

          const [fromImage, fromSnapshot] = containers
          expect(fromImage).toEqual({ before: '', after: '' })
          expect(fromSnapshot?.before).toMatch(/^[0-9a-f]{64} \S+\n$/u)
          expect(fromSnapshot?.after).toBe(fromSnapshot?.before)
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 1_200_000 }
    )

    it.effect(
      "has the Java and curl of a project's own image, which runs as a normal user, accept a certificate of the Runner's authority",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, held, host } = yield* verificationsBehindAuthority

          const get = `public class Get { public static void main(String[] args) throws Exception {
  System.out.println(new String(new java.net.URL(args[0]).openStream().readAllBytes()));
} }`

          const origin = yield* checkedOrigin({
            main: { ...projectConfig(`{ sandbox: { image: '${images.jenkinsAgent}' } }`), 'Get.java': get },
            feature: {}
          })

          const outcome = yield* verify(checkedWork(origin, []), {
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  { name: 'user', command: 'id --user --name' },
                  { name: 'curl', command: `curl --fail --silent --show-error https://${host}/` },
                  { name: 'java', command: `java Get.java https://${host}/` }
                ]
              })
          })

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'user', status: 'passed', outputTail: 'jenkins\n' },
            { name: 'curl', status: 'passed', outputTail: trustedAnswer },
            { name: 'java', status: 'passed', outputTail: expect.stringContaining(trustedAnswer) }
          ])
          // The snapshot's Environment may be removed first.
          expect(held.filter(({ kind }) => kind === 'check')).toEqual([
            { kind: 'check', certificate: true, key: false }
          ])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect(
      "builds and starts a pipeline check's container in its Environment, leaves none for the baseline's, and makes nothing in this machine's Docker",
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify, left, runnerId } = yield* verifications
          const id = `pipeline-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
          const madeHere = yield* machineDockerWatch([id, runnerId])

          const origin = yield* checkedOrigin({
            main: { Dockerfile: 'FROM alpine:3.22\nRUN echo built >/built\n' },
            feature: {}
          })

          const starts =
            'docker build --quiet --tag app . >/dev/null && docker run --detach --name app --volume data:/data app sleep 600 >/dev/null && docker exec app cat /built'

          const outcome = yield* verify(
            { ...checkedWork(origin, []), id },
            {
              resolveChecks: () =>
                Effect.succeed({
                  checks: [
                    { name: 'passes', command: starts, pipeline: true },
                    { name: 'fails', command: `${starts}; ! cat feature.txt`, pipeline: true },
                    { name: 'after', command: 'docker ps --all --quiet; docker volume ls --quiet' }
                  ]
                })
            }
          )

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'passes', status: 'passed', outputTail: 'built\n' },
            { name: 'fails', status: 'failed', outputTail: 'built\nnew\n' },
            { name: 'after', status: 'passed', outputTail: '' }
          ])
          expect(outcome.evidence?.baseline?.checks).toMatchObject([
            { name: 'fails', status: 'passed', outputTail: expect.stringMatching(/^built\n/u) },
            { name: 'after', status: 'passed' }
          ])
          expect(yield* madeHere.made).toEqual([])
          expect(yield* left).toEqual([])
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 600_000 }
    )

    it.effect(
      'ends a check in an Environment that makes no progress, however busy its Postgres is',
      ({ skip }) =>
        Effect.gen(function* () {
          skip(dockerObstacle !== undefined, dockerObstacle)
          const { verify } = yield* verifications

          const busy =
            'docker exec --detach "$(docker ps --quiet)" sh -c "while :; do :; done" && exec sleep 600 >/dev/null'

          const stalled = yield* Effect.flip(
            verify(checkedWork(yield* checkedOrigin(usesPostgres), []), {
              checkHistory: makeCheckHistory({ floor: '20 seconds' }),
              resolveChecks: () => Effect.succeed({ checks: [{ name: 'database', command: busy }] })
            })
          )

          expect(stalled).toBeInstanceOf(CheckStalled)
        }).pipe(Effect.provide(BunServices.layer)),
      { timeout: 300_000 }
    )

    // A machine busy with every other test can take longer, so only `test:environments` measures it.
    if (required)
      it.effect('answers from a VM started from saved state in under 5 s', () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { machines, machine: source, binding } = yield* startedMachine
          const detached = yield* machines.shell(source, detach)
          const saved = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-saved-' })}/state.checkpoint`
          yield* fs.writeFile(saved, yield* machines.checkpoint(source))

          const [took, answer] = yield* Effect.timed(
            Effect.gen(function* () {
              const machine = yield* machines.restore(saved)
              yield* machines.start(machine, binding('b'))

              return yield* machines.shell(machine, stillDetached)
            })
          )

          expect(answer).toBe(detached)
          expect(Duration.toMillis(took)).toBeLessThan(5000)
        }).pipe(Effect.provide(BunServices.layer))
      )
  }
})
