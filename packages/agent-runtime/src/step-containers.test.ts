import { describe, expect, it } from '@effect/vitest'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as PlatformError from 'effect/PlatformError'
import * as net from 'node:net'
import {
  diskSpaceFromDf,
  diskSpaceMeter,
  diskSpaceProblem,
  dockerStepContainers,
  labelDockerRequests,
  serveStepDocker
} from './step-containers'
import type { DockerTarget, RunnerContainers } from './runner-slice'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const labels = { 'kitman.step-attempt.a1': '', 'kitman.step-runner.r1': '' }

const request = (head: string, body = '') => `${head}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`

/** Feeds `chunks` through a labeller and returns what it forwards. */
const forwarded = (chunks: readonly string[]) => {
  const labeller = labelDockerRequests(labels)

  return Buffer.concat(chunks.flatMap(chunk => labeller.push(Buffer.from(chunk)))).toString()
}

const bodyOf = (message: string) => JSON.parse(message.slice(message.indexOf('\r\n\r\n') + 4))

describe('labelDockerRequests', () => {
  it('labels a container the agent creates, with its Content-Length fixed', () => {
    const out = forwarded([
      request(
        'POST /v1.47/containers/create?name=pg HTTP/1.1\r\nHost: docker',
        JSON.stringify({ Image: 'postgres', Labels: { app: 'x' } })
      )
    ])

    expect(bodyOf(out)).toEqual({ Image: 'postgres', Labels: { app: 'x', ...labels } })
    expect(out).toContain(`Content-Length: ${Buffer.byteLength(out.slice(out.indexOf('\r\n\r\n') + 4))}\r\n`)
  })

  it('labels a create split across reads and sent chunked, and the networks and volumes it creates', () => {
    const body = JSON.stringify({ Image: 'pgvector/pgvector', Labels: null })
    const chunked = `POST /containers/create HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`
    const out = forwarded([chunked.slice(0, 20), chunked.slice(20, 70), chunked.slice(70)])

    expect(bodyOf(out)).toEqual({ Image: 'pgvector/pgvector', Labels: labels })
    expect(out).not.toContain('chunked')
    expect(bodyOf(forwarded([request('POST /v1.47/networks/create HTTP/1.1', '{"Name":"n"}')])).Labels).toEqual(labels)
    expect(bodyOf(forwarded([request('POST /volumes/create HTTP/1.1', '{"Name":"v"}')])).Labels).toEqual(labels)
  })

  it('puts each container the agent creates, handed on or not, in the cgroup parent it is given, over its own', () => {
    const labeller = labelDockerRequests(labels, undefined, { cgroupParent: 'kitman-runner.slice' })
    const through = (message: string) => bodyOf(Buffer.concat(labeller.push(Buffer.from(message))).toString())

    expect(
      through(
        request(
          'POST /v1.47/containers/create HTTP/1.1',
          '{"Image":"kindest/node","HostConfig":{"Privileged":true,"CgroupParent":"/"}}'
        )
      )
    ).toEqual({
      Image: 'kindest/node',
      HostConfig: { Privileged: true, CgroupParent: 'kitman-runner.slice' },
      Labels: labels
    })
    expect(through(request('POST /containers/create HTTP/1.1', '{"Labels":{"kitman.handed-on":"review"}}'))).toEqual({
      Labels: { 'kitman.handed-on': 'review' },
      HostConfig: { CgroupParent: 'kitman-runner.slice' }
    })
    expect(through(request('POST /networks/create HTTP/1.1', '{"Name":"n"}'))).toEqual({ Name: 'n', Labels: labels })
    expect(through(request('POST /containers/create HTTP/1.1', '{"HostConfig":null}'))).toEqual({
      HostConfig: { CgroupParent: 'kitman-runner.slice' },
      Labels: labels
    })
  })

  it('leaves a create Docker would refuse, for a HostConfig, CgroupParent or Labels of the wrong type, for Docker to refuse', () => {
    const labeller = labelDockerRequests(labels, undefined, { cgroupParent: 'kitman-runner.slice' })

    const refused = [
      ...['"privileged"', '[]', '7'].map(hostConfig => `{"Image":"x","HostConfig":${hostConfig}}`),
      '{"Image":"x","HostConfig":{"CgroupParent":7}}',
      '{"Image":"x","Labels":"kitman"}'
    ]

    for (const body of refused) {
      const create = request('POST /containers/create HTTP/1.1', body)

      expect(Buffer.concat(labeller.push(Buffer.from(create))).toString()).toBe(create)
    }
  })

  it('labels a network or volume whatever HostConfig it carries, which Docker ignores there', () => {
    const labeller = labelDockerRequests(labels, undefined, { cgroupParent: 'kitman-runner.slice' })
    const through = (message: string) => bodyOf(Buffer.concat(labeller.push(Buffer.from(message))).toString())

    expect(through(request('POST /networks/create HTTP/1.1', '{"Name":"n","HostConfig":7}'))).toEqual({
      Name: 'n',
      HostConfig: 7,
      Labels: labels
    })
  })

  it("puts a build's containers in the cgroup parent it is given, over the client's", () => {
    const labeller = labelDockerRequests(labels, undefined, { cgroupParent: 'kitman-runner.slice' })
    const build = 'POST /v1.47/build?t=app&cgroupparent=%2F HTTP/1.1\r\nHost: docker\r\nContent-Length: 3\r\n\r\ntar'

    expect(Buffer.concat(labeller.push(Buffer.from(build))).toString()).toBe(
      'POST /v1.47/build?t=app&cgroupparent=kitman-runner.slice HTTP/1.1\r\nHost: docker\r\nContent-Length: 3\r\n\r\ntar'
    )
    expect(Buffer.concat(labelDockerRequests(labels).push(Buffer.from(build))).toString()).toBe(build)
  })

  it("replaces only a build's cgroup parent, leaving the rest of its request line as the client sent it", () => {
    const labeller = labelDockerRequests(labels, undefined, { cgroupParent: 'kitman-runner.slice' })
    const build = 'POST /build?t=a+b&x;y=1&cgroup%70arent=%2F&q=%41\r\nContent-Length: 0\r\n\r\n'

    expect(Buffer.concat(labeller.push(Buffer.from(build))).toString()).toBe(
      'POST /build?t=a+b&x;y=1&q=%41&cgroupparent=kitman-runner.slice\r\nContent-Length: 0\r\n\r\n'
    )
  })

  it('places what a check creates without labelling it, so no Step cleanup reaps it', () => {
    const labeller = labelDockerRequests({}, undefined, { cgroupParent: 'kitman-runner.slice' })
    const through = (message: string) => Buffer.concat(labeller.push(Buffer.from(message))).toString()
    const network = request('POST /networks/create HTTP/1.1', '{"Name":"n"}')

    expect(bodyOf(through(request('POST /containers/create HTTP/1.1', '{"Image":"x"}')))).toEqual({
      Image: 'x',
      HostConfig: { CgroupParent: 'kitman-runner.slice' }
    })
    expect(through(network)).toBe(network)
  })

  it('leaves a container the agent hands on, and every other request, as it is', () => {
    const handedOn = request('POST /containers/create HTTP/1.1', '{"Labels":{"kitman.handed-on":"review"}}')
    const ping = 'GET /_ping HTTP/1.1\r\nHost: docker\r\n\r\n'
    const start = request('POST /containers/abc/start HTTP/1.1', '')

    expect(bodyOf(forwarded([handedOn]))).toEqual({ Labels: { 'kitman.handed-on': 'review' } })
    expect(forwarded([ping, start])).toBe(ping + start)
  })

  it('finds the next create on a kept-alive connection after a chunked upload', () => {
    const upload = 'POST /build HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n5;x=1\r\nhello\r\n0\r\n\r\n'
    const out = forwarded([upload.slice(0, 50), upload.slice(50) + request('POST /containers/create HTTP/1.1', '{}')])

    expect(out.startsWith(upload)).toBe(true)
    expect(bodyOf(out.slice(upload.length))).toEqual({ Labels: labels })
  })

  it('labels a create after a detached exec on the same connection, and passes a hijacked exec through', () => {
    const detachedExec = request('POST /v1.47/exec/e1/start HTTP/1.1', '{"Detach":true,"Tty":false}')
    const create = request('POST /containers/create HTTP/1.1', '{}')
    const out = forwarded([detachedExec + create])

    expect(out.startsWith(detachedExec)).toBe(true)
    expect(bodyOf(out.slice(detachedExec.length))).toEqual({ Labels: labels })

    const attachedExec = request('POST /exec/e1/start HTTP/1.1', '{"Detach":false}')

    expect(forwarded([attachedExec, create])).toBe(attachedExec + create)
  })

  it('answers 100 Continue itself to a client that waits for it before sending what it creates', () => {
    const answers: string[] = []
    const labeller = labelDockerRequests(labels, reply => answers.push(reply.toString()))
    const head = 'POST /containers/create HTTP/1.1\r\nExpect: 100-continue\r\nContent-Length: 2\r\n\r\n'

    expect(labeller.push(Buffer.from(head))).toEqual([])
    expect(answers).toEqual(['HTTP/1.1 100 Continue\r\n\r\n'])

    const out = Buffer.concat(labeller.push(Buffer.from('{}'))).toString()

    expect(out).not.toMatch(/expect/i)
    expect(bodyOf(out)).toEqual({ Labels: labels })
  })

  it('passes everything after an upgraded attach through untouched', () => {
    const attach = 'POST /containers/abc/attach?stream=1 HTTP/1.1\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n'
    const stdin = request('POST /containers/create HTTP/1.1', '{}')

    expect(forwarded([attach, stdin])).toBe(attach + stdin)
  })
})

describe('diskSpaceFromDf', () => {
  it('groups the paths on one filesystem, in bytes', () => {
    const listing = [
      'Filesystem     1024-blocks      Used Available Capacity Mounted on',
      '/dev/nvme0n1p2   976285652 900000000  76285652      93% /',
      'tmpfs             16384000      1000  16383000       1% /tmp',
      '/dev/nvme0n1p2   976285652 900000000  76285652      93% /'
    ].join('\n')

    expect(diskSpaceFromDf(listing, ['/home/runner/.kitman', '/tmp', '/var/lib/docker'])).toEqual([
      { paths: ['/home/runner/.kitman', '/var/lib/docker'], available: 76285652 * 1024, size: 976285652 * 1024 },
      { paths: ['/tmp'], available: 16383000 * 1024, size: 16384000 * 1024 }
    ])
  })

  it('reads a filesystem whose name holds spaces, and leaves out a line it cannot read', () => {
    const listing = [
      'Filesystem     1024-blocks      Used Available Capacity Mounted on',
      'my share:/x y    2000000     1000000   1000000      50% /mnt/my share',
      'garbled'
    ].join('\n')

    expect(diskSpaceFromDf(listing, ['/mnt/my share/work', '/elsewhere'])).toEqual([
      { paths: ['/mnt/my share/work'], available: 1000000 * 1024, size: 2000000 * 1024 }
    ])
  })
})

describe('diskSpaceMeter', () => {
  it.live('measures each path on its own, leaving out one it cannot', () =>
    Effect.gen(function* () {
      const measure = yield* diskSpaceMeter
      const disks = yield* measure(['/kitman-missing-path', import.meta.dirname])

      expect(disks.map(disk => disk.paths)).toEqual([[import.meta.dirname]])
      expect(disks[0]?.available).toBeGreaterThan(0)
      expect(disks[0]?.size).toBeGreaterThanOrEqual(disks[0]?.available ?? 0)
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('diskSpaceProblem', () => {
  const gib = 1024 ** 3

  it('reports a disk with less free than 10 GiB or a tenth of it, whichever is less, naming what it holds', () => {
    const problem = diskSpaceProblem([
      { paths: ['/var/lib/docker', '/home/runner/.kitman'], available: 4 * gib, size: 400 * gib },
      { paths: ['/tmp'], available: 3 * gib, size: 20 * gib }
    ])

    expect(problem?.code).toBe('disk_nearly_full')
    expect(problem?.message).toContain('/var/lib/docker')
    expect(problem?.message).toContain('4.0 GiB')
    expect(problem?.message).not.toContain('/tmp')
    expect(problem?.fix).toContain('docker volume prune')
  })

  it('reports nothing while each disk has room', () => {
    expect(
      diskSpaceProblem([
        { paths: ['/'], available: 11 * gib, size: 2000 * gib },
        { paths: ['/small'], available: 2.5 * gib, size: 20 * gib }
      ])
    ).toBeUndefined()
  })
})

const placedAt = (target: DockerTarget, noted: string[] = []): RunnerContainers => ({
  target: Effect.sync(() => target),
  cgroupParent: Effect.sync(() => target.cgroupParent),
  noteOutside: ({ containers, reason }) => Effect.sync(() => void noted.push(`${containers}: ${reason}`)),
  refresh: Effect.void,
  outsideSlice: () => []
})

describe('dockerStepContainers', () => {
  it.effect(
    "notes on the Runner's report a Step whose Docker proxy failed to open, so what it starts is not placed",
    () =>
      Effect.gen(function* () {
        const noted: string[] = []
        const placement = placedAt({ socket: '/run/user/1000/docker.sock', cgroupParent: 'kitman-runner.slice' }, noted)

        const failingFs = FileSystem.makeNoop({
          makeTempDirectory: () =>
            Effect.fail(PlatformError.badArgument({ module: 'FileSystem', method: 'makeTempDirectory' }))
        })

        const containers = yield* dockerStepContainers(placement).pipe(
          Effect.provideService(FileSystem.FileSystem, failingFs)
        )

        expect(yield* Effect.scoped(containers.environment('runner-1', 'attempt-1'))).toEqual({})
        expect(noted).toEqual([
          expect.stringMatching(
            /^The containers its Steps and checks may have started with Docker after their Docker proxy failed to open: they reach Docker directly/
          )
        ])
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('opens no proxy, and notes nothing, for a check whose containers it neither labels nor places', () =>
    Effect.gen(function* () {
      const noted: string[] = []
      const placement = placedAt({ socket: '/run/docker.sock', cgroupParent: undefined }, noted)

      const failingFs = FileSystem.makeNoop({
        makeTempDirectory: () =>
          Effect.fail(PlatformError.badArgument({ module: 'FileSystem', method: 'makeTempDirectory' }))
      })

      const containers = yield* dockerStepContainers(placement).pipe(
        Effect.provideService(FileSystem.FileSystem, failingFs)
      )

      expect(yield* Effect.scoped(containers.checkEnvironment('check-1'))).toEqual({})
      expect(noted).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect(
    'leaves Steps reaching Docker other than on a Unix socket to it directly, which the placement reports',
    () =>
      Effect.gen(function* () {
        const containers = yield* dockerStepContainers()

        expect(yield* Effect.scoped(containers.environment('runner-1', 'attempt-1'))).toEqual({})
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { DOCKER_HOST: 'tcp://127.0.0.1:2375' } })
        ),
        Effect.provide(BunServices.layer)
      )
  )
})

describe.skipIf(!unixSocketsAllowed)('dockerStepContainers on a switched Docker', () => {
  it.live('sends a Step started after the Docker context changed to the daemon now found, in its slice', () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-docker-test-' })

      const daemon = (name: string) =>
        Effect.gen(function* () {
          const received: Buffer[] = []

          const server = net.createServer(socket =>
            socket.on('data', data => {
              received.push(Buffer.from(data))

              if (Buffer.concat(received).toString().includes('}'))
                socket.end('HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\n{}')
            })
          )

          yield* Effect.acquireRelease(
            Effect.callback<void>(resume => void server.listen(`${dir}/${name}.sock`, () => resume(Effect.void))),
            () => Effect.sync(() => server.close())
          )

          return { socket: `${dir}/${name}.sock`, received }
        })

      const root = yield* daemon('root')
      const rootless = yield* daemon('rootless')
      let target: DockerTarget = { socket: root.socket, cgroupParent: undefined }
      const containers = yield* dockerStepContainers({ ...placedAt(target), target: Effect.sync(() => target) })

      target = { socket: rootless.socket, cgroupParent: 'kitman-runner.slice' }
      const environment = yield* containers.environment('r1', 'a1')

      yield* Effect.callback<void>(resume => {
        const client = net.connect((environment['DOCKER_HOST'] ?? '').slice('unix://'.length))

        client.on('data', () => undefined)
        client.on('end', () => resume(Effect.void))
        client.write(request('POST /containers/create HTTP/1.1', '{"Image":"kindest/node"}'))
      })

      expect(root.received).toEqual([])
      expect(bodyOf(Buffer.concat(rootless.received).toString())).toMatchObject({
        HostConfig: { CgroupParent: 'kitman-runner.slice' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe.skipIf(!unixSocketsAllowed)('serveStepDocker', () => {
  it.live('forwards what the agent sends to the daemon, labelled, and the daemon’s answers back', () =>
    Effect.gen(function* () {
      const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-docker-test-' })
      const received: Buffer[] = []

      const daemon = net.createServer(socket =>
        socket.on('data', data => {
          received.push(Buffer.from(data))

          if (Buffer.concat(received).toString().includes('}'))
            socket.end('HTTP/1.1 201 Created\r\nContent-Length: 2\r\n\r\n{}')
        })
      )

      yield* Effect.acquireRelease(
        Effect.callback<void>(resume => void daemon.listen(`${dir}/daemon.sock`, () => resume(Effect.void))),
        () => Effect.sync(() => daemon.close())
      )

      const socket = yield* serveStepDocker({ upstream: `${dir}/daemon.sock`, socket: `${dir}/agent.sock`, labels })

      const answer = yield* Effect.callback<string>(resume => {
        const client = net.connect(socket)
        const chunks: Buffer[] = []

        client.on('data', data => chunks.push(Buffer.from(data)))
        client.on('end', () => resume(Effect.succeed(Buffer.concat(chunks).toString())))
        client.write(request('POST /containers/create HTTP/1.1', '{"Image":"postgres"}'))
      })

      expect(answer).toContain('201 Created')
      expect(bodyOf(Buffer.concat(received).toString())).toEqual({ Image: 'postgres', Labels: labels })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
