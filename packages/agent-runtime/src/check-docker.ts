import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Schedule from 'effect/Schedule'
import type * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
import { preparing } from './checks-under-way'
import { runCommand } from './command'
import { publishedPort } from './check-postgres'
import { EgressProxyImage } from './docker-sandbox'
import { egressProxyArguments } from './egress-proxy'
import { cpuSharesArgs } from './resource-budget'
import { type CgroupParent, cgroupParentArgs } from './runner-slice'
import { helperScriptPath } from './helper-scripts'

/** The Docker daemon API's port, on the daemon's network and where a check's tunnel listens inside srt. */
export const checkDockerPort = 2375

/** The name a check, and the daemon's API forwarder, reach the daemon by on their networks. */
export const checkDockerAlias = 'kitman-docker'

/** Docker Hub, which a pipeline's images come from unless they name another registry, through the registry mirror. */
export const DockerHubRegistry = 'https://registry-1.docker.io'

const CheckDockerLabel = 'kitman.check-docker'

const CheckDockerReplicaLabel = 'kitman.check-docker-replica'

/** The rootless daemon's data root in the `docker:*-dind-rootless` image; each check's daemon starts it empty. */
const rootlessDataRoot = '/home/rootless/.local/share/docker'

/** Where a `registry:3` image keeps what it stores, which the registry mirror's cache volume holds. */
const registryDataRoot = '/var/lib/registry'

const registryMirrorPort = 5000

const egressProxyPort = 3128

/**
 * A pipeline check's own rootless Docker daemon, removed with its scope. `hostPort` publishes its API on the Runner's
 * `127.0.0.1`; `proxy` is where its containers' traffic leaves, held to the check's allowlist, when its network is not
 * open.
 */
export type CheckDocker = {
  readonly container: string
  readonly hostPort: number
  readonly proxy?: string
}

export class CheckDockerUnavailable extends Data.TaggedError('CheckDockerUnavailable')<{ readonly reason: string }> {
  override get message() {
    return `A pipeline check runs with a Docker daemon of its own, which this Runner could not start: ${this.reason}`
  }
}

/** Where a pipeline check's daemon lets its containers connect. */
export type CheckDockerNetwork =
  | 'open'
  | { readonly hosts: readonly string[]; readonly blockedHosts: readonly string[] }

/** Starts one pipeline check's daemon, whose containers reach `hosts` alone; tests substitute one. */
export type StartCheckDocker = (input: {
  readonly id: string
  readonly network: CheckDockerNetwork
}) => Effect.Effect<CheckDocker, CheckDockerUnavailable, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>

const dockerName = (id: string) => id.replaceAll(/[^a-zA-Z0-9_.-]/g, '-')

/** The Docker Hub layers every pipeline check of `runnerId` pulls through its registry mirror. */
export const checkRegistryCacheVolume = (runnerId: string) => `kitman-check-registry-cache-${dockerName(runnerId)}`

/**
 * The proxy variables that send a daemon's pulls from registries other than Docker Hub through `proxy`, and its pulls
 * from the registry mirror at `mirror` straight to it, since the proxy refuses an address not on the check's allowlist.
 */
export const checkDockerProxyEnvironment = (proxy: string, mirror: string) => {
  const direct = `localhost,127.0.0.1,${new URL(mirror).hostname}`

  return {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: direct,
    no_proxy: direct
  }
}

/**
 * `docker run`'s arguments for the daemon: rootless and unprivileged, its only mounts anonymous volumes removed with
 * it, and its only environment the proxy and the entrypoint's switch. Nothing of the Runner's, so no secret,
 * reaches it, and nothing a check stores in it reaches a later check.
 */
export const checkDockerDaemonArgs = (input: {
  readonly name: string
  readonly image: string
  readonly labels: readonly (readonly [string, string])[]
  /** The daemon's network, internal unless the check's network is open, which only Kitman's containers join. */
  readonly network: string
  /** The registry mirror's URL, from which the daemon pulls Docker Hub's images. */
  readonly mirror: string
  readonly proxy?: string
  readonly cgroupParent?: string
}) => [
  'run',
  '--detach',
  ...cgroupParentArgs(input.cgroupParent),
  ...cpuSharesArgs('compute'),
  '--name',
  input.name,
  ...input.labels.flatMap(([key, value]) => ['--label', `${key}=${value}`]),
  '--network',
  input.network,
  '--network-alias',
  checkDockerAlias,
  // rootlesskit makes its own user and mount namespaces, which docker's default profiles refuse; no capability is added.
  '--security-opt',
  'seccomp=unconfined',
  '--security-opt',
  'apparmor=unconfined',
  '--security-opt',
  'systempaths=unconfined',
  // rootlesskit's network namespace needs a tun device.
  '--device',
  '/dev/net/tun',
  '--volume',
  rootlessDataRoot,
  // An empty certificate directory serves the API on 2375 without TLS, reached only by Kitman's containers.
  '--env',
  'DOCKER_TLS_CERTDIR=',
  ...Object.entries(input.proxy === undefined ? {} : checkDockerProxyEnvironment(input.proxy, input.mirror)).flatMap(
    ([key, value]) => ['--env', `${key}=${value}`]
  ),
  input.image,
  '--registry-mirror',
  input.mirror,
  '--tls=false'
]

/**
 * `docker run`'s arguments for the registry mirror: a pull-through cache of Docker Hub, which accepts no push, so a
 * check can add nothing to what later checks pull. Its expiry is off, so mirrors of several checks may share `volume`.
 */
export const checkRegistryMirrorArgs = (input: {
  readonly name: string
  readonly image: string
  readonly labels: readonly (readonly [string, string])[]
  readonly network: string
  readonly volume: string
  readonly cgroupParent?: string
}) => [
  'run',
  '--detach',
  '--rm',
  ...cgroupParentArgs(input.cgroupParent),
  '--name',
  input.name,
  ...input.labels.flatMap(([key, value]) => ['--label', `${key}=${value}`]),
  '--network',
  input.network,
  '--volume',
  `${input.volume}:${registryDataRoot}`,
  '--env',
  `REGISTRY_PROXY_REMOTEURL=${DockerHubRegistry}`,
  '--env',
  'REGISTRY_PROXY_TTL=0',
  input.image
]

/** The Docker CLI's `config.json` for a pipeline check: each container it creates sends its traffic through `proxy`. */
export const checkDockerClientConfig = (proxy: string | undefined) =>
  proxy === undefined
    ? {}
    : { proxies: { default: { httpProxy: proxy, httpsProxy: proxy, noProxy: 'localhost,127.0.0.1' } } }

/** The check daemons of `runnerId` whose Replica is not in `live`, from `docker ps`'s `<id> <replica>` lines. */
export const orphanedCheckDocker = (listing: string, live: ReadonlySet<string>) =>
  listing
    .split('\n')
    .map(line => line.trim().split(/\s+/))
    .flatMap(([id, replica]) => (id === undefined || id === '' || live.has(replica ?? '') ? [] : [id]))

/** Removes the check daemons, their proxies and networks, this Runner's stopped Replicas left behind. */
export const removeCheckDocker = (runnerId: string, liveReplicas: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const filter = ['--filter', `label=${CheckDockerLabel}=${runnerId}`]
    const format = `{{.ID}} {{.Label "${CheckDockerReplicaLabel}"}}`

    const containers = orphanedCheckDocker(
      yield* runCommand('docker', ['ps', '--all', ...filter, '--format', format], { timeout: '10 seconds' }),
      liveReplicas
    )

    if (containers.length > 0)
      yield* runCommand('docker', ['rm', '--force', '--volumes', ...containers], { timeout: '30 seconds' })

    const networks = orphanedCheckDocker(
      yield* runCommand('docker', ['network', 'ls', ...filter, '--format', format], { timeout: '10 seconds' }),
      liveReplicas
    )

    if (networks.length > 0) yield* runCommand('docker', ['network', 'rm', ...networks], { timeout: '30 seconds' })
  }).pipe(Effect.ignore)

/** The label the pipeline job wrapper gives the job volumes, containers and networks it creates. */
const ciJobLabel = 'kitman.ci-job'

/** gitlab-ci-local's per-job volumes, `gcl-<job>-<job id>-build` and `-tmp`; its caches are named otherwise. */
const jobVolumeName = /^gcl-.+-\d+-(build|tmp)$/

const stoppedStatuses = ['exited', 'created', 'dead'].flatMap(status => ['--filter', `status=${status}`])

/** A younger job volume, or a job container stopped more recently, may be a live job's between its steps. */
const leftJobMinAge = 60 * 60 * 1000

/** How often a Runner looks again for job volumes too young or unreachable when it last looked. */
export const leftJobVolumesSweepInterval = '30 minutes'

const olderThanMinAge = (kind: 'volume' | 'container', name: string, format: string, now: number) =>
  runCommand('docker', [kind, 'inspect', '--format', format, name]).pipe(
    Effect.map(times => {
      const latest = Math.max(
        ...times
          .trim()
          .split(/\s+/)
          .map(time => Date.parse(time))
      )

      return now - latest > leftJobMinAge
    })
  )

const listed = (listing: string) =>
  listing
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')

// One command per container, so one removed or started since the listing fails alone.
const removeOldContainers = (ids: readonly string[], now: number) =>
  Effect.forEach(
    ids,
    id =>
      Effect.gen(function* () {
        if (yield* olderThanMinAge('container', id, '{{.Created}} {{.State.FinishedAt}}', now))
          yield* runCommand('docker', ['rm', '--volumes', id])
      }).pipe(Effect.ignore),
    { concurrency: 8, discard: true }
  )

/**
 * Removes the job volumes and stopped job containers a killed gitlab-ci-local job left on the host's docker: those the
 * job wrapper labelled, and the per-job volumes, by name, that earlier Runners left unlabelled, with the stopped
 * containers that hold them. By name it cannot tell Kitman's runs from others'. Docker refuses to remove a volume a
 * running container uses.
 */
export const removeLeftJobVolumes = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis
  const label = ['--filter', `label=${ciJobLabel}`]

  // Docker counts a volume a stopped container holds as in use.
  yield* runCommand('docker', ['ps', '--all', '--quiet', ...label, ...stoppedStatuses], { timeout: '10 seconds' }).pipe(
    Effect.flatMap(listing => removeOldContainers(listed(listing), now)),
    Effect.ignore
  )

  const listVolumes = (filters: readonly string[]) =>
    runCommand('docker', ['volume', 'ls', '--quiet', ...filters], { timeout: '10 seconds' }).pipe(
      Effect.map(listed),
      Effect.orElseSucceed(() => [])
    )

  const labelled = yield* listVolumes(['--filter', 'dangling=true', ...label])
  // Not only dangling ones: a stopped container of a killed job still holds its volumes.
  const unlabelled = (yield* listVolumes(['--filter', 'name=gcl-'])).filter(name => jobVolumeName.test(name))

  yield* Effect.forEach(
    new Set([...labelled, ...unlabelled]),
    name =>
      Effect.gen(function* () {
        if (!(yield* olderThanMinAge('volume', name, '{{.CreatedAt}}', now))) return

        yield* runCommand('docker', ['ps', '--all', '--quiet', '--filter', `volume=${name}`, ...stoppedStatuses], {
          timeout: '10 seconds'
        }).pipe(
          Effect.flatMap(holders => removeOldContainers(listed(holders), now)),
          Effect.ignore
        )
        yield* runCommand('docker', ['volume', 'rm', name])
      }).pipe(Effect.ignore),
    { concurrency: 8, discard: true }
  )
}).pipe(Effect.ignore)

export const removeLeftJobVolumesEvery = (interval: Duration.Input) =>
  removeLeftJobVolumes.pipe(Effect.andThen(Effect.sleep(interval)), Effect.forever)

/** How the daemon `container` exited, if it did, and the end of its logs, for a daemon that would not start. */
const daemonLogs = (container: string) =>
  Effect.gen(function* () {
    const state = yield* runCommand('docker', [
      'inspect',
      '--format',
      '{{.State.Status}} (exit code {{.State.ExitCode}})',
      container
    ])

    const logs = yield* runCommand('sh', ['-c', 'docker logs --tail 40 "$0" 2>&1', container])

    return `${state.trim()}\n${logs.trim().slice(-3000)}`
  }).pipe(Effect.orElseSucceed(() => 'nothing, since docker could not show its state or logs'))

const addressPoolsExhausted = /address pools have been fully subnetted/

const networkGone = /not found|no such network/i

/** The networks of the host's docker that no container is attached to, other than docker's own and `own`. */
const unusedNetworks = (own: readonly string[]) =>
  Effect.gen(function* () {
    const names = (yield* runCommand('docker', ['network', 'ls', '--filter', 'type=custom', '--format', '{{.Name}}']))
      .split('\n')
      .map(name => name.trim())
      .filter(name => name !== '' && !own.includes(name))

    // One at a time, so a network removed since the listing drops out alone.
    const unused = yield* Effect.forEach(
      names,
      name =>
        runCommand('docker', ['network', 'inspect', '--format', '{{len .Containers}}', name]).pipe(
          Effect.map(containers => (containers.trim() === '0' ? [name] : [])),
          Effect.orElseSucceed(() => [])
        ),
      { concurrency: 8 }
    )

    return unused.flat()
  }).pipe(Effect.orElseSucceed(() => undefined))

const noAddressPool = (unused: readonly string[] | undefined) =>
  Effect.fail(
    new CheckDockerUnavailable({
      reason: `Docker has no free address pool for the check's networks, as all predefined address pools have been fully subnetted. ${
        unused === undefined
          ? 'Docker could not list its networks to show which are left behind.'
          : unused.length === 0
            ? 'Each network of its own has a container attached, so none looks left behind.'
            : `These networks have no container attached, and may have been left behind: ${unused.join(', ')}. Remove the ones nothing uses with docker network rm.`
      }`
    })
  )

const randomHex = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => byte.toString(16).padStart(2, '0')).join('')

/**
 * The host Docker's rootless `docker:*-dind-rootless` daemon for each pipeline check, from `image` pinned by digest, with
 * an empty data root of its own. It pulls Docker Hub's images through a `registry:3` mirror, from `registryImage`
 * pinned by digest, whose cache volume the Runner's checks share. When the check's network is not open, the daemon's
 * network is internal and its only other way out is an egress proxy holding the check's allowlist. An API forwarder
 * publishes the daemon's API on the Runner's loopback. The mirror, the proxy and the forwarder reach their own sides
 * through a bridge of the check's own, whose containers cannot reach each other. Each container runs in `cgroupParent`.
 */
export const dockerCheckDaemon =
  (input: {
    readonly runnerId: string
    readonly replicaId: string
    readonly image: string
    readonly registryImage: string
    readonly proxyImage?: string
    readonly cgroupParent?: CgroupParent
  }): StartCheckDocker =>
  ({ id, network: allowed }) =>
    Effect.gen(function* () {
      const cgroupParent = input.cgroupParent === undefined ? undefined : yield* input.cgroupParent
      const run = `${dockerName(id)}-${randomHex()}`
      const daemon = `kitman-check-docker-${run}`
      const network = `kitman-check-docker-net-${run}`
      const outside = `kitman-check-docker-out-${run}`
      const mirror = `kitman-check-docker-mirror-${run}`
      const proxyContainer = `kitman-check-docker-egress-${run}`
      const forwarder = `kitman-check-docker-api-${run}`
      const runLabel = 'kitman.check-docker-run'

      const labels = [
        [CheckDockerLabel, input.runnerId],
        [CheckDockerReplicaLabel, input.replicaId],
        [runLabel, run]
      ] as const

      const labelArgs = labels.flatMap(([key, value]) => ['--label', `${key}=${value}`])

      const docker = (args: readonly string[], timeout: Duration.Input = '30 seconds') =>
        runCommand('docker', args, { timeout }).pipe(
          Effect.mapError(error => new CheckDockerUnavailable({ reason: error.message }))
        )

      const removeContainers = Effect.gen(function* () {
        const ids = (yield* docker(['ps', '--all', '--quiet', '--filter', `label=${runLabel}=${run}`]))
          .split('\n')
          .filter(line => line.trim() !== '')

        if (ids.length > 0) yield* docker(['rm', '--force', '--volumes', ...ids], '2 minutes')
      })

      const removeNetwork = (name: string) =>
        docker(['network', 'rm', name]).pipe(
          Effect.catchIf(
            error => networkGone.test(error.reason),
            () => Effect.void
          )
        )

      // Docker refuses to remove a network a container is still attached to, so this tries again until none is.
      yield* Effect.acquireRelease(Effect.void, () =>
        Effect.ignore(removeContainers).pipe(
          Effect.andThen(Effect.validate([network, outside], removeNetwork, { discard: true })),
          Effect.retry(Schedule.spaced('2 seconds').pipe(Schedule.upTo({ duration: '3 minutes' }))),
          Effect.ignore,
          preparing
        )
      )

      const createNetwork = (args: readonly string[]) =>
        docker(['network', 'create', ...args]).pipe(
          Effect.catchIf(
            error => addressPoolsExhausted.test(error.reason),
            () => Effect.flatMap(unusedNetworks([network, outside]), noAddressPool)
          )
        )

      yield* createNetwork(['--opt', 'com.docker.network.bridge.enable_icc=false', ...labelArgs, outside])
      yield* createNetwork([...(allowed === 'open' ? [] : ['--internal']), ...labelArgs, network])

      // By address: the daemon, and its containers, resolve no name on the daemon's network.
      const addressOn = (container: string) =>
        Effect.gen(function* () {
          yield* docker(['network', 'connect', network, container])

          const address = (yield* docker([
            'inspect',
            '--format',
            `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`,
            container
          ])).trim()

          if (address === '') return yield* new CheckDockerUnavailable({ reason: `${container} has no address` })

          return address
        })

      const helper = (name: string, args: readonly string[]) =>
        docker(
          [
            'run',
            '--detach',
            '--rm',
            ...cgroupParentArgs(cgroupParent),
            '--name',
            name,
            ...labelArgs,
            '--network',
            outside,
            ...args
          ],
          '30 minutes'
        )

      yield* docker(
        checkRegistryMirrorArgs({
          name: mirror,
          image: input.registryImage,
          labels,
          network: outside,
          volume: checkRegistryCacheVolume(input.runnerId),
          ...(cgroupParent === undefined ? undefined : { cgroupParent })
        }),
        '30 minutes'
      )

      const mirrorUrl = `http://${yield* addressOn(mirror)}:${registryMirrorPort}`

      const proxy =
        allowed === 'open'
          ? undefined
          : yield* Effect.gen(function* () {
              yield* helper(proxyContainer, [
                '--volume',
                `${yield* helperScriptPath('egress-proxy.ts')}:/kitman/egress-proxy.ts:ro`,
                input.proxyImage ?? EgressProxyImage,
                'bun',
                '/kitman/egress-proxy.ts',
                ...egressProxyArguments({ hosts: allowed.hosts, blocked: allowed.blockedHosts })
              ])

              return `http://${yield* addressOn(proxyContainer)}:${egressProxyPort}`
            })

      yield* docker(
        checkDockerDaemonArgs({
          name: daemon,
          image: input.image,
          labels,
          network,
          mirror: mirrorUrl,
          ...(proxy === undefined ? undefined : { proxy }),
          ...(cgroupParent === undefined ? undefined : { cgroupParent })
        }),
        '30 minutes'
      )

      yield* helper(forwarder, [
        '--publish',
        `127.0.0.1::${checkDockerPort}`,
        '--volume',
        `${yield* helperScriptPath('tcp-forwarder.ts')}:/kitman/tcp-forwarder.ts:ro`,
        input.proxyImage ?? EgressProxyImage,
        'bun',
        '/kitman/tcp-forwarder.ts',
        String(checkDockerPort),
        checkDockerAlias,
        String(checkDockerPort)
      ])
      yield* docker(['network', 'connect', network, forwarder])

      const hostPort = publishedPort(yield* docker(['port', forwarder, `${checkDockerPort}/tcp`]))

      if (hostPort === undefined) return yield* new CheckDockerUnavailable({ reason: 'docker published no port' })

      yield* docker(
        ['--host', `tcp://127.0.0.1:${hostPort}`, 'version', '--format', '{{.Server.Version}}'],
        '10 seconds'
      ).pipe(
        Effect.retry({ schedule: Schedule.spaced('500 millis'), times: 240 }),
        Effect.catch(error =>
          Effect.gen(function* () {
            const logs = yield* daemonLogs(daemon)

            return yield* new CheckDockerUnavailable({ reason: `${error.reason}; the daemon logged: ${logs}` })
          })
        )
      )

      return { container: daemon, hostPort, ...(proxy === undefined ? undefined : { proxy }) }
    })
