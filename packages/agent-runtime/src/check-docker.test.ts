import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import {
  checkDockerClientConfig,
  checkDockerDaemonArgs,
  checkRegistryCacheVolume,
  checkRegistryMirrorArgs,
  dockerCheckDaemon,
  orphanedCheckDocker
} from './check-docker'
import { runCommand } from './command'
import { lateService, portOf, sendThenRead } from './half-close.test-support'
import { startTcpForwarder } from './tcp-forwarder'

const dockerReachable = await Effect.runPromise(
  runCommand('docker', ['info']).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
    Effect.provide(BunServices.layer)
  )
)

/** The images pinned by digest the live test needs and cannot pick for itself: `docker:*-dind-rootless`, `registry:3`. */
const [daemonImage, registryImage] = await Effect.runPromise(
  Effect.all([
    Config.option(Config.String('KITMAN_TEST_CHECK_DOCKER_IMAGE')),
    Config.option(Config.String('KITMAN_TEST_CHECK_REGISTRY_IMAGE'))
  ]).pipe(Effect.map(images => images.map(Option.getOrUndefined)))
)

const args = checkDockerDaemonArgs({
  name: 'kitman-check-docker-1',
  image: 'docker@sha256:abc',
  labels: [['kitman.check-docker', 'runner-1']],
  network: 'kitman-check-docker-net-1',
  mirror: 'http://10.0.0.3:5000',
  proxy: 'http://10.0.0.2:3128'
})

/** The values each `flag` takes in `args`. */
const values = (flag: string, of: readonly string[] = args) =>
  of.flatMap((arg, index) => (arg === flag ? [of[index + 1] ?? ''] : []))

describe('checkDockerDaemonArgs', () => {
  it('runs the daemon unprivileged, with no capability added and no host path, socket or shared volume mounted', () => {
    expect(args).not.toContain('--privileged')
    expect(args.some(arg => arg.startsWith('--cap-add'))).toBe(false)
    expect(values('--device')).toEqual(['/dev/net/tun'])
    expect(values('--volume')).toEqual(['/home/rootless/.local/share/docker'])
    expect(args.some(arg => arg.startsWith('--mount') || arg.includes('docker.sock'))).toBe(false)
  })

  it('gives the daemon only its proxy and the entrypoint’s switch, so no Runner or deploy secret reaches it', () => {
    expect(values('--env').map(entry => entry.split('=')[0])).toEqual([
      'DOCKER_TLS_CERTDIR',
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'http_proxy',
      'https_proxy',
      'NO_PROXY',
      'no_proxy'
    ])
    expect(values('--env')).toContain('HTTPS_PROXY=http://10.0.0.2:3128')
  })

  it('pulls from the registry mirror directly, since the egress proxy refuses its address', () => {
    expect(values('--env')).toContain('NO_PROXY=localhost,127.0.0.1,10.0.0.3')
    expect(values('--env')).toContain('no_proxy=localhost,127.0.0.1,10.0.0.3')
  })

  it('pulls Docker Hub’s images through the registry mirror', () => {
    expect(args.slice(-4, -1)).toEqual(['docker@sha256:abc', '--registry-mirror', 'http://10.0.0.3:5000'])
  })

  it('serves its API without TLS explicitly, which dockerd 27 and later require', () => {
    expect(args.at(-1)).toBe('--tls=false')
  })

  it('keeps a daemon that exits, so its logs can say why it would not start', () => {
    expect(args).not.toContain('--rm')
  })

  it('puts it on its own network alone, where it publishes nothing', () => {
    expect(values('--network')).toEqual(['kitman-check-docker-net-1'])
    expect(values('--network-alias')).toEqual(['kitman-docker'])
    expect(args).not.toContain('--publish')
  })
})

describe('checkRegistryMirrorArgs', () => {
  const mirror = checkRegistryMirrorArgs({
    name: 'kitman-check-docker-mirror-1',
    image: 'registry@sha256:abc',
    labels: [],
    network: 'kitman-check-docker-out-1',
    volume: checkRegistryCacheVolume('runner/1')
  })

  it('caches Docker Hub alone in the Runner’s volume, with no expiry for mirrors sharing it to race on', () => {
    expect(values('--volume', mirror)).toEqual(['kitman-check-registry-cache-runner-1:/var/lib/registry'])
    expect(values('--env', mirror)).toEqual([
      'REGISTRY_PROXY_REMOTEURL=https://registry-1.docker.io',
      'REGISTRY_PROXY_TTL=0'
    ])
    expect(mirror).not.toContain('--publish')
  })
})

describe('checkDockerClientConfig', () => {
  it('sends the containers a pipeline creates through the daemon’s egress proxy', () => {
    expect(checkDockerClientConfig('http://10.0.0.2:3128')).toEqual({
      proxies: {
        default: {
          httpProxy: 'http://10.0.0.2:3128',
          httpsProxy: 'http://10.0.0.2:3128',
          noProxy: 'localhost,127.0.0.1'
        }
      }
    })
    expect(checkDockerClientConfig(undefined)).toEqual({})
  })
})

describe('orphanedCheckDocker', () => {
  it('keeps the daemons of live Replicas, and of none it cannot tell', () => {
    expect(orphanedCheckDocker('abc replica-1\ndef replica-2\nghi \n', new Set(['replica-1']))).toEqual(['def', 'ghi'])
  })
})

describe('startTcpForwarder', () => {
  it.live('forwards a connection to its one target', () =>
    Effect.gen(function* () {
      const target = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: (socket, data) => void socket.write(data) } })
        ),
        server => Effect.sync(() => server.stop(true))
      )

      const forwarder = yield* Effect.acquireRelease(
        Effect.promise(() => startTcpForwarder({ port: 0, target: '127.0.0.1', targetPort: target.port })),
        server => Effect.sync(() => server.close())
      )

      const { port } = yield* Schema.decodeUnknownEffect(Schema.Struct({ port: Schema.Finite }))(forwarder.address())

      const echoed = yield* Effect.callback<string>(resume => {
        void Bun.connect({
          hostname: '127.0.0.1',
          port,
          socket: {
            open: socket => void socket.write('ping'),
            data: (socket, data) => {
              resume(Effect.succeed(new TextDecoder().decode(data)))
              socket.end()
            }
          }
        })
      })

      expect(echoed).toBe('ping')
    }).pipe(Effect.scoped)
  )

  it.live(
    'carries what the target sends after the client has stopped sending, as the Docker CLI attached to a job does',
    () =>
      Effect.gen(function* () {
        const targetPort = yield* portOf(yield* lateService)

        const forwarder = yield* Effect.acquireRelease(
          Effect.promise(() => startTcpForwarder({ port: 0, target: '127.0.0.1', targetPort })),
          server => Effect.sync(() => server.close())
        )

        const output = yield* sendThenRead({ port: yield* portOf(forwarder), host: '127.0.0.1' }, 'job')

        expect(output).toBe('output of job')
      }).pipe(Effect.scoped)
  )
})

describe.skipIf(!dockerReachable || daemonImage === undefined || registryImage === undefined)(
  'dockerCheckDaemon on this host’s docker',
  () => {
    it.live(
      'starts an unprivileged daemon that pulls through the mirror, keeps nothing a check stored, and is gone with its scope',
      () =>
        Effect.gen(function* () {
          const start = dockerCheckDaemon({
            runnerId: 'test-runner',
            replicaId: 'test-replica',
            image: daemonImage ?? '',
            registryImage: registryImage ?? ''
          })

          const onDaemon = (hostPort: number, ...command: string[]) =>
            runCommand('docker', ['--host', `tcp://127.0.0.1:${hostPort}`, ...command], { timeout: '10 minutes' })

          const { container, volumes } = yield* Effect.scoped(
            Effect.gen(function* () {
              // Docker Hub is not on this check's allowlist: the daemon reaches it only through the mirror.
              const daemon = yield* start({ id: 'live-test', network: { hosts: [] } })

              const privileged = yield* runCommand('docker', [
                'inspect',
                '--format',
                '{{.HostConfig.Privileged}}',
                daemon.container
              ])

              expect(privileged.trim()).toBe('false')

              const mounts = (yield* runCommand('docker', [
                'inspect',
                '--format',
                '{{range .Mounts}}{{.Type}} {{.Name}} {{.Destination}}{{println}}{{end}}',
                daemon.container
              ]))
                .split('\n')
                .filter(line => line.trim() !== '')
                .map(line => line.trim().split(' '))

              // The image's own VOLUME /var/lib/docker is anonymous too; no host path or named volume is mounted.
              expect(mounts.map(([type, , destination]) => `${type}:${destination}`).toSorted()).toEqual([
                'volume:/home/rootless/.local/share/docker',
                'volume:/var/lib/docker'
              ])
              expect(mounts.every(([, name]) => /^[0-9a-f]{64}$/.test(name ?? ''))).toBe(true)

              const networks = yield* runCommand('docker', [
                'ps',
                '--filter',
                'label=kitman.check-docker=test-runner',
                '--format',
                '{{.Networks}}'
              ])

              // No container of the check's sits on the default bridge, where other containers could reach its API.
              expect(networks.split(/[\n,]/).map(network => network.trim())).not.toContain('bridge')

              yield* onDaemon(daemon.hostPort, 'pull', 'alpine:3')
              yield* onDaemon(daemon.hostPort, 'tag', 'alpine:3', 'kitman-poisoned:latest')

              // busybox wget reads only the lowercase variable.
              const reached = yield* onDaemon(
                daemon.hostPort,
                'run',
                '--rm',
                '--env',
                `http_proxy=${daemon.proxy ?? ''}`,
                'alpine:3',
                'sh',
                '-c',
                'wget -T 10 -O /dev/null http://registry-1.docker.io/v2/ 2>&1; echo "exit $?"'
              )

              expect(reached).toContain('403 Forbidden')
              expect(reached.trim()).toMatch(/exit [1-9]\d*$/)

              return { container: daemon.container, volumes: mounts.map(([, name]) => name ?? '') }
            })
          )

          const left = yield* runCommand('docker', ['ps', '--all', '--quiet', '--filter', `name=${container}`])

          expect(left.trim()).toBe('')

          const keptVolumes = yield* runCommand('docker', ['volume', 'ls', '--quiet'])

          expect(keptVolumes.split('\n').filter(name => volumes.includes(name.trim()))).toEqual([])

          yield* Effect.scoped(
            Effect.gen(function* () {
              const daemon = yield* start({ id: 'live-test-next', network: { hosts: [] } })

              const poisoned = yield* onDaemon(daemon.hostPort, 'image', 'inspect', 'kitman-poisoned:latest').pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false)
              )

              expect(poisoned).toBe(false)
              yield* onDaemon(daemon.hostPort, 'pull', 'alpine:3')
            })
          )
        }).pipe(Effect.provide(BunServices.layer)),
      1_200_000
    )
  }
)
