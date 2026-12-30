import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { WorkUnitNetworkHosts } from '@kitman/core'
import { TestFailure } from '@kitman/core/test-failure'
import { NetworkHostsChanged, type RunnerSignal } from '@kitman/live/rpc/runner'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import { createServer, type Socket } from 'node:net'
import { listenForSignals, runCheckouts } from './agent-step-executor'
import { engineRunningHere } from './check-engine.test-support'
import { makeCheckEnvironments } from './check-environments'
import { checkedOrigin, checkedWork, checkedWorkId } from './checked-origin.test-support'
import { egressControl, EgressUnavailable } from './egress/control'
import { startEgress } from './egress/egress'
import { egressFilesIn } from './egress/egress-files'
import { engineConnection } from './egress/fake-engine.test-support'
import { VmId } from './egress/policy'
import { type EngineValue, EnvironmentImage, type EnvironmentNetwork } from './environment/engine'
import { engineFiles } from './environment/engine-files'
import { freePort, listening, portOf } from './half-close.test-support'
import { type ListedHosts, makeNetworkHostWatch } from './network-host-watch'
import { makeReplicaSignals } from './runner-replica'
import { unixSocketsAllowed } from './unix-sockets.test-support'
import { verificationExecutor } from './verification-executor'

const vm = VmId.make('ab'.repeat(16))

const until = (done: () => boolean) =>
  Effect.sync(done).pipe(
    Effect.repeat({ until: held => held, schedule: Schedule.spaced('5 millis') }),
    Effect.timeout('10 seconds')
  )

/** What Kitman lists for the Work Unit, with a revision for each list. */
const listingKitman = (given: ListedHosts) => {
  let hosts: WorkUnitNetworkHosts = { revision: 'revision-1', ...given }
  let revisions = 1
  let failing = 0
  let reads = 0
  let named = true

  return {
    list: (next: ListedHosts) => Effect.sync(() => (hosts = { revision: `revision-${++revisions}`, ...next })),
    failNextReads: (times: number) => Effect.sync(() => (failing = times)),
    reads: () => reads,
    nameRevision: (names: boolean) => Effect.sync(() => (named = names)),
    /** What a heartbeat's answer says of the list. */
    heartbeat: () => (named ? { networkRevision: hosts.revision } : {}),
    read: () =>
      Effect.suspend(() => {
        reads += 1

        if (failing === 0) return Effect.succeed(hosts)
        failing -= 1

        return new TestFailure({ message: 'Kitman is unavailable' })
      })
  }
}

/**
 * A check at work in an Environment whose connections go through a real Egress, on a Runner that listens to Kitman and
 * renews the check's lease when `heartbeat` runs. Every name has the address of one service, which keeps its
 * connections open.
 */
const checkUnderWay = Effect.fnUntraced(function* (
  given: ListedHosts,
  options: { readonly namesRevision?: boolean; readonly network?: readonly string[] } = {}
) {
  const fs = yield* FileSystem.FileSystem
  const { namesRevision = true } = options
  const kitman = listingKitman(given)
  yield* kitman.nameRevision(namesRevision)
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kwatch-' })
  const accepted: Socket[] = []

  const service = yield* portOf(
    yield* listening(
      createServer(socket => {
        accepted.push(socket)
        socket.resume()
        socket.on('error', () => socket.destroy())
      })
    )
  )

  const files = egressFilesIn(`${directory}/egress`)

  const egress = yield* startEgress({
    files,
    authorities: `${directory}/authorities`,
    port: yield* freePort,
    addressGuard: { allowedDomains: ['127.0.0.1'] },
    lookup: () => Effect.succeed(['127.0.0.1']),
    report: () => Effect.void
  })

  const control = egressControl(files.socket)
  const here = yield* engineRunningHere()
  const networks: EnvironmentNetwork[] = []
  const work = { kind: 'check', runId: 'run-1', workUnitId: checkedWorkId, repoBindingId: 'repo-1' } as const
  let started = 0
  let refusedChanges = 0

  const engine: EngineValue = {
    ...here.engine,
    create: spec =>
      Effect.tap(here.engine.create(spec), () =>
        control.setPolicy(vm, { allowed: [], blocked: [], ...spec.network, work }).pipe(Effect.orDie)
      ),
    start: id =>
      Effect.andThen(
        Effect.sync(() => (started += 1)),
        here.engine.start(id)
      ),
    setNetwork: (_id, network) =>
      Effect.gen(function* () {
        if (refusedChanges > 0) {
          refusedChanges -= 1

          return yield* new EgressUnavailable({ reason: 'it is restarting' })
        }

        yield* control.setPolicy(vm, { ...network, work }).pipe(Effect.orDie)
        networks.push(network)
      })
  }

  const watch = makeNetworkHostWatch(kitman.read)
  const signalled = yield* Queue.unbounded<RunnerSignal>()
  const disconnections = yield* Queue.unbounded<void>()

  // SAFETY: a test double; listening reads only these.
  const rpc = {
    settledCheckpoints: Effect.succeed([]),
    forgetCheckpoints: () => Effect.void,
    listen: (_replicaId: string, onSignal: (signal: RunnerSignal) => Effect.Effect<void>) =>
      Effect.raceFirst(
        Queue.take(signalled).pipe(Effect.flatMap(onSignal), Effect.forever),
        Queue.take(disconnections).pipe(Effect.andThen(new TestFailure({ message: 'socket closed' })))
      )
  } as never

  yield* Effect.forkScoped(
    listenForSignals({
      rpc,
      runnerReplicaId: 'replica-1',
      signals: yield* makeReplicaSignals,
      networkHosts: watch,
      checkouts: runCheckouts(`${directory}/checkouts`),
      reconnectAfter: '1 millis'
    })
  )

  const heartbeat = watch.heartbeating(() => Effect.sync(() => ({ settled: false, ...kitman.heartbeat() })))({
    workUnitId: checkedWorkId
  })

  const repository = yield* checkedOrigin({
    main:
      options.network === undefined
        ? {}
        : {
            'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({ network: ['${options.network.join("', '")}'] })
`
          },
    feature: {}
  })

  const underWay = `${directory}/under-way`
  const finish = `${directory}/finish`

  const checks = [{ name: 'test', command: `touch '${underWay}'; while [ ! -e '${finish}' ]; do sleep 0.05; done` }]

  const checking = yield* Effect.forkScoped(
    verificationExecutor({
      resolveChecks: () => Effect.succeed({ checks }),
      rootDir: `${directory}/runs`,
      known: () => Effect.succeed([]),
      followHosts: watch.follow,
      sandbox: {
        backend: 'vm',
        apiUrl: 'https://kitman.test',
        engine,
        files: engineFiles('/nowhere', 'runner-1'),
        runnerId: 'runner-1',
        environments: makeCheckEnvironments({ engine, runnerId: 'runner-1', noteKey: 'note-key' }),
        certificate: Effect.succeed('certificate'),
        image: EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`),
        otherwise: undefined
      }
    })({
      ...checkedWork(repository, checks),
      hosts: given.allowed,
      blockedHosts: given.blocked
    })
  )

  yield* Effect.orDie(fs.exists(underWay)).pipe(
    Effect.repeat({ until: exists => exists, schedule: Schedule.spaced('10 millis') }),
    Effect.timeout('15 seconds'),
    Effect.raceFirst(
      Effect.flatMap(Fiber.join(checking), ({ failureSummary }) =>
        Effect.die(`The check ended before it was under way: ${failureSummary}`)
      )
    )
  )

  const connect = (host: string) =>
    engineConnection(egress.port, {
      token: egress.token,
      vm,
      to: { address: '203.0.113.7', port: service },
      firstBytes: `GET / HTTP/1.1\r\nHost: ${host}\r\n\r\n`
    })

  /** Connects to `host` and leaves the connection open. */
  const opened = Effect.fnUntraced(function* (host: string) {
    const before = accepted.length
    const program = yield* Effect.forkScoped(connect(host), { startImmediately: true })
    yield* until(() => accepted.length > before)

    return {
      isOpen: () => program.pollUnsafe() === undefined,
      /** What the program read once its connection ended. */
      ended: Fiber.join(program).pipe(Effect.timeout('5 seconds')),
      /** Has the service answer and end the connection. */
      answer: (text: string) => Effect.sync(() => void accepted[before]?.end(text))
    }
  })

  return {
    kitman,
    networks,
    heartbeat,
    opened,
    /** The policies the Environment was given since it was made. */
    applied: (count: number) => until(() => networks.length >= count),
    /** What comes of a connection to `host` that Egress or the service ends. */
    dial: (host: string) => Effect.timeout(connect(host), '5 seconds'),
    signal: Queue.offer(signalled, NetworkHostsChanged.make({ workUnitId: checkedWorkId })),
    /** Kitman signals something that is not about the check. */
    signalOther: Queue.offer(signalled, NetworkHostsChanged.make({ workUnitId: 'verification-2' })),
    reconnect: Queue.offer(disconnections, undefined),
    refuseNextChanges: (times: number) => Effect.sync(() => (refusedChanges = times)),
    /** Lets the check end; how it did, and how many Environments started for it. */
    finished: Effect.gen(function* () {
      yield* fs.writeFileString(finish, '')
      const { evidence } = yield* Fiber.join(checking)

      return { statuses: evidence?.head.checks.map(({ status }) => status), started }
    })
  }
})

const nothing: ListedHosts = { allowed: [], blocked: [] }

const denied = { answer: 'redirect', read: expect.stringMatching(/^HTTP\/1\.1 403 Forbidden/u) }

const passedInOne = { statuses: ['passed'], started: 1 }

// The checks' scripts are written for the GNU tools of an Environment.
describe.skipIf(!unixSocketsAllowed || process.platform !== 'linux')(
  'the network hosts of work in an Environment',
  () => {
    it.live('lets the next connection to a host through once it is allowed, without a restart', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(nothing)
        expect(yield* check.dial('added.example')).toEqual(denied)

        yield* check.kitman.list({ allowed: ['added.example'], blocked: [] })
        yield* check.signal
        yield* check.applied(1)

        const connection = yield* check.opened('added.example')
        yield* connection.answer('reached')
        expect(yield* connection.ended).toEqual({ answer: 'redirect', read: 'reached' })
        expect(yield* check.finished).toEqual(passedInOne)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('refuses the next connection to a host that was removed, and goes on with the open one', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay({ allowed: ['removed.example'], blocked: [] })
        const connection = yield* check.opened('removed.example')

        yield* check.kitman.list(nothing)
        yield* check.signal
        yield* check.applied(1)

        expect(yield* check.dial('removed.example')).toEqual(denied)
        yield* connection.answer('still open')
        expect(yield* connection.ended).toEqual({ answer: 'redirect', read: 'still open' })
        expect(yield* check.finished).toEqual(passedInOne)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('closes the open connection to a host that was blocked, and refuses the next', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay({ allowed: ['blocked.example', 'kept.example'], blocked: [] })
        const connection = yield* check.opened('blocked.example')
        const kept = yield* check.opened('kept.example')

        yield* check.kitman.list({
          allowed: ['kept.example'],
          blocked: [{ host: 'blocked.example', level: 'workspace' }]
        })
        yield* check.signal

        expect(yield* connection.ended).toEqual({ answer: 'redirect', read: '' })
        expect(yield* check.dial('blocked.example')).toEqual(denied)
        expect(kept.isOpen()).toBe(true)
        expect(yield* check.finished).toEqual(passedInOne)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('refuses a default host once the Workspace blocks it, and leaves the other defaults open', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(nothing)
        const connection = yield* check.opened('registry.npmjs.org')

        yield* check.kitman.list({ allowed: [], blocked: [{ host: 'registry.npmjs.org', level: 'workspace' }] })
        yield* check.signal

        expect(yield* connection.ended).toEqual({ answer: 'redirect', read: '' })
        expect(yield* check.dial('registry.npmjs.org')).toEqual(denied)
        expect((yield* check.opened('pypi.org')).isOpen()).toBe(true)
        expect(yield* check.finished).toEqual(passedInOne)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('applies a change whose signal was dropped at the next heartbeat', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(nothing)
        yield* check.heartbeat
        yield* until(() => check.kitman.reads() === 1)

        yield* check.kitman.list({ allowed: ['added.example'], blocked: [] })
        expect(yield* check.dial('added.example')).toEqual(denied)
        expect(check.kitman.reads()).toBe(1)

        yield* check.heartbeat
        yield* check.applied(1)
        yield* check.opened('added.example')

        // The list last read is still the one there is.
        yield* check.heartbeat
        yield* Effect.sleep('50 millis')
        expect(check.kitman.reads()).toBe(2)
        expect(yield* check.finished).toEqual(passedInOne)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reads the list again when the Runner is back after it was offline', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(nothing)
        yield* check.heartbeat
        yield* until(() => check.kitman.reads() === 1)

        yield* check.kitman.list({ allowed: ['added.example'], blocked: [] })
        yield* check.reconnect
        // The stream proves itself open by its first signal.
        yield* check.signal
        yield* check.applied(1)
        yield* check.opened('added.example')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('reads the list again when the Runner is back, also after a heartbeat that named no revision', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(nothing)
        yield* check.heartbeat
        yield* until(() => check.kitman.reads() === 1)
        yield* check.kitman.nameRevision(false)
        yield* check.heartbeat

        yield* check.kitman.list({ allowed: ['added.example'], blocked: [] })
        yield* check.reconnect
        yield* check.signalOther
        yield* check.applied(1)
        yield* check.opened('added.example')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('ends at the newest of several lists that come at once', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(nothing)

        for (const host of ['first.example', 'second.example', 'third.example', 'newest.example']) {
          yield* check.kitman.list({ allowed: [host], blocked: [] })
          yield* check.signal
        }

        yield* until(() => check.networks.at(-1)?.allowed.includes('newest.example') === true)
        yield* check.opened('newest.example')
        expect(yield* check.dial('third.example')).toEqual(denied)
        expect(check.kitman.reads()).toBeLessThanOrEqual(5)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('makes good a list it could not read at the next heartbeat, and one it could not apply by itself', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(nothing)
        yield* check.kitman.list({ allowed: ['added.example'], blocked: [] })
        yield* check.kitman.failNextReads(1)
        yield* check.signal
        yield* until(() => check.kitman.reads() === 1)
        expect(yield* check.dial('added.example')).toEqual(denied)

        yield* check.refuseNextChanges(2)
        yield* check.heartbeat
        yield* check.applied(1)
        yield* check.opened('added.example')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('keeps the hosts the repository allows, unless Kitman blocks one', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay(
          { allowed: ['listed.example'], blocked: [] },
          { network: ['repository.example', 'other.example'] }
        )

        yield* check.opened('repository.example')

        yield* check.kitman.list({ allowed: [], blocked: [{ host: 'other.example', level: 'team' }] })
        yield* check.signal
        yield* check.applied(1)

        expect(yield* check.dial('listed.example')).toEqual(denied)
        expect(yield* check.dial('other.example')).toEqual(denied)
        yield* check.opened('repository.example')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('never asks a Kitman that names no revision for the list', () =>
      Effect.gen(function* () {
        const check = yield* checkUnderWay({ allowed: ['listed.example'], blocked: [] }, { namesRevision: false })
        yield* check.heartbeat
        yield* check.reconnect
        yield* Effect.sleep('50 millis')

        expect(check.kitman.reads()).toBe(0)
        yield* check.opened('listed.example')
        expect(yield* check.finished).toEqual(passedInOne)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  }
)
