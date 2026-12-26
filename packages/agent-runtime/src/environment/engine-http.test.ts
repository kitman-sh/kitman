import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as below
import { spawnSync } from 'node:child_process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the stub serves from outside any Effect
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the test's own on a Unix socket
import { createServer, type Server } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { dirname } from 'node:path'
import { temporaryDirectories } from '../temporary-directory.test-support'
import { unixSocketsAllowed } from '../unix-sockets.test-support'
import { Engine, EngineRefused, EnvironmentImage, type EnvironmentSpec, GiB } from './engine'
import { engineLayer } from './engine-http'
import { EngineUnderTest, engineSuite, readCommandOutput } from './engine-suite.test-support'

const temporaryDirectory = temporaryDirectories()

type Machine = {
  readonly name: string
  readonly image: string
  readonly mounts: readonly object[]
  readonly allowedHosts: readonly string[]
  readonly env: Record<string, string>
  labels: Record<string, string>
  state: 'created' | 'running' | 'pausing' | 'paused' | 'stopped'
  /** Grows at every reading, and starts anew at every boot and resume, as smolvm's does. */
  cpuMillis: number
  readonly directory: string
  readonly sessions: Set<number>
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
 * of its own on this host, where its commands really run, with the programs in `bin` before the host's.
 */
const stubEngine = (directory: string) => {
  const machines = new Map<string, Machine>()
  const received: Received[] = []
  const socket = `${directory}/engine.sock`
  let server: Server | undefined
  let cutOff: ((request: Received) => boolean) | undefined

  const inMachine = (machine: Machine, text: string) =>
    text
      .replaceAll('/var/tmp', () => machine.directory)
      .replaceAll('/etc/resolv.conf', () => `${machine.directory}/resolv.conf`)
      .replaceAll('/proc/net/route', () => `${directory}/route`)

  const end = (machine: Machine) => {
    for (const session of machine.sessions)
      try {
        process.kill(-session, 'SIGKILL')
      } catch {}

    machine.sessions.clear()
  }

  const exec = (machine: Machine, given: { command: string[]; env: Record<string, string> }) => {
    const command = given.command.map(word => inMachine(machine, word))

    const { status, stdout, stderr } = spawnSync(
      'sh',
      ['-c', 'PATH="$0:$PATH" exec "$@"', `${directory}/bin`, ...command],
      { env: { ...process.env, ...machine.env, ...given.env }, maxBuffer: 4 * 1024 * 1024 }
    )

    for (const name of new Bun.Glob('*/id').scanSync({ cwd: machine.directory }))
      machine.sessions.add(Number.parseInt(readFileSync(`${machine.directory}/${name}`, 'utf8'), 10))

    return {
      status: 200,
      json: { exitCode: status ?? 137, stderr: stderr.toString(), stdoutB64: stdout.toString('base64') }
    }
  }

  const failure = (status: number, code: string, error: string) => ({ status, json: { error, code } })

  const shown = ({ name, labels, mounts, allowedHosts, state }: Machine) => ({
    status: 200,
    json: {
      name,
      labels,
      mounts: mounts.map(mount => ({ tag: 'smolvm0', staged: false, ...mount })),
      allowedHosts,
      state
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

      if (machines.has(given.name)) return failure(409, 'CONFLICT', `machine '${given.name}' already exists`)

      const own = `${directory}/${given.name}`
      mkdirSync(own)

      const made: Machine = {
        name: given.name,
        image: given.image,
        mounts: given.mounts,
        allowedHosts: given.allowedHosts,
        env: given.env,
        labels: given.labels,
        state: 'created',
        cpuMillis: 0,
        directory: own,
        sessions: new Set()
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

      if (machine.state !== 'running') machine.cpuMillis = 0
      machine.state = 'running'

      return shown(machine)
    }

    if (action === 'resume') {
      if (machine.state === 'running') return shown(machine)

      if (machine.state !== 'paused')
        return failure(409, 'CONFLICT', 'machine is not paused; use start for a fresh boot')
      machine.state = 'running'
      machine.cpuMillis = 0

      return shown(machine)
    }

    if (action === 'pause' && machine.state === 'paused') return shown(machine)

    if (machine.state !== 'running') return failure(409, 'CONFLICT', 'machine is not running and autoStart is false')

    if (action === 'pause') {
      machine.state = 'paused'

      return shown(machine)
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

const spec: EnvironmentSpec = {
  runnerId: 'runner-1',
  work: { kind: 'agent', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: 'binding-1' },
  image: testImage('image'),
  cpus: 2,
  memory: GiB.make(3)
}

engineSuite(
  'the Engine over its socket',
  Layer.unwrap(
    Effect.map(servedStub('keng-'), stub =>
      Layer.merge(
        engineLayer(stub.socket),
        Layer.succeed(EngineUnderTest, {
          image: testImage('image'),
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
    }).pipe(Effect.provide(engineLayer(`${temporaryDirectory('keng-')}/engine.sock`)))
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
        ).pipe(Effect.provide(engineLayer(stub.socket)))

        expect(yield* created(stub.received[0]?.body ?? '')).toMatchObject({
          image: spec.image,
          cpus: 2,
          memoryMb: 3072,
          networkBackend: 'virtio-net',
          allowedCidrs: [],
          allowedHosts: [],
          egressRules: [{ transport: 'udp', action: 'deny' }],
          diskVolumes: ['/var/lib/docker'],
          mounts: [{ source: '/srv/harness', target: '/opt/harness', readonly: true }],
          env: { UPDATES: 'off' }
        })
      })
  )

  it.live('lets an Environment reach the names it is given alone, looked up by the Engine rather than its image', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      // As in an image without iproute2.
      mkdirSync(`${stub.directory}/bin`)
      writeFileSync(`${stub.directory}/bin/ip`, '#!/bin/sh\nexit 127\n', { mode: 0o755 })
      writeFileSync(
        `${stub.directory}/route`,
        'Iface\tDestination\tGateway\tFlags\neth0\t00006064\t00000000\t0001\neth0\t00000000\t01006064\t0003\n'
      )

      yield* Effect.gen(function* () {
        const engine = yield* Engine
        const { id } = yield* engine.create({ ...spec, hosts: ['github.com', '*.example.com'] })
        const closed = yield* engine.create(spec)
        yield* engine.start(id)
        yield* engine.start(closed.id)

        expect(decodeJsonStringSync(stub.received[0]?.body ?? '')).toMatchObject({
          allowedCidrs: [],
          allowedHosts: ['=github.com', '*.example.com'],
          egressRules: [{ transport: 'udp', action: 'deny' }]
        })
        const resolverOf = (name: string) => `${stub.directory}/${name}/resolv.conf`

        expect(readFileSync(resolverOf(id), 'utf8')).toBe('nameserver 100.96.0.1\n')
        expect(existsSync(resolverOf(closed.id))).toBe(false)
      }).pipe(Effect.provide(engineLayer(stub.socket)))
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

        expect(new TextDecoder().decode(yield* engine.readFile(id, '/var/tmp/ran'))).toBe('ran\n')
        expect(stub.received.filter(({ path }) => path.endsWith('/exec')).length).toBeGreaterThan(1)
      }).pipe(Effect.provide(engineLayer(stub.socket)))
    })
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
      }).pipe(Effect.provide(engineLayer(stub.socket)))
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
      }).pipe(Effect.provide(engineLayer(stub.socket)))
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
        }).pipe(Effect.provide(engineLayer(stub.socket)))
      })
  )

  it.live('starts an Environment only once its image says it is ready, and says why one never is', () =>
    Effect.gen(function* () {
      const stub = yield* servedStub('keng-')
      const bin = `${stub.directory}/bin`
      const ready = `${bin}/kitman-environment-ready`

      mkdirSync(bin)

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
      }).pipe(Effect.provide(engineLayer(stub.socket)))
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
      }).pipe(Effect.provide(engineLayer(stub.socket)))
    })
  )
})
