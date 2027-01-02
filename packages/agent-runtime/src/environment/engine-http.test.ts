import { describe, expect, it } from '@effect/vitest'
import type { NetworkHost } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as below
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync
  // oxlint-disable-next-line effecttsgo/node-builtin-import -- the stub serves from outside any Effect
} from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own on a Unix socket
import { createServer, type Server } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { dirname } from 'node:path'
import { temporaryDirectories } from '../temporary-directory.test-support'
import { EgressUnavailable } from '../egress/control'
import { makeInMemoryEgress } from '../egress/in-memory-egress.test-support'
import { certificateId } from '../runner-authority'
import { unixSocketsAllowed } from '../unix-sockets.test-support'
import {
  Engine,
  EngineRefused,
  EnvironmentFileTooLarge,
  EnvironmentImage,
  type EnvironmentNetwork,
  type EnvironmentSpec,
  GiB
} from './engine'
import { engineLayer } from './engine-http'
import { environmentBundle } from './environment-trust'
import type { VmHost } from './vm-host'
import { EngineUnderTest, engineSuite, readCommandOutput } from './engine-suite.test-support'

const temporaryDirectory = temporaryDirectories()

type Machine = {
  readonly name: string
  readonly image: string
  readonly mounts: readonly object[]
  readonly memoryMb: number
  readonly env: Record<string, string>
  labels: Record<string, string>
  state: 'created' | 'running' | 'pausing' | 'paused' | 'stopped'
  /** Grows at every reading, and starts anew at every boot and resume, as smolvm's does. */
  cpuMillis: number
  /** New at each boot and resume, and shown only while it runs. */
  mediationMachineId: string
  readonly directory: string
  readonly sessions: Set<number>
  /** Of its VM, and shown only while it runs. */
  pid: number
}

const testImage = (name: string) => EnvironmentImage.make(`registry.test/${name}@sha256:${'0'.repeat(64)}`)

const missingImage = testImage('missing')

/** What smolvm 1.45.0 says of an image it does not boot, as recorded from it. */
const refusedImages = [
  {
    name: 'one whose registry gives no token without a login',
    image: testImage('denied'),
    said: 'registry authentication failed: token service returned 403 Forbidden: {"errors":[{"code":"DENIED","message":"requested access to the resource is denied"}]}',
    problem: 'needs_login'
  },
  {
    name: 'one whose registry asks for a login',
    image: testImage('unauthorized'),
    said: 'registry returned 401: {"errors":[{"code":"UNAUTHORIZED","message":"authentication required"}]}',
    problem: 'needs_login'
  },
  {
    name: 'one built for another processor',
    image: testImage('arm64'),
    said: "this local image archive is built for architecture 'arm64', but this guest microVM is 'amd64'. A local image archive carries native binaries and cannot run on an incompatible CPU architecture — save the image on or for an 'amd64' system.",
    problem: 'other_platform'
  },
  {
    name: 'a list of images with none for this processor',
    image: testImage('arm64-list'),
    said: 'invalid manifest: no linux/amd64 build available for this machine; the registry has: linux/arm64, unknown/unknown',
    problem: 'other_platform'
  },
  {
    name: 'one whose registry does not answer, which may be over soon',
    image: testImage('unreachable'),
    said: 'HTTP request failed: error sending request for url (https://registry.test/v2/): client error (Connect): dns error',
    problem: undefined
  }
] as const

type Received = { readonly method: string; readonly path: string; readonly body: string }

/**
 * Stands in for smolvm 1.45.0 on `socket`, with the answers recorded from it. Each machine's `/var/tmp` is a directory
 * of its own on this host, where its commands really run, with the programs in `bin` before the host's. So is its
 * `/proc/sys/vm`, which only root may write.
 */
const stubEngine = (directory: string) => {
  const machines = new Map<string, Machine>()
  const received: Received[] = []
  // This host's own would wait for the writes of everything on it.
  mkdirSync(`${directory}/bin`)
  writeFileSync(`${directory}/bin/sync`, '#!/bin/sh\n', { mode: 0o755 })
  // This host's clock is not a machine's to set.
  writeFileSync(`${directory}/bin/date`, '#!/bin/sh\n[ "$1" = -s ] || exec /bin/date "$@"\n', { mode: 0o755 })
  const socket = `${directory}/engine.sock`
  let server: Server | undefined
  let launched = 0
  let cutOff: ((request: Received) => boolean) | undefined

  const inMachine = (machine: Machine, text: string) =>
    text
      .replaceAll('/var/tmp', () => machine.directory)
      .replaceAll('/proc/sys/vm', () => `${machine.directory}/sys-vm`)
      .replaceAll('/etc/hosts', () => `${machine.directory}/hosts`)

  const end = (machine: Machine) => {
    for (const session of machine.sessions)
      try {
        process.kill(-session, 'SIGKILL')
      } catch {}

    machine.sessions.clear()
  }

  /** As the guest's kernel has them at boot. */
  const writeKernelSettings = ({ directory: own }: Machine) => {
    mkdirSync(`${own}/sys-vm`, { recursive: true })
    rmSync(`${own}/sys-vm/overcommit_memory`, { force: true })
    writeFileSync(`${own}/sys-vm/overcommit_memory`, '0\n')
  }

  const launch = (machine: Machine) => {
    if (machine.state !== 'paused') writeKernelSettings(machine)
    launched += 1
    machine.state = 'running'
    machine.cpuMillis = 0
    machine.mediationMachineId = String(launched).padStart(32, '0')
    machine.pid = 2 ** 22 + launched
  }

  const exec = (machine: Machine, given: { command: string[]; env: Record<string, string>; user?: string }) => {
    // It writes to this host's certificate stores.
    if (given.command.some(word => word.includes(environmentBundle)))
      return { status: 200, json: { exitCode: 0, stderr: '', stdoutB64: '' } }

    const command = given.command.map(word => inMachine(machine, word))
    chmodSync(`${machine.directory}/sys-vm/overcommit_memory`, given.user === '0' ? 0o644 : 0o444)

    const { status, stdout, stderr } = spawnSync(
      'sh',
      ['-c', 'PATH="$0:$PATH" exec "$@"', `${directory}/bin`, ...command],
      { env: { ...process.env, ...machine.env, ...given.env }, maxBuffer: 8 * 1024 * 1024 }
    )

    for (const name of new Bun.Glob('*/id').scanSync({ cwd: machine.directory }))
      machine.sessions.add(Number.parseInt(readFileSync(`${machine.directory}/${name}`, 'utf8'), 10))

    return {
      status: 200,
      json: { exitCode: status ?? 137, stderr: stderr.toString(), stdoutB64: stdout.toString('base64') }
    }
  }

  const failure = (status: number, code: string, error: string) => ({ status, json: { error, code } })

  const shown = ({ name, labels, mounts, memoryMb, state, mediationMachineId, pid }: Machine) => ({
    status: 200,
    json: {
      name,
      labels,
      mounts: mounts.map(mount => ({ tag: 'smolvm0', staged: false, ...mount })),
      memoryMb,
      state,
      ...(state === 'running' ? { mediationMachineId, pid } : undefined)
    }
  })

  const answer = (
    { method, path }: Received,
    body: Buffer
  ): { status: number; json: object } | { status: number; bytes: Buffer } => {
    const [, name = '', action = ''] = /^\/api\/v1\/machines\/([^/?]+)\/?([^?]*)/u.exec(path) ?? []
    const json = () => JSON.parse(body.toString())

    if (path === '/api/v1/machines') {
      if (method === 'GET')
        return { status: 200, json: { machines: [...machines.values()].map(each => shown(each).json) } }

      const given = json()

      if (given.from !== undefined && !existsSync(given.from))
        return failure(400, 'BAD_REQUEST', `sidecar file not found: ${given.from}`)

      if (machines.has(given.name)) return failure(409, 'CONFLICT', `machine '${given.name}' already exists`)

      const long = Object.entries<string>(given.labels).find(([, value]) => value.length > 255)

      if (long !== undefined) return failure(422, 'UNPROCESSABLE', `label "${long[0]}" value too long (max 255 chars)`)

      const own = `${directory}/${given.name}`
      const from = given.from === undefined ? undefined : JSON.parse(readFileSync(given.from, 'utf8'))

      if (from === undefined) mkdirSync(own)
      else cpSync(from.directory, own, { recursive: true })

      const made: Machine = {
        name: given.name,
        image: from?.image ?? given.image,
        mounts: given.mounts ?? [],
        memoryMb: from?.memoryMb ?? given.memoryMb,
        env: from?.env ?? given.env,
        labels: given.labels,
        state: 'created',
        cpuMillis: 0,
        mediationMachineId: '',
        directory: own,
        sessions: new Set(),
        pid: 0
      }

      machines.set(made.name, made)

      return shown(made)
    }

    const machine = machines.get(name)

    if (machine === undefined) return failure(404, 'NOT_FOUND', `machine '${name}' not found`)

    if (action === '' && method === 'DELETE') {
      end(machine)
      machines.delete(name)

      return { status: 200, json: { deleted: name } }
    }

    if (action === '') return shown(machine)

    if (action === 'labels') {
      for (const [key, value] of Object.entries<string | null>(json().labels))
        if (value === null) delete machine.labels[key]
        else machine.labels[key] = value

      return shown(machine)
    }

    if (action === 'metrics') {
      const running = machine.state === 'running'
      machine.cpuMillis += 5

      return {
        status: 200,
        json: {
          state: machine.state,
          cpuMillis: running ? machine.cpuMillis : null,
          memoryMb: running ? 64 : null
        }
      }
    }

    if (action === 'start') {
      if (machine.image === missingImage) return failure(404, 'NOT_FOUND', 'image not found in the registry')

      const refused = refusedImages.find(({ image }) => image === machine.image)

      if (refused !== undefined) return failure(500, 'INTERNAL_ERROR', refused.said)

      if (json().egressInterceptor?.mediated !== true)
        return failure(400, 'BAD_REQUEST', 'a mediated machine needs an egressInterceptor')

      if (machine.state !== 'running') launch(machine)

      return shown(machine)
    }

    if (action === 'resume') {
      if (machine.state === 'running') return shown(machine)

      if (machine.state !== 'paused')
        return failure(409, 'CONFLICT', 'machine is not paused; use start for a fresh boot')

      if (json().egressInterceptor?.mediated !== true)
        return failure(400, 'BAD_REQUEST', 'a mediated machine needs an egressInterceptor')
      launch(machine)

      return shown(machine)
    }

    if (action === 'pause' && machine.state === 'paused') return shown(machine)

    if (machine.state !== 'running') return failure(409, 'CONFLICT', 'machine is not running and autoStart is false')

    if (action === 'pause') {
      machine.state = 'paused'

      return shown(machine)
    }

    if (action === 'checkpoint') {
      const saved = `${directory}/saved-${(launched += 1)}`
      cpSync(machine.directory, saved, { recursive: true })

      return {
        status: 200,
        bytes: Buffer.from(
          JSON.stringify({ directory: saved, image: machine.image, env: machine.env, memoryMb: machine.memoryMb })
        )
      }
    }

    if (action === 'exec') return exec(machine, json())

    const file = inMachine(machine, `/${decodeURIComponent(action.replace(/^files\//u, ''))}`)

    if (method === 'PUT') {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, body)

      return { status: 200, json: { path: file, size: body.length } }
    }

    try {
      return statSync(file).isDirectory()
        ? { status: 200, json: { entries: [] } }
        : { status: 200, bytes: readFileSync(file) }
    } catch {
      return failure(404, 'NOT_FOUND', `failed to read ${file}`)
    }
  }

  const start = () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = []

      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        const body = Buffer.concat(chunks)
        const own: Received = { method: request.method ?? '', path: request.url ?? '', body: body.toString() }
        received.push(own)
        const given = answer(own, body)

        if (cutOff?.(own) === true) {
          cutOff = undefined
          request.socket.destroy()

          return
        }

        response.statusCode = given.status
        response.setHeader('content-type', 'bytes' in given ? 'application/octet-stream' : 'application/json')
        response.end('bytes' in given ? given.bytes : JSON.stringify(given.json))
      })
    })

    server.listen(socket)
  }

  const stop = () => {
    server?.closeAllConnections()
    server?.close()
    server = undefined
  }

  return {
    directory,
    socket,
    received,
    start,
    stop,
    /** Answers the next request that matches by closing its connection, once it is done. */
    cutOffAfter: (matches: (request: Received) => boolean) => (cutOff = matches),
    /** Puts a machine where smolvm leaves it while it saves its memory. */
    beginPause: (name: string) => {
      const machine = machines.get(name)

      if (machine !== undefined) machine.state = 'pausing'
    },
    kill: (name: string) => {
      const machine = machines.get(name)

      if (machine === undefined) return
      end(machine)
      machine.state = 'stopped'
    }
  }
}

const servedStub = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const stub = stubEngine(temporaryDirectory(prefix))
      stub.start()

      return stub
    }),
    stub => Effect.sync(stub.stop)
  )

const spec = {
  runnerId: 'runner-1',
  work: { kind: 'agent', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'binding-1' },
  image: testImage('image'),
  cpus: 2,
  memory: GiB.make(3)
} satisfies EnvironmentSpec

engineSuite(
  'the Engine over its socket',
  Layer.unwrap(
    Effect.map(servedStub('keng-'), stub =>
      Layer.merge(
        engineLayer(stub.socket, makeInMemoryEgress().control),
        Layer.succeed(EngineUnderTest, {
          image: testImage('image'),
          snapshots: stub.directory,
          kill: environment => Effect.sync(() => stub.kill(environment)),
          restart: Effect.gen(function* () {
            stub.stop()
            yield* Effect.forkDetach(Effect.delay(Effect.sync(stub.start), '700 millis'))
          })
        })
      )
    )
  ),
  // The wrapper the commands run in reads Linux's /proc.
  { skip: !unixSocketsAllowed || process.platform !== 'linux' }
)

describe('the Engine over its socket', () => {
  it.effect('fails with EngineUnavailable once the socket has been gone for 60 seconds', () =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const failing = yield* Effect.forkChild(Effect.flip(engine.list({})))

      // Each try is a real connection, so time only moves on once the last has had time to fail.
      for (let second = 0; second < 59; second += 1) {
        yield* TestClock.withLive(Effect.sleep('5 millis'))
        yield* TestClock.adjust('1 second')
      }

      yield* TestClock.withLive(Effect.sleep('50 millis'))
      expect(failing.pollUnsafe()).toBeUndefined()

      // The try that finds the time used up is the first after it.
      yield* TestClock.adjust('2 seconds')
      expect((yield* Fiber.join(failing))._tag).toBe('EngineUnavailable')
    }).pipe(Effect.provide(engineLayer(`${temporaryDirectory('keng-')}/engine.sock`, makeInMemoryEgress().control)))
  )
})

describe('the Engine over its socket, without Egress', () => {
  it.effect('fails with EgressUnavailable once Egress has been down for 60 seconds', () => {
    const egress = makeInMemoryEgress()

    return Effect.gen(function* () {
      const engine = yield* Engine
      yield* egress.stop
      const failing = yield* Effect.forkChild(Effect.flip(engine.create(spec)))
      yield* TestClock.adjust('59 seconds')
      expect(failing.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust('2 seconds')
      expect((yield* Fiber.join(failing))._tag).toBe('EgressUnavailable')
    }).pipe(Effect.provide(engineLayer('/nowhere/engine.sock', egress.control)))
  })
})

describe.skipIf(!unixSocketsAllowed)('the Engine over its socket, once a VM has ended', () => {
  /** A machine whose VMs each have a cgroup, before or after a restart. */
  const machine = () => {
    const oomKills: Record<string, number> = {}
    const state = { bootId: 'boot-1', oomKills }

    const host: VmHost = {
      bootId: Effect.sync(() => state.bootId),
      cgroupOf: pid => Effect.succeed(`/engine.service/vm-${pid}`),
      oomKills: cgroup => Effect.sync(() => state.oomKills[cgroup])
    }

    return { state, host }
  }

  const ended = (host: VmHost, before: (environment: string) => void = () => {}) =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')

      return yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)
        yield* engine.start(id)
        stub.kill(id)
        before(id)

        return yield* engine.lossOf(id)
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control, host)))
    })

  it.live('says that the kernel killed it for memory, by the cgroup it had', () =>
    Effect.gen(function* () {
      const { state, host } = machine()
      state.oomKills = { [`/engine.service/vm-${2 ** 22 + 1}`]: 1 }

      expect(yield* ended(host)).toBe('out_of_memory')
    })
  )

  it.live('says that the machine restarted, whatever a cgroup of the same name says since', () =>
    Effect.gen(function* () {
      const { state, host } = machine()
      state.oomKills = { [`/engine.service/vm-${2 ** 22 + 1}`]: 1 }

      expect(yield* ended(host, () => (state.bootId = 'boot-2'))).toBe('machine_restarted')
    })
  )

  it.live('says only that it exited on a machine that tells nothing of its VMs', () =>
    Effect.gen(function* () {
      const silent = { bootId: Effect.undefined, cgroupOf: () => Effect.undefined, oomKills: () => Effect.undefined }

      expect(yield* ended(silent)).toBe('vm_exited')
    })
  )
})

// The wrapper that commands run in reads Linux's /proc.
describe.skipIf(!unixSocketsAllowed || process.platform !== 'linux')('the Engine over its socket', () => {
  it.live(
    'gives every VM virtio-net, whole GiB of memory, a disk of its own for Docker, only read-only mounts, and no network it may reach, by name or over UDP',
    () =>
      Effect.gen(function* () {
        const stub = yield* servedStub('keng-')
        const created = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))
        yield* Effect.flatMap(Engine, engine =>
          engine.create({
            ...spec,
            mounts: [{ source: '/srv/harness', target: '/opt/harness' }],
            env: { UPDATES: 'off' }
          })
        ).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))

        expect(yield* created(stub.received[0]?.body ?? '')).toMatchObject({
          image: spec.image,
          cpus: 2,
          memoryMb: 3072,
          networkBackend: 'virtio-net',
          allowedCidrs: [],
          allowedHosts: [],
          egressRules: expect.arrayContaining([{ transport: 'udp', action: 'deny' }]),
          diskVolumes: ['/var/lib/docker'],
          mounts: [{ source: '/srv/harness', target: '/opt/harness', readonly: true }],
          env: { UPDATES: 'off' }
        })
      })
  )

  it.live('passes a writable mount through as readonly: false and lists it back as writable', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const created = Schema.decodeEffect(Schema.fromJsonString(Schema.Json))

      const listed = yield* Effect.flatMap(Engine, engine =>
        Effect.gen(function* () {
          yield* engine.create({
            ...spec,
            mounts: [
              { source: '/srv/harness', target: '/opt/harness' },
              { source: '/srv/login', target: '/opt/kitman-login', writable: true }
            ]
          })

          return yield* engine.list({})
        })
      ).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))

      expect(yield* created(stub.received[0]?.body ?? '')).toMatchObject({
        mounts: [
          { source: '/srv/harness', target: '/opt/harness', readonly: true },
          { source: '/srv/login', target: '/opt/kitman-login', readonly: false }
        ]
      })
      expect(listed[0]?.mounts).toEqual([
        { source: '/srv/harness', target: '/opt/harness' },
        { source: '/srv/login', target: '/opt/kitman-login', writable: true }
      ])
    })
  )

  const network: EnvironmentNetwork = {
    allowed: ['github.com', '*.example.com:443'],
    privateHosts: ['db.internal', '10.0.0.4:5432'],
    blocked: [{ host: 'private.example.com', level: 'team' }]
  }

  /** The last body of a request whose path ends with `action`. */
  const sent = (stub: ReturnType<typeof stubEngine>, action: string) =>
    decodeJsonStringSync(stub.received.findLast(({ path }) => path.endsWith(action))?.body ?? '')

  it.live('has Egress decide on every connection of an Environment it starts, by the network it was made with', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, network })
        const closed = yield* engine.create(spec)

        expect(sent(stub, '/machines')).toMatchObject({
          network: true,
          allowedCidrs: [],
          allowedHosts: [],
          egressRules: [
            { transport: 'udp', action: 'deny' },
            { transport: 'tcp', action: 'redirect' }
          ]
        })
        // Before a VM has started, no VM has the policies there are.
        expect([...egress.policies.values()]).toEqual([
          { ...network, work: spec.work },
          { allowed: [], blocked: [], work: spec.work }
        ])

        yield* engine.start(id)
        yield* engine.start(id)
        yield* engine.start(closed.id)

        expect(sent(stub, '/start')).toEqual({ egressInterceptor: { ...egress.binding, mediated: true } })
        expect([...egress.policies]).toEqual([
          ['1'.padStart(32, '0'), { ...network, work: spec.work }],
          ['2'.padStart(32, '0'), { allowed: [], blocked: [], work: spec.work }]
        ])
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))
    })
  )

  it.live('gives an image without a resolver the names it may connect to, once, in its hosts file', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const allowed = ['localhost', 'github.com', 'github.com:22', '*.example.com:443', 'registry.test:443'] as const
        const { id } = yield* engine.create({ ...spec, network: { allowed, blocked: [] } })
        const hosts = `${stub.directory}/${id}/hosts`
        writeFileSync(hosts, '127.0.0.1 localhost')

        yield* engine.start(id)
        yield* engine.start(id)

        expect(readFileSync(hosts, 'utf8')).toBe(
          '127.0.0.1 localhost\n198.18.0.2 github.com\n198.18.0.2 registry.test\n'
        )
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )

  it.live('adds the names it may connect to since, to a hosts file that was saved with others', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, network: { allowed: ['github.com', 'old.test'], blocked: [] } })
        writeFileSync(`${stub.directory}/${id}/hosts`, '127.0.0.1 localhost')
        yield* engine.start(id)
        yield* engine.save(id, `${stub.directory}/snapshot`)

        const restored = yield* engine.restore(`${stub.directory}/snapshot`, {
          runnerId: 'runner-1',
          work: spec.work,
          network: { allowed: ['github.com', 'new.test'], blocked: [] }
        })

        yield* engine.start(restored.id)

        expect(readFileSync(`${stub.directory}/${restored.id}/hosts`, 'utf8')).toBe(
          '127.0.0.1 localhost\n198.18.0.2 github.com\n198.18.0.2 old.test\n\n198.18.0.2 new.test\n'
        )
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )

  it.live('takes a network of hundreds of hosts, and forgets that of an Environment it could not make', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()
      const allowed = Array.from({ length: 500 }, (_, nth): typeof NetworkHost.Type => `host-${nth}.example.com:443`)

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, network: { allowed, blocked: [] } })
        yield* engine.start(id)
        expect([...egress.policies.values()]).toEqual([{ allowed, blocked: [], work: spec.work }])
        yield* engine.remove(id)

        expect(yield* Effect.flip(engine.create({ ...spec, runnerId: 'r'.repeat(256) }))).toBeInstanceOf(EngineRefused)
        expect(egress.policies.size).toBe(0)
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))
    })
  )

  it.live('has a policy before anything waits for the image, and so before any command runs', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()
      const policiesAtCommand: number[] = []

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)
        // Looks at every request without cutting it off.
        stub.cutOffAfter(({ path }) => {
          if (path.endsWith('/exec')) policiesAtCommand.push(egress.policies.size)

          return false
        })
        yield* engine.start(id)
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))

      expect(new Set(policiesAtCommand)).toEqual(new Set([1]))
    })
  )

  it.live('moves the policy to the VM a resume makes, also for a process that did not make the Environment', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()
      const inNewProcess = Effect.provide(engineLayer(stub.socket, egress.control))

      const id = yield* Effect.gen(function* () {
        const engine = yield* Engine
        const made = yield* engine.create({ ...spec, network })
        yield* engine.start(made.id)

        return made.id
      }).pipe(inNewProcess)

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        yield* engine.pause(id)
        yield* engine.resume(id)

        expect(sent(stub, '/resume')).toEqual({ egressInterceptor: { ...egress.binding, mediated: true } })
        expect(sent(stub, '/exec')).toMatchObject({
          command: ['date', '-s', expect.stringMatching(/^@\d+$/u)],
          user: '0'
        })
        expect([...egress.policies]).toEqual([['2'.padStart(32, '0'), { ...network, work: spec.work }]])
      }).pipe(inNewProcess)

      const other = { kind: 'check', runId: 'run-2', workUnitId: 'unit-2', repoBindingId: 'binding-2' } as const

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        yield* engine.assign(id, other)
        expect([...egress.policies.values()]).toEqual([{ ...network, work: other }])
      }).pipe(inNewProcess)

      yield* Effect.flatMap(Engine, engine => engine.remove(id)).pipe(inNewProcess)
      expect(egress.policies.size).toBe(0)
    })
  )

  it.live('holds an Environment to another network whatever it is doing, and one that is gone to none', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()

      const networkOf = (...allowed: (typeof NetworkHost.Type)[]): EnvironmentNetwork => ({
        allowed,
        blocked: network.blocked
      })

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, network })
        const policies = () => [...egress.policies.values()]

        yield* engine.setNetwork(id, networkOf('created.example'))
        expect(policies()).toEqual([{ ...networkOf('created.example'), work: spec.work }])

        yield* engine.start(id)
        expect(policies()).toEqual([{ ...networkOf('created.example'), work: spec.work }])

        yield* engine.setNetwork(id, networkOf('running.example'))
        expect([...egress.policies]).toEqual([
          ['1'.padStart(32, '0'), { ...networkOf('running.example'), work: spec.work }]
        ])

        yield* engine.pause(id)
        yield* engine.setNetwork(id, networkOf('paused.example'))
        yield* engine.resume(id)
        expect([...egress.policies]).toEqual([
          ['2'.padStart(32, '0'), { ...networkOf('paused.example'), work: spec.work }]
        ])

        yield* engine.remove(id)
        expect((yield* Effect.flip(engine.setNetwork(id, network)))._tag).toBe('EnvironmentLost')
        expect(egress.policies.size).toBe(0)
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))
    })
  )

  it.live("gives Egress an Environment's Secrets and what it trusts, which only another Run's work ends", () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()
      const secrets = { 'secret://team/TOKEN': { value: 'planted', hosts: ['api.example'] } }

      const refused = [
        {
          reason: 'secret_refused' as const,
          reference: 'secret://team/COPIED',
          port: 443,
          detail: 'It is unknown.',
          firstAt: 1,
          lastAt: 1
        }
      ]

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, network })
        yield* engine.start(id)

        // The stub runs commands on this machine, which must not come to trust anything.
        for (const [vm, policy] of egress.policies) yield* egress.control.setPolicy(vm, { ...policy, trusts: 'an id' })

        yield* engine.setSecrets(id, secrets)
        yield* engine.setNetwork(id, { allowed: ['later.example'], blocked: [] })
        yield* engine.pause(id)
        yield* engine.resume(id)
        yield* engine.assign(id, { ...spec.work, workUnitId: 'unit-2' })

        const held = { allowed: ['later.example'], blocked: [], trusts: 'an id' }
        const [[vm, policy] = []] = egress.policies
        expect(policy).toMatchObject({ ...held, secrets })

        if (vm !== undefined) egress.refusals.set(vm, refused)
        expect(yield* engine.secretRefusals(id)).toEqual(refused)

        const pushed = [
          { host: 'registry.example', repository: 'acme/app', tag: 'v1', digest: `sha256:${'a'.repeat(64)}` }
        ]

        expect(yield* engine.pushedImages(id)).toEqual([])

        if (vm !== undefined) egress.pushedImages.set(vm, pushed)
        expect(yield* engine.pushedImages(id)).toEqual(pushed)

        yield* engine.assign(id, { ...spec.work, runId: 'run-2' })
        expect([...egress.policies.values()]).toEqual([{ ...held, work: { ...spec.work, runId: 'run-2' } }])

        yield* engine.setSecrets(id, secrets)
        yield* engine.remove(id)
        expect(egress.policies.size).toBe(0)
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))
    })
  )

  it.live('tells Egress which certificate an Environment trusts, and gives the hosts Egress refused it', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, network })
        yield* engine.start(id)
        yield* engine.trust(id, 'certificate')
        const trusts = certificateId('certificate')
        expect([...egress.policies.values()]).toEqual([{ ...network, work: spec.work, trusts }])

        yield* engine.setNetwork(id, { allowed: [], blocked: [] })
        expect([...egress.policies.values()]).toEqual([{ allowed: [], blocked: [], work: spec.work, trusts }])

        expect(yield* engine.refusedHosts(id)).toEqual([])
        const refused = [{ host: 'unlisted.example', reason: 'not_allowed', at: 1 }] as const

        for (const vm of egress.policies.keys()) egress.refusedHosts.set(vm, refused)
        expect(yield* engine.refusedHosts(id)).toEqual(refused)
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))
    })
  )

  it.live('removes the policy of an Environment whose VM ended by itself', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)
        yield* engine.start(id)
        stub.kill(id)
        yield* engine.remove(id)
        yield* engine.remove(id)

        expect(egress.policies.size).toBe(0)
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))
    })
  )

  it.live(
    'gives an Environment to other work and another network while a resume moves its policy, and resumes it twice at once',
    () =>
      Effect.gen(function* () {
        const stub = yield* servedStub('keng-')
        const egress = makeInMemoryEgress()
        const other = { kind: 'check', runId: 'run-2', workUnitId: 'unit-2', repoBindingId: 'binding-2' } as const

        // Leaves room between each read of a policy and the change that follows it.
        const slowly = <A, E>(asking: Effect.Effect<A, E>) => Effect.tap(asking, () => Effect.sleep('20 millis'))

        const control: typeof egress.control = {
          ...egress.control,
          policy: vm => slowly(egress.control.policy(vm)),
          setPolicy: (vm, policy) => slowly(egress.control.setPolicy(vm, policy))
        }

        yield* Effect.gen(function* () {
          const engine = yield* Engine
          const { id } = yield* engine.create({ ...spec, network })
          yield* engine.start(id)

          for (const [turn, work] of [other, spec.work, other, spec.work].entries()) {
            const changed = { ...network, allowed: [`turn-${turn}.example`] }
            yield* engine.pause(id)
            yield* Effect.all(
              [engine.resume(id), engine.assign(id, work), engine.setNetwork(id, changed), engine.resume(id)],
              { concurrency: 'unbounded' }
            )

            expect([...egress.policies.values()]).toEqual([{ ...changed, work }])
          }

          yield* Effect.all([engine.assign(id, other).pipe(Effect.ignore), engine.remove(id)], {
            concurrency: 'unbounded'
          })
          expect(egress.policies.size).toBe(0)
        }).pipe(Effect.provide(engineLayer(stub.socket, control)))
      })
  )

  it.live('forgets the policies of Environments deleted while Egress was down, and no other', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()
      let onceSet: Effect.Effect<void, Error> = Effect.void

      const control: typeof egress.control = {
        ...egress.control,
        setPolicy: (vm, policy) => Effect.tap(egress.control.setPolicy(vm, policy), () => Effect.orDie(onceSet))
      }

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const deleted = yield* engine.create(spec)
        yield* engine.start(deleted.id)
        const kept = { created: yield* engine.create(spec), paused: yield* engine.create(spec) }
        yield* engine.start(kept.paused.id)
        yield* engine.pause(kept.paused.id)
        yield* egress.stop
        yield* engine.remove(deleted.id)

        expect(yield* Effect.flip(engine.forgetLeftPolicies)).toBeInstanceOf(EgressUnavailable)
        yield* egress.start
        expect(egress.policies.size).toBe(3)

        // One being made, or started, has a policy before the Engine names who holds it.
        onceSet = engine.forgetLeftPolicies
        const made = yield* engine.create(spec)
        expect(egress.policies.size).toBe(3)

        for (const { id } of [made, kept.created]) yield* engine.start(id)
        yield* engine.resume(kept.paused.id)
        expect(egress.policies.size).toBe(3)
      }).pipe(Effect.provide(engineLayer(stub.socket, control)))
    })
  )

  it.live('makes and starts no VM while Egress is down, but deletes one, and goes on once it is back', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const egress = makeInMemoryEgress()

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const made = yield* engine.create(spec)
        yield* engine.start(made.id)
        const waits = yield* engine.create(spec)
        yield* egress.stop
        const before = stub.received.length
        const creating = yield* Effect.forkChild(engine.create(spec), { startImmediately: true })
        const starting = yield* Effect.forkChild(engine.start(waits.id), { startImmediately: true })
        yield* Effect.sleep('700 millis')

        expect(stub.received).toHaveLength(before)
        yield* engine.remove(made.id)
        expect((yield* engine.list({})).map(({ id }) => id)).toEqual([waits.id])

        yield* egress.start
        yield* Fiber.join(creating)
        yield* Fiber.join(starting)
        expect(yield* engine.list({})).toHaveLength(2)
      }).pipe(Effect.provide(engineLayer(stub.socket, egress.control)))
    })
  )

  it.live('makes one Environment, and starts a command once, when an answer is lost', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      stub.cutOffAfter(({ method }) => method === 'POST')

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)
        yield* engine.start(id)
        expect(yield* engine.list({})).toHaveLength(1)

        stub.cutOffAfter(({ path }) => path.endsWith('/exec'))
        yield* engine.run(id, { command: ['sh', '-c', 'echo ran >> /var/tmp/ran'] })
        yield* Effect.sleep('300 millis')

        expect(new TextDecoder().decode(yield* engine.readFile(id, '/var/tmp/ran', 100))).toBe('ran\n')
        expect(stub.received.filter(({ path }) => path.endsWith('/exec')).length).toBeGreaterThan(1)
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )

  it.live('stops reading a file that never ends once it is over the limit', () =>
    Effect.gen(function* () {
      const socket = `${temporaryDirectory('keng-')}/engine.sock`

      const closed = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const { promise, resolve } = Promise.withResolvers<void>()

          const server = createServer((request, response) => {
            if (request.url?.includes('/files/') !== true) {
              response.end(JSON.stringify({ name: 'env-1', state: 'running', labels: {} }))

              return
            }

            response.setHeader('content-type', 'application/octet-stream')

            const endless = createReadStream('/dev/zero')

            response.on('close', () => {
              endless.destroy()
              resolve()
            })

            endless.pipe(response)
          }).listen(socket)

          return { promise, server }
        }),
        ({ server }) =>
          Effect.sync(() => {
            server.closeAllConnections()
            server.close()
          })
      )

      const engine = yield* Engine.pipe(Effect.provide(engineLayer(socket, makeInMemoryEgress().control)))

      expect(yield* Effect.flip(engine.readFile('env-1', '/var/tmp/endless', 1_000_000))).toEqual(
        new EnvironmentFileTooLarge({ path: '/var/tmp/endless', limit: 1_000_000 })
      )
      yield* Effect.promise(() => closed.promise)
    }).pipe(Effect.scoped)
  )

  it.live('gives an Environment that is being paused as paused, not as gone', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)
        yield* engine.start(id)
        stub.beginPause(id)

        expect(yield* engine.list({})).toMatchObject([{ id, state: 'paused' }])
        expect(yield* engine.sample(id)).toMatchObject({ memoryMib: 0 })
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )

  it.live('says why an image could not start, and not that the Environment is gone', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, image: missingImage })

        expect(yield* Effect.flip(engine.start(id))).toEqual(
          new EngineRefused({
            operation: 'start an Environment',
            reason: 'image not found in the registry',
            image: 'unusable'
          })
        )
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )

  it.live.each(refusedImages)(
    'says whether the image is at fault when it cannot boot $name',
    ({ image, said, problem }) =>
      Effect.gen(function* () {
        const stub = yield* servedStub('keng-')

        yield* Effect.gen(function* () {
          const engine = yield* Engine
          const { id } = yield* engine.create({ ...spec, image })
          const refused = yield* Effect.flip(engine.start(id))

          expect(refused).toEqual(
            new EngineRefused({
              operation: 'start an Environment',
              reason: said,
              ...(problem === undefined ? undefined : { image: problem })
            })
          )
        }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
      })
  )

  it.live('starts an Environment only once its image says it is ready, and says why one never is', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const bin = `${stub.directory}/bin`
      const ready = `${bin}/kitman-environment-ready`

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)

        writeFileSync(ready, `#!/bin/sh\nsleep 0.3\ntouch ${bin}/docker-answers\n`, { mode: 0o755 })
        yield* engine.start(id)
        expect(statSync(`${bin}/docker-answers`).isFile()).toBe(true)

        writeFileSync(ready, '#!/bin/sh\necho Docker did not answer >&2\nexit 1\n')
        expect(yield* Effect.flip(engine.start(id))).toEqual(
          new EngineRefused({ operation: 'start an Environment', reason: 'Docker did not answer' })
        )
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )

  it.live('lets programs reserve more address space than an Environment has memory, at each boot', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)

        const overcommit = engine
          .run(id, { command: ['cat', '/proc/sys/vm/overcommit_memory'] })
          .pipe(Effect.flatMap(command => readCommandOutput(command)))

        yield* engine.start(id)
        expect(yield* overcommit).toMatchObject({ output: '1\n', exit: { exitCode: 0 } })

        stub.kill(id)
        yield* engine.start(id)
        expect(yield* overcommit).toMatchObject({ output: '1\n', exit: { exitCode: 0 } })
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )

  it.live('ends a command whose files a crash of the VM took part of, instead of waiting for the rest', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create(spec)
        yield* engine.start(id)
        const command = yield* engine.run(id, { command: ['sh', '-c', 'echo whole'] })
        expect(yield* readCommandOutput(command)).toMatchObject({ output: 'whole\n', exit: { exitCode: 0 } })

        const files = `${stub.directory}/${id}/kitman-${command.id}`
        truncateSync(`${files}/output`, 2)
        expect(yield* readCommandOutput(command)).toMatchObject({ output: 'wh', exit: { exitCode: 0 } })

        truncateSync(`${files}/exit`, 0)
        truncateSync(`${files}/id`, 0)
        expect(yield* readCommandOutput(command)).toMatchObject({ output: 'wh', exit: { signal: 'SIGKILL' } })

        rmSync(files, { recursive: true })
        expect(yield* readCommandOutput(command)).toMatchObject({ output: '', exit: { signal: 'SIGKILL' } })
      }).pipe(Effect.provide(engineLayer(stub.socket, makeInMemoryEgress().control)))
    })
  )
})
