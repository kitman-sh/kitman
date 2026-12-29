import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import * as net from 'node:net'
import {
  dockerCheckPostgres,
  liveReplicaIds,
  orphanedCheckPostgres,
  postgresSocketForwarder,
  removeAbandonedCheckPostgres,
  removeCheckPostgres,
  srtPostgresTunnel
} from './check-postgres'
import { checkPostgresUrl, publishedPort } from './check-postgres-container'
import { runCommand, runProcess } from './command'
import { type MachineProcess, MachineProcesses } from './machine-processes'
import { processIdentity } from './process-identity'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const succeeds = (command: string) =>
  Effect.runPromise(
    runCommand('sh', ['-c', command]).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
      Effect.provide(BunServices.layer)
    )
  )

const socatOnPath = await succeeds('command -v socat')

const dockerReachable = await succeeds('docker info')

/** Postgres's SSLRequest, which a server answers with `N` when it offers no SSL. */
const sslRequest = Uint8Array.of(0, 0, 0, 8, 4, 210, 22, 47)

const isSslRequest = (data: Uint8Array) => data.length === 8 && data.every((byte, index) => byte === sslRequest[index])

/** A port nothing listens on now, so the test never meets a Postgres on 5432. */
const freePort = () => {
  const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data: () => undefined } })
  const { port } = server

  server.stop(true)

  return port
}

describe('liveReplicaIds', () => {
  it('counts itself, and the others not stopped that beat within their leases', () => {
    const now = Date.parse('2026-11-08T12:00:00Z')

    expect(
      liveReplicaIds(
        [
          { id: 'beating', status: 'active', lastHeartbeatAt: '2026-11-08T11:59:30Z' },
          { id: 'draining', status: 'draining', lastHeartbeatAt: '2026-11-08T11:59:30Z' },
          { id: 'crashed', status: 'active', lastHeartbeatAt: '2026-11-08T11:50:00Z' },
          { id: 'stopped', status: 'stopped', lastHeartbeatAt: '2026-11-08T11:59:59Z' },
          { id: 'never', status: 'active' }
        ],
        'self',
        now
      )
    ).toEqual(new Set(['self', 'beating', 'draining']))
  })
})

describe('orphanedCheckPostgres', () => {
  it('keeps the containers of live Replicas, and of none it cannot tell', () => {
    expect(orphanedCheckPostgres('abc replica-1\ndef replica-2\nghi \n', new Set(['replica-1']))).toEqual([
      'def',
      'ghi'
    ])
    expect(orphanedCheckPostgres('', new Set())).toEqual([])
  })
})

describe('publishedPort', () => {
  it('reads the port docker published on loopback', () => {
    expect(publishedPort('127.0.0.1:49153\n')).toBe(49_153)
    expect(publishedPort('')).toBeUndefined()
  })
})

/** Answers an SSLRequest with `N`, as Postgres does, and echoes anything else. */
const postgresLikeEcho = () =>
  Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: (socket, data) => void socket.write(isSslRequest(data) ? 'N' : data) }
  })

/**
 * A Postgres-like echo server, and an HTTP proxy in front of it that keeps each Proxy-Authorization and answers CONNECT,
 * or refuses it with 403 when `refuse` is set.
 */
const proxiedEcho = (refuse = false) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const echo = postgresLikeEcho()

      const auths: string[] = []
      const targets: string[] = []

      type Tunnel = { upstream?: Bun.Socket<undefined>; head: string }

      const proxy = Bun.listen<Tunnel>({
        hostname: '127.0.0.1',
        port: 0,
        socket: {
          open: socket => void (socket.data = { head: '' }),
          data: (socket, data) => {
            const tunnel = socket.data

            if (tunnel.upstream !== undefined) return void tunnel.upstream.write(data)
            tunnel.head += new TextDecoder().decode(data)

            if (!tunnel.head.includes('\r\n\r\n')) return
            const [request = '', ...headers] = tunnel.head.split('\r\n')

            targets.push(request.split(' ')[1] ?? '')
            auths.push(
              headers
                .find(header => header.toLowerCase().startsWith('proxy-authorization:'))
                ?.slice(20)
                .trim() ?? ''
            )

            if (refuse) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
            // The client writes nothing more until it has the answer.
            void Bun.connect({
              hostname: '127.0.0.1',
              port: echo.port,
              socket: {
                data: (_upstream, reply) => void socket.write(reply),
                close: () => {
                  socket.end()
                }
              }
            }).then(upstream => {
              tunnel.upstream = upstream
              socket.write('HTTP/1.1 200 Connection established\r\n\r\n')
            })
          },
          close: socket => {
            socket.data.upstream?.end()
          }
        }
      })

      return { echo, proxy, auths, targets }
    }),
    servers => Effect.sync(() => (servers.echo.stop(true), servers.proxy.stop(true)))
  )

describe.skipIf(!socatOnPath)('srtPostgresTunnel', () => {
  it.effect(
    'tunnels the check’s loopback port to the Runner’s through the proxy, with its decoded credential',
    () =>
      Effect.gen(function* () {
        const servers = yield* proxiedEcho()
        const listen = freePort()

        const ran = yield* runProcess(
          [
            'sh',
            '-c',
            srtPostgresTunnel(servers.echo.port, listen),
            'sh',
            // Writing on until the echo is back: a half-closed client is closed for good here.
            `(printf ping; sleep 1) | socat - TCP:127.0.0.1:${listen}; echo; exit 7`
          ],
          {
            env: { HTTP_PROXY: `http://srt.dXNlcg%3D%3D:token@127.0.0.1:${servers.proxy.port}` },
            timeout: '20 seconds'
          }
        )

        expect(ran).toEqual({ exitCode: 7, output: 'ping\n' })
        expect(servers.targets.at(-1)).toBe(`127.0.0.1:${servers.echo.port}`)
        expect(servers.auths.at(-1)).toBe(`Basic ${btoa('srt.dXNlcg==:token')}`)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    30_000
  )

  it.effect(
    'runs no check, and says why, when the proxy refuses the CONNECT',
    () =>
      Effect.gen(function* () {
        const servers = yield* proxiedEcho(true)

        const ran = yield* runProcess(
          ['sh', '-c', srtPostgresTunnel(servers.echo.port, freePort()), 'sh', 'echo ran'],
          { env: { HTTP_PROXY: `http://127.0.0.1:${servers.proxy.port}` }, timeout: '30 seconds' }
        )

        expect(ran.exitCode).toBe(1)
        expect(ran.output).toContain('the Postgres tunnel did not open: Postgres did not answer through it')
        expect(ran.output).toContain('Forbidden')
        expect(ran.output).not.toContain('ran')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )

  it.effect(
    'runs no check when something else holds its port',
    () =>
      Effect.gen(function* () {
        const servers = yield* proxiedEcho()

        const squatter = yield* Effect.acquireRelease(Effect.sync(postgresLikeEcho), server =>
          Effect.sync(() => server.stop(true))
        )

        const ran = yield* runProcess(
          ['sh', '-c', srtPostgresTunnel(servers.echo.port, squatter.port), 'sh', 'echo ran'],
          { env: { HTTP_PROXY: `http://127.0.0.1:${servers.proxy.port}` }, timeout: '30 seconds' }
        )

        expect(ran.exitCode).toBe(1)
        expect(ran.output).toContain('its listener stopped')
        expect(ran.output).not.toContain('ran')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})

describe.skipIf(!unixSocketsAllowed)('postgresSocketForwarder', () => {
  it.effect('forwards its socket to the Runner’s port, and removes it with its scope', () =>
    Effect.gen(function* () {
      const echo = yield* Effect.acquireRelease(Effect.sync(postgresLikeEcho), server =>
        Effect.sync(() => server.stop(true))
      )

      const scope = yield* Scope.make()
      const dir = yield* postgresSocketForwarder(echo.port).pipe(Scope.provide(scope))

      const answer = yield* Effect.callback<string, Error>(resume => {
        const client = net.connect(`${dir}/.s.PGSQL.5432`, () => client.write(sslRequest))

        client.once('data', data => (resume(Effect.succeed(data.toString())), client.end()))
        client.once('error', error => resume(Effect.fail(error)))
      })

      expect(answer).toBe('N')
      yield* Scope.close(scope, Exit.void)
      expect(yield* runCommand('sh', ['-c', `test -e ${dir} && echo there || echo gone`])).toBe('gone\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

/** Makes each `docker rm` take `seconds` longer, as on a loaded host. */
const slowDockerRemoval = (seconds: number) =>
  Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    ChildProcessSpawner.make(command =>
      spawner.spawn(
        Predicate.isTagged(command, 'StandardCommand') && command.command === 'docker' && command.args[0] === 'rm'
          ? ChildProcess.make('sh', ['-c', `sleep ${seconds} && exec docker "$@"`, 'sh', ...command.args])
          : command
      )
    )
  )

describe("A check's Postgres container", () => {
  const recordingDockerSpawner = Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner
    const ran: (readonly string[])[] = []

    const spawner = ChildProcessSpawner.make(command => {
      if (Predicate.isTagged(command, 'StandardCommand')) {
        const args = command.args.map(String)
        ran.push(args)

        if (args[0] === 'port') return real.spawn(ChildProcess.make('printf', ['127.0.0.1:49153\n']))

        if (args[0] === 'run')
          return real.spawn(ChildProcess.make('sh', ['-c', 'echo started; exec cat'], command.options))

        return real.spawn(ChildProcess.make('true', []))
      }

      return real.spawn(command)
    })

    return { ran, spawner }
  })

  it.live("runs in the Runner's slice when given it", () =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      const ran: (readonly string[])[] = []

      // Each docker command is recorded and fails, so the start stops after its `docker run`.
      const spawner = ChildProcessSpawner.make(command => {
        if (Predicate.isTagged(command, 'StandardCommand')) ran.push(command.args.map(String))

        return real.spawn(ChildProcess.make('false', []))
      })

      yield* dockerCheckPostgres('runner-1', 'replica-1', { cgroupParent: Effect.succeed('kitman-runner.slice') })(
        'check-1'
      ).pipe(Effect.scoped, Effect.flip, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      const runArgs = ran.find(([verb]) => verb === 'run') ?? []
      expect(runArgs[runArgs.indexOf('--cgroup-parent') + 1]).toBe('kitman-runner.slice')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect(
    'mounts PGDATA on tmpfs, combines kitman and template1 setup into one docker exec, and skips abandoned sweep when opted out',
    () =>
      Effect.gen(function* () {
        const { ran, spawner } = yield* recordingDockerSpawner

        yield* dockerCheckPostgres('runner-1', 'replica-1', { sweepAbandonedOnStart: false })('check-2').pipe(
          Effect.scoped,
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)
        )

        expect(ran.some(([verb]) => verb === 'ps')).toBe(false)
        const runArgs = ran.find(([verb]) => verb === 'run') ?? []
        expect(runArgs).toContain('--tmpfs')
        expect(runArgs[runArgs.indexOf('--tmpfs') + 1]).toBe('/var/lib/postgresql/data:rw,noexec,nosuid,size=2g')

        const execs = ran.filter(([verb]) => verb === 'exec')
        expect(execs).toHaveLength(2)
        expect(execs[0]?.[2]).toBe('pg_isready')
        expect(execs[1]?.[2]).toBe('sh')
        expect(execs[1]?.[4]).toContain('--dbname kitman')
        expect(execs[1]?.[4]).toContain('--dbname template1')
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('sweeps abandoned containers on start by default', () =>
    Effect.gen(function* () {
      const { ran, spawner } = yield* recordingDockerSpawner

      yield* dockerCheckPostgres(
        'runner-1',
        'replica-1'
      )('check-3').pipe(Effect.scoped, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      expect(ran.some(([verb]) => verb === 'ps')).toBe(true)
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('the check Postgres containers left behind', () => {
  /** The ids `remove` removes from a docker with `containers`, whose `process` label may be missing. */
  const removedBy = (
    remove: Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner>,
    containers: readonly { readonly id: string; readonly replica: string; readonly process?: string | undefined }[]
  ) =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      const removed: string[] = []

      const docker = (args: readonly string[]) => {
        if (args[0] === 'rm') removed.push(...args.slice(1).filter(arg => !arg.startsWith('--')))

        if (args[0] !== 'ps') return ''

        return args.includes('label=kitman.check-postgres-process')
          ? containers.flatMap(({ id, process }) => (process === undefined ? [] : [`${id} ${process}\n`])).join('')
          : containers.map(({ id, replica }) => `${id} ${replica}\n`).join('')
      }

      const spawner = ChildProcessSpawner.make(command =>
        real.spawn(
          Predicate.isTagged(command, 'StandardCommand') && command.command === 'docker'
            ? ChildProcess.make('printf', ['%s', docker(command.args.map(String))])
            : command
        )
      )

      yield* remove.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

      return removed
    })

  const containers = Effect.gen(function* () {
    const running = yield* processIdentity(process.pid)

    return [
      { id: 'running', replica: 'stopped', process: running },
      { id: 'killed', replica: 'stopped', process: running?.replace(/[^/]+$/, '1') },
      { id: 'elsewhere', replica: 'stopped', process: running?.replace(/^[^/]+/, 'elsewhere') },
      { id: 'unlabelled', replica: 'stopped' },
      { id: 'live', replica: 'live', process: running?.replace(/^[^/]+/, 'elsewhere') }
    ]
  })

  it.live('go once their process is gone, and stay while it runs or cannot be told', () =>
    Effect.gen(function* () {
      expect(yield* removedBy(removeAbandonedCheckPostgres, yield* containers)).toEqual(['killed'])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('go with their stopped Replica, unless their process still runs', () =>
    Effect.gen(function* () {
      expect(yield* removedBy(removeCheckPostgres('runner-1', new Set(['live'])), yield* containers)).toEqual([
        'killed',
        'elsewhere',
        'unlabelled'
      ])
    }).pipe(Effect.provide(BunServices.layer))
  )

  /**
   * A docker that keeps the containers it is told to run, an attached one until its stdin closes, removes none while
   * `refusesRemoval`, and reports each run as failed while `failsStart`, though it keeps its container.
   */
  const dockerKeepingContainers = Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner
    const state = { refusesRemoval: false, failsStart: false }
    let kept: { readonly id: string; readonly name: string; readonly labels: ReadonlyMap<string, string> }[] = []

    const valuesOf = (args: readonly string[], flag: string) =>
      args.flatMap((arg, index) => (args[index - 1] === flag ? [arg] : []))

    const labelOf = (label: string) => {
      const [key = '', ...value] = label.split('=')

      return [key, value.join('=')] as const
    }

    const listed = (args: readonly string[]) =>
      kept
        .filter(({ labels }) =>
          valuesOf(args, '--filter').every(filter => {
            const [key, value] = labelOf(filter.replace(/^label=/, ''))

            return labels.has(key) && (value === '' || labels.get(key) === value)
          })
        )
        .map(({ id, name, labels }) =>
          (valuesOf(args, '--format')[0] ?? '{{.ID}}')
            .replaceAll('{{.ID}}', id)
            .replaceAll('{{.Names}}', name)
            .replaceAll(/\{\{\.Label "([^"]+)"\}\}/g, (_, key: string) => labels.get(key) ?? '')
        )
        .join('\n')

    const answer = (args: readonly string[]) => {
      if (args[0] === 'run') {
        const id = `container-${kept.length + 1}`

        kept.push({
          id,
          name: valuesOf(args, '--name')[0] ?? '',
          labels: new Map(valuesOf(args, '--label').map(labelOf))
        })

        return id
      }

      if (args[0] === 'rm') kept = kept.filter(({ id, name }) => !args.includes(id) && !args.includes(name))

      if (args[0] === 'port') return '127.0.0.1:49153'

      return args[0] === 'ps' ? listed(args) : ''
    }

    const spawner = ChildProcessSpawner.make(command => {
      if (!Predicate.isTagged(command, 'StandardCommand') || command.command !== 'docker') return real.spawn(command)
      const args = command.args.map(String)

      if (args[0] === 'rm' && state.refusesRemoval) return real.spawn(ChildProcess.make('false', []))
      const answered = answer(args)

      if (args[0] === 'run' && state.failsStart) return real.spawn(ChildProcess.make('false', []))

      if (args[0] === 'run' && args.includes('--interactive'))
        return Effect.tap(
          real.spawn(ChildProcess.make('sh', ['-c', 'echo started; exec cat'], command.options)),
          attached =>
            Effect.exit(attached.exitCode).pipe(
              Effect.andThen(Effect.sync(() => (kept = kept.filter(({ id }) => id !== answered)))),
              Effect.forkDetach({ startImmediately: true })
            )
        )

      return real.spawn(ChildProcess.make('printf', ['%s', answered]))
    })

    return { state, spawner, names: () => kept.map(({ name }) => name) }
  })

  it.live('go once their check has ended, though docker refused to remove them then and their process still runs', () =>
    Effect.gen(function* () {
      const docker = yield* dockerKeepingContainers

      yield* Effect.gen(function* () {
        const start = dockerCheckPostgres('runner-1', 'replica-1', { sweepAbandonedOnStart: false })
        const going = yield* start('going')
        const endedCheck = yield* Scope.make()
        const ended = yield* start('ended').pipe(Scope.provide(endedCheck))

        docker.state.refusesRemoval = true
        yield* Scope.close(endedCheck, Exit.void)
        yield* Effect.sync(() => docker.names().includes(ended.container)).pipe(
          Effect.repeat({ schedule: Schedule.spaced('100 millis'), times: 50, until: left => !left })
        )

        expect(docker.names()).toEqual([going.container])
      }).pipe(Effect.scoped, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, docker.spawner))
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('go when docker made them but reported their start as failed', () =>
    Effect.gen(function* () {
      const docker = yield* dockerKeepingContainers

      yield* Effect.gen(function* () {
        const start = dockerCheckPostgres('runner-1', 'replica-1', { sweepAbandonedOnStart: false })
        const going = yield* start('going')

        docker.state.failsStart = true
        yield* start('failed').pipe(Effect.scoped, Effect.flip)
        expect(docker.names()).toEqual([going.container])
      }).pipe(Effect.scoped, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, docker.spawner))
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('the check Postgres containers an earlier Kitman left without naming their process', () => {
  /** Runs as long as the machine does, and starts no check. */
  const init: MachineProcess = {
    pid: 1,
    parent: 0,
    startedAt: 0,
    argv: ['/sbin/init'],
    executable: undefined,
    cgroup: '0::/init.scope'
  }

  /** A process started before every container, unless `fields` say otherwise. */
  const running = (argv: readonly string[], fields: Partial<MachineProcess> = {}): MachineProcess => ({
    ...init,
    pid: 4_000_001,
    parent: 1,
    startedAt: 1000,
    argv,
    ...fields
  })

  const installed = (version: string) => `/home/dev/.local/share/kitman/versions/${version}/kitman`

  type Left = { readonly id: string; readonly pid: number; readonly startedAt: number; readonly process?: string }

  const left: Left = { id: 'left', pid: 5_000_001, startedAt: 2000 }

  const containerProcess = ({ id, pid, startedAt }: Left): MachineProcess =>
    running(['postgres'], { pid, startedAt, cgroup: `0::/system.slice/docker-${id}.scope` })

  /** The ids the sweep removes from a docker with `containers`, on a machine whose processes are `processes`. */
  const sweptWhere = (
    containers: readonly Left[],
    processes: readonly MachineProcess[] | undefined,
    dockerHost = 'unix:///var/run/docker.sock'
  ) =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      const removed: string[] = []

      const docker = (args: readonly string[]) => {
        if (args[0] === 'rm') removed.push(...args.slice(1).filter(arg => !arg.startsWith('--')))

        if (args[0] === 'inspect')
          return containers.flatMap(({ id, pid }) => (args.includes(id) ? [`${id} ${pid}\n`] : [])).join('')

        return args[0] === 'ps' && args.includes('label=kitman.check-postgres=kitman-verify-run')
          ? containers.map(({ id, process = '' }) => `${id} ${process}\n`).join('')
          : ''
      }

      const spawner = ChildProcessSpawner.make(command =>
        real.spawn(
          Predicate.isTagged(command, 'StandardCommand') && command.command === 'docker'
            ? ChildProcess.make('printf', ['%s', docker(command.args.map(String))])
            : command
        )
      )

      yield* removeAbandonedCheckPostgres.pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(MachineProcesses, Effect.succeed(processes)),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOCKER_HOST: dockerHost } })
        )
      )

      return removed
    }).pipe(Effect.provide(BunServices.layer))

  /** {@link sweptWhere} the containers run on this machine beside `others`. */
  const swept = (containers: readonly Left[], others: readonly MachineProcess[]) =>
    sweptWhere(containers, [init, ...containers.map(containerProcess), ...others])

  it.effect('go when nothing else runs', () =>
    Effect.gen(function* () {
      expect(yield* swept([left], [])).toEqual(['left'])
    })
  )

  it.effect.each([
    { argv: ['kitman', 'verify', 'run'], executable: undefined },
    { argv: ['kitman', 'verify', 'run', 'test'], executable: installed('0.145.1') },
    { argv: ['kitman', 'verify', 'run'], executable: installed('dev') },
    { argv: ['bun', '/work/my repo/apps/cli/src/index.ts', 'verify', '--json', 'run'], executable: '/usr/bin/bun' },
    { argv: ['/usr/bin/kitman', 'runner', 'start', '--runner', 'runner-1'], executable: installed('v0.145.1') }
  ])('stay while an older $argv from $executable runs', ({ argv, executable }) =>
    Effect.gen(function* () {
      const earlier: Left = { id: 'earlier', pid: 5_000_002, startedAt: 500 }

      expect(yield* swept([earlier, left], [running(argv, { executable })])).toEqual(['earlier'])
    })
  )

  it.effect.each([
    { argv: ['kitman', 'mcp', 'run'] },
    { argv: ['kitman', 'verify', 'wait', 'vq-1'] },
    { argv: ['bash', '-c', 'kitman verify run; sleep 1000'] },
    { argv: ['claude', 'Start it with kitman runner start'] }
  ])('go while an older $argv runs, which starts no check', ({ argv }) =>
    Effect.gen(function* () {
      expect(yield* swept([left], [running(argv)])).toEqual(['left'])
    })
  )

  it.effect('go while a Runner supervisor and its workers, older than them, run', () =>
    Effect.gen(function* () {
      const start = ['kitman', 'runner', 'start', '--runner', 'runner-1']

      expect(
        yield* swept(
          [left],
          [
            running(start, { pid: 100 }),
            running(start, { pid: process.pid, parent: 100, startedAt: 3000 }),
            running(start, { pid: 101, parent: 100 })
          ]
        )
      ).toEqual(['left'])
    })
  )

  it.effect('stay while an older Runner that a wrapper started runs', () =>
    Effect.gen(function* () {
      const start = ['kitman', 'runner', 'start', '--runner', 'runner-1']

      expect(
        yield* swept(
          [left],
          [running(['timeout', '1d', ...start], { pid: 100 }), running(start, { pid: 101, parent: 100 })]
        )
      ).toEqual([])
    })
  )

  it.effect.each([
    { typed: ['bun', 'apps/cli/src/index.ts'] },
    { typed: ['bun', './index.ts'] },
    { typed: ['bun', '../cli/src/index.ts'] },
    { typed: ['/usr/bin/bun', '/work/apps/cli/src/index.ts'] }
  ])('go while a Runner supervisor started as $typed and its worker run from a checkout', ({ typed }) =>
    Effect.gen(function* () {
      const start = ['runner', 'start', 'runner-1']
      const worker = ['/usr/bin/bun', '/work/apps/cli/src/index.ts', ...start]

      expect(
        yield* swept([left], [running([...typed, ...start], { pid: 100 }), running(worker, { pid: 101, parent: 100 })])
      ).toEqual(['left'])
    })
  )

  it.effect('stay while an older Runner from a checkout that a wrapper started runs', () =>
    Effect.gen(function* () {
      const start = ['bun', '/work/apps/cli/src/index.ts', 'runner', 'start', 'runner-1']

      expect(
        yield* swept(
          [left],
          [running(['timeout', '1d', ...start], { pid: 100 }), running(start, { pid: 101, parent: 100 })]
        )
      ).toEqual([])
    })
  )

  it.effect.each([{ argv: ['kitman', 'verify', 'run'] }, { argv: ['kitman', 'runner', 'start'] }])(
    'go while an older $argv runs that names its process on what it starts',
    ({ argv }) =>
      Effect.gen(function* () {
        for (const executable of [installed('0.145.2'), installed('v0.198.0'), `${installed('0.146.0')} (deleted)`])
          expect(yield* swept([left], [running(argv, { executable })])).toEqual(['left'])

        expect(yield* swept([left], [running(argv, { pid: process.pid })])).toEqual(['left'])
      })
  )

  it.effect('stay on a daemon of another machine or a VM, whose clients may be out of sight', () =>
    Effect.gen(function* () {
      expect(yield* sweptWhere([left], [init, containerProcess(left)], 'ssh://build-box')).toEqual([])
      // A forwarded socket: the daemon's pid is no process here, or another one.
      expect(yield* sweptWhere([left], [init])).toEqual([])
      expect(yield* sweptWhere([left], [init, running(['postgres'], { pid: left.pid })])).toEqual([])
    })
  )

  it.effect('stay when this process does not see every other', () =>
    Effect.gen(function* () {
      expect(yield* sweptWhere([left], undefined)).toEqual([])
    })
  )

  it.effect('are told from those that name their process', () =>
    Effect.gen(function* () {
      expect(yield* swept([{ ...left, process: 'elsewhere/1/1' }], [])).toEqual([])
    })
  )
})

/**
 * Starts a check Postgres as a process of its own, prints its container's name, and goes on until killed. The container
 * does not name that process, so no sweep of a Runner on this machine removes it.
 */
const holdingProcess = `
  import * as BunServices from '@effect/platform-bun/BunServices'
  import * as Effect from 'effect/Effect'
  import { ChildProcess, ChildProcessSpawner } from 'effect/process'
  import { dockerCheckPostgres } from './check-postgres'

  const unnamed = Effect.updateService(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    ChildProcessSpawner.make(command =>
      spawner.spawn(
        ChildProcess.make(
          command.command,
          command.args.map(arg => (arg.startsWith('kitman.check-postgres-process=') ? 'unnamed' : arg)),
          command.options
        )
      )
    )
  )

  setInterval(() => {}, 1000)
  await Effect.runPromise(
    dockerCheckPostgres('runner-test', 'replica-killed', { sweepAbandonedOnStart: false })('check-postgres-killed').pipe(
      Effect.tap(({ container }) => Effect.sync(() => console.log(container))),
      Effect.andThen(Effect.never),
      Effect.scoped,
      unnamed,
      Effect.provide(BunServices.layer)
    )
  )
`

describe.skipIf(!dockerReachable)('dockerCheckPostgres', () => {
  it.live(
    'ends with its killed process, though no sweep removes it, while that of a running one stays',
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        const running = yield* dockerCheckPostgres('runner-test', 'replica-test', { sweepAbandonedOnStart: false })(
          'check-postgres-running'
        )

        const holder = yield* spawner.spawn(
          ChildProcess.make('bun', ['-e', holdingProcess], { cwd: import.meta.dirname, stdin: 'ignore' })
        )

        const [killed = ''] = yield* holder.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.take(1),
          Stream.runCollect
        )

        const isThere = (container: string) =>
          Effect.map(
            runCommand('docker', ['ps', '--all', '--quiet', '--filter', `name=${container}`]),
            listed => listed.trim() !== ''
          )

        expect(killed).toContain('check-postgres-killed')
        expect(yield* isThere(killed)).toBe(true)

        yield* holder.kill({ killSignal: 'SIGKILL' })
        yield* isThere(killed).pipe(
          Effect.repeat({ schedule: Schedule.spaced('250 millis'), times: 80, until: there => !there })
        )

        expect(yield* isThere(killed)).toBe(false)
        expect(yield* isThere(running.container)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    // The first start pulls the image.
    600_000
  )

  // Live: its readiness poll sleeps, which the test clock would hold forever.
  it.live(
    'starts a Postgres that answers its published port as a role that is not a superuser, and removes it with its scope when docker takes past 10 seconds to remove it',
    () =>
      Effect.gen(function* () {
        // Closed by hand below to assert the removal; the finalizer removes the container when an assertion fails first.
        const scope = yield* Effect.acquireRelease(Scope.make(), scope => Scope.close(scope, Exit.void))

        const postgres = yield* dockerCheckPostgres(
          'runner-test',
          'replica-test'
        )('check-postgres-test').pipe(Scope.provide(scope), slowDockerRemoval(15))

        const sql = new Bun.SQL(checkPostgresUrl(postgres, '127.0.0.1', postgres.hostPort))

        const [role] = yield* Effect.promise(
          () => sql`select rolsuper, rolcreaterole from pg_roles where rolname = current_user`
        )

        const extensions = yield* Effect.promise(() => sql`select 1 from pg_extension where extname = 'vector'`)
        // The check's migration, as this role.
        yield* Effect.promise(() => sql`create extension if not exists vector`)
        yield* Effect.promise(() => sql`create schema drizzle`)

        // What the suite's migration tests do as this role: a scratch database from template1, migrated with `vector`.
        yield* Effect.promise(() => sql`create database scratch`)

        const scratch = new Bun.SQL(
          checkPostgresUrl(postgres, '127.0.0.1', postgres.hostPort).replace(/kitman$/, 'scratch')
        )

        yield* Effect.promise(() => scratch`create extension if not exists vector`)
        yield* Effect.promise(() => scratch.begin(tx => tx`set local session_replication_role = replica`))
        yield* Effect.promise(() => scratch.close())

        const program = yield* Effect.promise(() =>
          sql`copy (select 1) to program 'true'`.then(
            () => 'ran',
            (error: Error) => error.message
          )
        )

        yield* Effect.promise(() => sql.close())
        expect(role).toEqual({ rolsuper: false, rolcreaterole: false })
        expect(extensions).toHaveLength(1)
        expect(program).toContain('permission denied')

        const volumes = (yield* runCommand('docker', [
          'inspect',
          '--format',
          '{{range .Mounts}}{{.Name}} {{end}}',
          postgres.container
        ]))
          .trim()
          .split(' ')
          .filter(Boolean)

        yield* Scope.close(scope, Exit.void)
        expect(
          (yield* runCommand('docker', ['ps', '--all', '--quiet', '--filter', `name=${postgres.container}`])).trim()
        ).toBe('')
        // PGDATA is mounted on tmpfs, so no anonymous Docker volume is created.
        expect(volumes).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    // The first start pulls the image.
    600_000
  )
})
