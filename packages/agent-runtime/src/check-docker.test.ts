import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Config from 'effect/Config'
import * as DateTime from 'effect/DateTime'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  checkDockerClientConfig,
  checkDockerDaemonArgs,
  checkRegistryCacheVolume,
  checkRegistryMirrorArgs,
  dockerCheckDaemon,
  orphanedCheckDocker,
  removeLeftJobVolumes,
  removeLeftJobVolumesEvery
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

describe("A check's Docker containers", () => {
  it("run in the Runner's slice when given it, and where Docker puts them without", () => {
    const parent = 'kitman-runner.slice'
    const daemon = { name: 'd', image: 'docker@sha256:abc', labels: [], network: 'n', mirror: 'http://10.0.0.3:5000' }
    const mirror = { name: 'm', image: 'registry@sha256:abc', labels: [], network: 'o', volume: 'v' }

    expect(values('--cgroup-parent', checkDockerDaemonArgs({ ...daemon, cgroupParent: parent }))).toEqual([parent])
    expect(values('--cgroup-parent', checkRegistryMirrorArgs({ ...mirror, cgroupParent: parent }))).toEqual([parent])
    expect(values('--cgroup-parent', checkDockerDaemonArgs(daemon))).toEqual([])
    expect(values('--cgroup-parent', checkRegistryMirrorArgs(mirror))).toEqual([])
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
              const daemon = yield* start({ id: 'live-test', network: { hosts: [], blockedHosts: [] } })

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
              const daemon = yield* start({ id: 'live-test-next', network: { hosts: [], blockedHosts: [] } })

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

type DockerReply = { readonly stdout?: string; readonly stderr?: string; readonly exitCode?: number }

/** A reply, or one chosen by the call's arguments and how many calls with the same key came before it. */
type DockerReplies = DockerReply | ((args: readonly string[], before: number) => DockerReply)

/**
 * Runs `effect` with a docker that answers a call from `replies` by its first two arguments, or else its first, and
 * succeeds with nothing otherwise; returns how `effect` exited and the calls docker got.
 */
const withFakeDocker = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope | ChildProcessSpawner.ChildProcessSpawner>,
  replies: Readonly<Record<string, DockerReplies>>
) =>
  Effect.gen(function* () {
    const calls: (readonly string[])[] = []
    const callsByKey = new Map<string, number>()

    const exit = yield* effect.pipe(
      Effect.scoped,
      Effect.exit,
      Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
        ChildProcessSpawner.make(command => {
          const args = Predicate.isTagged(command, 'StandardCommand') ? command.args.map(String) : []
          calls.push(args)

          const key = [args.slice(0, 2).join(' '), args[0] ?? ''].find(candidate => candidate in replies) ?? ''
          const before = callsByKey.get(key) ?? 0
          callsByKey.set(key, before + 1)
          const reply = replies[key] ?? {}

          const { stdout = '', stderr = '', exitCode = 0 } = Predicate.isFunction(reply) ? reply(args, before) : reply

          return spawner.spawn(
            ChildProcess.make('sh', [
              '-c',
              'printf %s "$1"; printf %s "$2" >&2; exit "$3"',
              'sh',
              stdout,
              stderr,
              String(exitCode)
            ])
          )
        })
      )
    )

    return { exit, calls }
  }).pipe(Effect.provide(BunServices.layer))

const fakeDaemon = dockerCheckDaemon({
  runnerId: 'runner-1',
  replicaId: 'replica-1',
  image: 'docker@sha256:abc',
  registryImage: 'registry@sha256:abc'
})

const networksBy = (verb: 'create' | 'rm', calls: readonly (readonly string[])[]) =>
  calls.flatMap(args =>
    args[0] === 'network' && args[1] === verb ? (verb === 'rm' ? args.slice(2) : args.slice(-1)) : []
  )

describe('dockerCheckDaemon', () => {
  it.live(
    'removes the networks it created when the check fails to start, even when docker cannot remove its containers',
    () =>
      Effect.gen(function* () {
        const { exit, calls } = yield* withFakeDocker(
          fakeDaemon({ id: 'check-1', network: { hosts: [], blockedHosts: [] } }),
          {
            run: { stderr: 'pull access denied', exitCode: 1 },
            ps: { stdout: 'abc123\n' },
            rm: { stderr: 'removal of container abc123 is already in progress', exitCode: 1 }
          }
        )

        expect(Exit.isFailure(exit)).toBe(true)

        const created = networksBy('create', calls)

        expect(created).toHaveLength(2)
        expect(networksBy('rm', calls)).toEqual(expect.arrayContaining(created))
      })
  )

  it.live('removes the networks it created when the check is interrupted, as a timeout or cancel does', () =>
    Effect.gen(function* () {
      const { calls } = yield* withFakeDocker(
        fakeDaemon({ id: 'check-1', network: 'open' }).pipe(Effect.timeout('1 second')),
        {
          run: { stdout: 'started' },
          inspect: { stdout: '10.0.0.2' },
          port: { stdout: '127.0.0.1:49153' },
          '--host': { stderr: 'connection refused', exitCode: 1 }
        }
      )

      const created = networksBy('create', calls)

      expect(created).toHaveLength(2)
      expect(networksBy('rm', calls)).toEqual(expect.arrayContaining(created))
    })
  )

  it.live('removes its networks once docker has detached its containers, which it could not remove at once', () =>
    Effect.gen(function* () {
      const { calls } = yield* withFakeDocker(fakeDaemon({ id: 'check-1', network: { hosts: [], blockedHosts: [] } }), {
        run: { stderr: 'pull access denied', exitCode: 1 },
        ps: { stdout: 'abc123\n' },
        rm: { stderr: 'removal of container abc123 is already in progress', exitCode: 1 },
        'network rm': (_, before) =>
          before < 2 ? { stderr: 'error while removing network: network has active endpoints', exitCode: 1 } : {}
      })

      const created = networksBy('create', calls)
      const removals = networksBy('rm', calls)

      expect(created).toHaveLength(2)

      for (const network of created) expect(removals.filter(removed => removed === network)).toHaveLength(2)
    })
  )

  it.live('counts a network docker no longer has as removed', () =>
    Effect.gen(function* () {
      const { calls } = yield* withFakeDocker(fakeDaemon({ id: 'check-1', network: { hosts: [], blockedHosts: [] } }), {
        run: { stderr: 'pull access denied', exitCode: 1 },
        'network rm': { stderr: 'Error response from daemon: network kitman-check-docker-net not found', exitCode: 1 }
      })

      expect(networksBy('rm', calls)).toHaveLength(2)
    })
  )

  it.live('leaves its own networks out of the ones it names as left behind', () =>
    Effect.gen(function* () {
      const created: string[] = []

      const { exit } = yield* withFakeDocker(fakeDaemon({ id: 'check-1', network: { hosts: [], blockedHosts: [] } }), {
        'network create': (args, before) => {
          created.push(args.at(-1) ?? '')

          return before === 0
            ? {}
            : {
                stderr: 'Error response from daemon: all predefined address pools have been fully subnetted',
                exitCode: 1
              }
        },
        'network ls': () => ({ stdout: ['left-behind', ...created].join('\n') }),
        'network inspect': { stdout: '0' }
      })

      if (!Exit.isFailure(exit)) return expect.unreachable()

      const [outside = 'outside'] = created
      const message = String(Cause.squash(exit.cause))

      expect(message).toContain('left-behind')
      expect(message).not.toContain(outside)
    })
  )

  it.live(
    'says Docker has no free address pool, and names the networks no container uses, when it cannot create one',
    () =>
      Effect.gen(function* () {
        const { exit } = yield* withFakeDocker(
          fakeDaemon({ id: 'check-1', network: { hosts: [], blockedHosts: [] } }),
          {
            'network create': {
              stderr: 'Error response from daemon: all predefined address pools have been fully subnetted',
              exitCode: 1
            },
            'network ls': { stdout: 'gitlab-ci-local-1\ngone\ngitlab-ci-local-2\nin-use\n' },
            'network inspect': args =>
              args.at(-1) === 'gone'
                ? { stderr: 'Error: No such network: gone', exitCode: 1 }
                : { stdout: args.at(-1) === 'in-use' ? '3' : '0' }
          }
        )

        if (!Exit.isFailure(exit)) return expect.unreachable()

        const message = String(Cause.squash(exit.cause))

        expect(message).toContain('Docker has no free address pool')
        expect(message).toContain('gitlab-ci-local-1, gitlab-ci-local-2')
        expect(message).not.toContain('in-use')
      })
  )
})

describe('removeLeftJobVolumes', () => {
  const old = '2026-12-01T10:00:00+01:00\n'

  it.live('removes the volumes the job wrapper labelled that no container uses and are over an hour old', () =>
    Effect.gen(function* () {
      const recent = DateTime.formatIso(yield* DateTime.now)

      const { calls } = yield* withFakeDocker(removeLeftJobVolumes, {
        'volume ls': {
          stdout: [
            'gcl-platformOgquality.1a2b3c4d-123456-build',
            'gcl-platformOgquality.1a2b3c4d-123456-tmp',
            'gcl-verify-42-cert',
            'gcl-verify-7-build'
          ].join('\n')
        },
        'volume inspect': args =>
          ({
            'gcl-platformOgquality.1a2b3c4d-123456-tmp': {
              stderr: 'Error response from daemon: get gcl-platformOgquality.1a2b3c4d-123456-tmp: no such volume',
              exitCode: 1
            },
            'gcl-verify-7-build': { stdout: `${recent}\n` }
          })[args.at(-1) ?? ''] ?? { stdout: old }
      })

      expect(calls.find(args => args[1] === 'ls')).toEqual(
        expect.arrayContaining(['--filter', 'dangling=true', '--filter', 'label=kitman.ci-job'])
      )
      expect(calls.filter(args => args[0] === 'volume' && args[1] === 'rm')).toHaveLength(2)
      expect(calls).toEqual(
        expect.arrayContaining([
          ['volume', 'rm', 'gcl-platformOgquality.1a2b3c4d-123456-build'],
          ['volume', 'rm', 'gcl-verify-42-cert']
        ])
      )
    })
  )

  it.live(
    'first removes the stopped containers the job wrapper labelled over an hour ago, so their volumes are no longer in use',
    () =>
      Effect.gen(function* () {
        const recent = DateTime.formatIso(yield* DateTime.now)

        const { calls } = yield* withFakeDocker(removeLeftJobVolumes, {
          ps: { stdout: 'killed\nstarting\n' },
          'container inspect': args => (args.at(-1) === 'starting' ? { stdout: `${recent}\n` } : { stdout: old })
        })

        const listing = calls.find(args => args[0] === 'ps') ?? []

        expect(listing).toEqual(
          expect.arrayContaining([
            '--filter',
            'label=kitman.ci-job',
            '--filter',
            'status=exited',
            '--filter',
            'status=created',
            '--filter',
            'status=dead'
          ])
        )
        expect(listing).not.toContain('status=running')
        expect(calls.filter(args => args[0] === 'rm')).toEqual([['rm', '--volumes', 'killed']])
        expect(calls.findIndex(args => args[0] === 'rm')).toBeLessThan(
          calls.findIndex(args => args[0] === 'volume' && args[1] === 'ls')
        )
      })
  )

  it.live('still removes the volumes when docker cannot list containers', () =>
    Effect.gen(function* () {
      const { calls } = yield* withFakeDocker(removeLeftJobVolumes, {
        ps: { stderr: 'permission denied', exitCode: 1 },
        'volume ls': { stdout: 'gcl-verify-42-build\n' },
        'volume inspect': { stdout: old }
      })

      expect(calls).toContainEqual(['volume', 'rm', 'gcl-verify-42-build'])
    })
  )

  it.live('removes the old job volumes a Runner from before the label left, and no cache or other volume', () =>
    Effect.gen(function* () {
      const legacy = ['gcl-platformOgquality.1a2b3c4d-123456-build', 'gcl-platformOgquality.1a2b3c4d-123456-tmp']
      const labelled = 'gcl-verify-42-build'

      const { calls } = yield* withFakeDocker(removeLeftJobVolumes, {
        'volume ls': args => ({
          stdout: `${(args.includes('label=kitman.ci-job')
            ? [labelled]
            : [...legacy, labelled, 'gcl-platform-node-modules', 'gcl-db-data', 'my-data']
          ).join('\n')}\n`
        }),
        'volume inspect': { stdout: old }
      })

      const removed = calls.filter(args => args[0] === 'volume' && args[1] === 'rm').flatMap(args => args.slice(2))

      expect(removed).toEqual(expect.arrayContaining([...legacy, labelled]))
      expect(removed).not.toContain('gcl-platform-node-modules')
      expect(removed).not.toContain('gcl-db-data')
      expect(removed).not.toContain('my-data')
    })
  )

  it.live(
    'removes the stopped containers that hold an old job volume a killed job left, but not a recent one, then the volume',
    () =>
      Effect.gen(function* () {
        const recent = DateTime.formatIso(yield* DateTime.now)
        const legacy = 'gcl-platformOgquality.1a2b3c4d-123456-build'

        const { calls } = yield* withFakeDocker(removeLeftJobVolumes, {
          'volume ls': args => ({ stdout: args.includes('name=gcl-') ? `${legacy}\n` : '' }),
          'volume inspect': { stdout: old },
          ps: args => ({ stdout: args.includes(`volume=${legacy}`) ? 'killed-job\nstarting-job\n' : '' }),
          'container inspect': args => ({ stdout: args.at(-1) === 'starting-job' ? `${recent}\n` : old })
        })

        const holders = calls.find(args => args[0] === 'ps' && args.includes(`volume=${legacy}`)) ?? []

        expect(holders).toEqual(expect.arrayContaining(['--all', '--filter', 'status=exited']))
        expect(holders).not.toContain('status=running')
        expect(calls.filter(args => args[0] === 'rm')).toEqual([['rm', '--volumes', 'killed-job']])
        expect(calls.findIndex(args => args[0] === 'rm')).toBeLessThan(
          calls.findIndex(args => args[0] === 'volume' && args[1] === 'rm')
        )
        expect(calls).toContainEqual(['volume', 'rm', legacy])
      })
  )

  it.live('keeps an old stopped container that stopped within the hour, as a job between its steps has', () =>
    Effect.gen(function* () {
      const recent = DateTime.formatIso(yield* DateTime.now)
      const legacy = 'gcl-platformOgquality.1a2b3c4d-123456-build'

      const { calls } = yield* withFakeDocker(removeLeftJobVolumes, {
        'volume ls': args => ({ stdout: args.includes('name=gcl-') ? `${legacy}\n` : '' }),
        'volume inspect': { stdout: old },
        ps: args => ({ stdout: args.includes(`volume=${legacy}`) ? 'between-steps\nnever-started\n' : '' }),
        'container inspect': args =>
          args.at(-1) === 'between-steps'
            ? { stdout: `${old.trim()} ${recent}\n` }
            : { stdout: `${old.trim()} 0001-01-01T00:00:00Z\n` }
      })

      expect(calls).toContainEqual([
        'container',
        'inspect',
        '--format',
        '{{.Created}} {{.State.FinishedAt}}',
        'between-steps'
      ])
      expect(calls.filter(args => args[0] === 'rm')).toEqual([['rm', '--volumes', 'never-started']])
    })
  )

  it.live('succeeds when docker cannot list volumes', () =>
    Effect.gen(function* () {
      const { exit } = yield* withFakeDocker(removeLeftJobVolumes, {
        ps: { stderr: 'Cannot connect to the Docker daemon', exitCode: 1 },
        'volume ls': { stderr: 'Cannot connect to the Docker daemon', exitCode: 1 }
      })

      expect(Exit.isSuccess(exit)).toBe(true)
    })
  )

  it.live('looks again later, for a volume docker could not list, or too young to remove, the time before', () =>
    Effect.gen(function* () {
      const { calls } = yield* withFakeDocker(
        removeLeftJobVolumesEvery('20 millis').pipe(Effect.timeout('2 seconds')),
        {
          'volume ls': (_, before) =>
            before === 0
              ? { stderr: 'Cannot connect to the Docker daemon', exitCode: 1 }
              : { stdout: 'gcl-verify-42-build\n' },
          'volume inspect': { stdout: old },
          'volume rm': { stderr: 'no such volume', exitCode: 1 }
        }
      )

      expect(calls.filter(args => args[0] === 'volume' && args[1] === 'rm').length).toBeGreaterThan(0)
    })
  )
})
