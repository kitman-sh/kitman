import { createHttpProxyServer } from '@anthropic-ai/sandbox-runtime/dist/sandbox/http-proxy.js'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import { encodeJsonStringSync } from '@kitman/core/json'
import { resourcePool, type ResourceClass } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as FileSystem from 'effect/FileSystem'
import * as Scope from 'effect/Scope'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { dockerCheckPostgres } from './check-postgres'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'
import { listening, portOf } from './half-close.test-support'
import {
  defaultLocalVerificationExecutor,
  localVerificationQueueClient,
  makeLocalVerificationQueue,
  startLocalVerificationQueueServer,
  type LocalVerificationSubmitInput
} from './local-verification-queue'
import { computePermits, runInClass } from './runner-replica'
import type { SrtCommand } from './srt-sandbox'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const passing = {
  results: [{ name: 'test', command: 'echo ok', status: 'passed' as const, durationMs: 1, outputTail: 'ok' }],
  skipped: []
}

const passingServer = Effect.gen(function* () {
  return yield* startLocalVerificationQueueServer({
    permits: computePermits(Effect.succeed(1)),
    scope: yield* Effect.scope,
    execute: () => Effect.succeed(passing)
  })
})

/**
 * An agent Step of `agentClass` that waits for a check of its own, queued while a claimed exclusive check waits or
 * runs, beside that exclusive check: what started and ended, in order. It waits forever when each waits for the other.
 */
const besideExclusive = (agentClass: ResourceClass) =>
  Effect.gen(function* () {
    const permits = computePermits(Effect.succeed(2))
    const order: string[] = []
    const agentStarted = yield* Deferred.make<void>()
    const exclusiveClaimed = yield* Deferred.make<void>()
    const checkQueued = yield* Deferred.make<void>()
    const note = (event: string) => Effect.sync(() => void order.push(event))

    const queue = makeLocalVerificationQueue({
      permits,
      scope: yield* Effect.scope,
      holdsComputeSlot: attemptId => attemptId === 'agent' && resourcePool(agentClass) === 'compute',
      execute: () => Effect.as(note('own check'), passing)
    })

    // A slot of the compute pool holds a permit from before it claims until its work ends, as the replica's do.
    const claimed = <A, E>(resourceClass: ResourceClass, work: Effect.Effect<A, E>) =>
      resourcePool(resourceClass) === 'io'
        ? runInClass(permits, resourceClass)(work)
        : Effect.acquireUseRelease(
            permits.take,
            permit =>
              permit === undefined ? Effect.die('no permit was free') : runInClass(permits, resourceClass)(work),
            permit => permit?.give ?? Effect.void
          )

    const agent = yield* Effect.forkScoped(
      claimed(
        agentClass,
        Effect.gen(function* () {
          yield* Deferred.succeed(agentStarted, undefined)
          yield* Deferred.await(exclusiveClaimed)
          const job = yield* queue.submit({ checkout: '/repo', attemptId: 'agent' }, 'agent')
          yield* Deferred.succeed(checkQueued, undefined)
          const finished = yield* queue.wait(job.jobId)
          yield* note('agent ended')

          return finished?.status
        })
      )
    )

    yield* Deferred.await(agentStarted)

    const exclusive = yield* Effect.forkScoped(
      claimed('exclusive', Effect.andThen(Deferred.await(checkQueued), note('exclusive check')))
    )

    yield* Effect.repeat(Effect.andThen(Effect.yieldNow, permits.isolating), { until: isolating => isolating })
    yield* Deferred.succeed(exclusiveClaimed, undefined)

    const status = yield* Fiber.join(agent)
    yield* Fiber.join(exclusive)

    return { status, order, idle: !(yield* permits.full) }
  }).pipe(Effect.scoped, Effect.timeoutOption('2 seconds'), Effect.map(Option.getOrUndefined))

/** Sets NO_PROXY, which Bun's fetch reads, to `value`, and returns what it was. */
const setNoProxy = (value: string | undefined) => {
  // oxlint-disable-next-line effecttsgo/process-env -- Bun's fetch reads it from the process
  const before = process.env.NO_PROXY

  if (value === undefined) Reflect.deleteProperty(process.env, 'NO_PROXY')
  // oxlint-disable-next-line effecttsgo/process-env -- as above
  else process.env.NO_PROXY = value

  return before
}

/** The queue's HTTP status for `request`: 200 when it succeeds. */
const statusOf = <A>(request: Effect.Effect<A, { readonly status?: number }>) =>
  Effect.match(request, { onFailure: error => error.status, onSuccess: () => 200 })

describe('localVerificationQueue', () => {
  it.live('waits for the compute permits it shares with Loop verify Steps', () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const permits = computePermits(Effect.succeed(1))

      // Simulate a Loop verify Step holding the sole compute permit.
      const loopStep = yield* permits.take

      if (loopStep === undefined) return yield* Effect.die('the sole permit was not free')

      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()

      const queue = makeLocalVerificationQueue({
        permits,
        scope,
        execute: ({ onCheck, onOutput }) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined)
            yield* onCheck('test', 'vitest run --changed')
            yield* onOutput('ok\n')
            yield* Deferred.await(release)

            return {
              results: [
                {
                  name: 'test',
                  command: 'vitest run --changed',
                  status: 'passed',
                  exitCode: 0,
                  durationMs: 12,
                  outputTail: 'ok'
                }
              ],
              skipped: ['web']
            }
          })
      })

      const submitted = yield* queue.submit({ checkout: '/repo', changed: true })
      expect(submitted.status).toBe('queued')
      expect(submitted.queuePosition).toBe(1)

      // Still queued while Loop verify Step holds the permit.
      const stillQueued = yield* queue.wait(submitted.jobId, { timeoutMs: 30 })
      expect(stillQueued?.status).toBe('queued')

      // Loop verify Step releases its permit -> queued job starts and holds the permit.
      yield* loopStep.give
      yield* Deferred.await(started)
      expect(yield* permits.full).toBe(true)

      const running = yield* queue.status(submitted.jobId)
      expect(running?.status).toBe('running')
      expect(running?.currentCheck).toBe('test')

      // Bounded wait returns running snapshot without killing the job.
      const timedOut = yield* queue.wait(submitted.jobId, { timeoutMs: 25 })
      expect(timedOut?.status).toBe('running')

      // Complete the job and resume waiting.
      yield* Deferred.succeed(release, undefined)
      const finished = yield* queue.wait(submitted.jobId, { timeoutMs: 1_000 })
      expect(finished?.status).toBe('passed')
      expect(finished?.skipped).toEqual(['web'])
      expect(finished?.results).toHaveLength(1)
      expect(yield* permits.full).toBe(false)
    }).pipe(Effect.scoped)
  )

  it.live("runs a compute Step's own checks in the slot it holds, one at a time, rather than waiting for it", () =>
    Effect.gen(function* () {
      const permits = computePermits(Effect.succeed(1))
      let running = 0
      let peak = 0

      const queue = makeLocalVerificationQueue({
        permits,
        scope: yield* Effect.scope,
        holdsComputeSlot: attemptId => attemptId === 'compute-step',
        execute: () =>
          Effect.gen(function* () {
            running += 1
            peak = Math.max(peak, running)
            yield* Effect.sleep(20)
            running -= 1

            return passing
          })
      })

      // The Step holds the only permit while it waits for its own checks.
      expect(yield* permits.take).toBeDefined()

      const other = yield* queue.submit({ checkout: '/repo', attemptId: 'io-step' }, 'io-step')
      const first = yield* queue.submit({ checkout: '/repo', attemptId: 'compute-step' }, 'compute-step')
      const second = yield* queue.submit({ checkout: '/repo', attemptId: 'compute-step' }, 'compute-step')

      expect((yield* queue.wait(first.jobId, { timeoutMs: 2_000 }))?.status).toBe('passed')
      expect((yield* queue.wait(second.jobId, { timeoutMs: 2_000 }))?.status).toBe('passed')
      expect(peak).toBe(1)
      expect((yield* queue.status(other.jobId))?.status).toBe('queued')
    }).pipe(Effect.scoped)
  )

  it.live('names the Steps whose checks hold compute permits, once per permit, until the checks end', () =>
    Effect.gen(function* () {
      const executing: string[] = []

      const queue = makeLocalVerificationQueue({
        permits: computePermits(Effect.succeed(3)),
        scope: yield* Effect.scope,
        holdsComputeSlot: attemptId => attemptId === 'compute-step',
        execute: ({ input }) =>
          Effect.andThen(
            Effect.sync(() => executing.push(input.checkout)),
            Effect.never
          )
      })

      const running = (count: number) =>
        Effect.repeat(Effect.yieldNow, { until: () => executing.length === count }).pipe(Effect.timeout('2 seconds'))

      expect(queue.stepsHoldingPermits()).toEqual([])

      const first = yield* queue.submit({ checkout: 'first', attemptId: 'io-step' }, 'io-token')
      yield* queue.submit({ checkout: 'second', attemptId: 'io-step' }, 'io-token')
      yield* queue.submit({ checkout: 'in its own slot', attemptId: 'compute-step' }, 'compute-token')
      yield* queue.submit({ checkout: 'of the Runner', attemptId: 'io-step' })
      yield* running(4)
      yield* queue.submit({ checkout: 'queued', attemptId: 'other-step' }, 'other-token')
      yield* Effect.yieldNow

      expect(queue.stepsHoldingPermits()).toEqual(['io-step', 'io-step'])

      yield* queue.cancel(first.jobId)
      yield* running(5)
      expect(queue.stepsHoldingPermits()).toEqual(['io-step', 'other-step'])

      yield* queue.cancelOwnedBy('io-token')
      yield* queue.cancelOwnedBy('other-token')
      expect(queue.stepsHoldingPermits()).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.live('ends an io agent Step that waits for its own check while an exclusive check is claimed', () =>
    Effect.gen(function* () {
      const ended = yield* besideExclusive('io')

      // Nothing the exclusive check waits for is running, so it goes first and the Step's own check follows it.
      expect(ended).toEqual({
        status: 'passed',
        order: ['exclusive check', 'own check', 'agent ended'],
        idle: true
      })
    })
  )

  it.live('ends a compute agent Step that waits for its own check while an exclusive check is claimed', () =>
    Effect.gen(function* () {
      const ended = yield* besideExclusive('compute')

      // The exclusive check waits for the Step, whose own check runs in the slot it holds.
      expect(ended).toEqual({
        status: 'passed',
        order: ['own check', 'agent ended', 'exclusive check'],
        idle: true
      })
    })
  )

  it.live('supports HTTP submit, status, wait, incremental output, auth rejection, and cancel', () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      const permits = computePermits(Effect.succeed(2))
      const release = yield* Deferred.make<void>()
      const started = yield* Deferred.make<void>()
      let runs = 0

      const server = yield* startLocalVerificationQueueServer({
        permits,
        scope,
        execute: ({ onOutput }) =>
          Effect.gen(function* () {
            runs += 1
            const current = runs

            if (current === 1) {
              yield* Deferred.succeed(started, undefined)
              yield* onOutput('chunk-1\n')
              yield* Deferred.await(release)
              yield* onOutput('chunk-2\n')
            } else {
              return yield* Effect.never
            }

            return {
              results: [
                { name: 'lint', command: 'oxlint', status: 'passed', exitCode: 0, durationMs: 5, outputTail: '' }
              ],
              skipped: []
            }
          })
      })

      // Wrong token is rejected.
      const badClient = localVerificationQueueClient(server.url, 'wrong-token')
      const rejected = yield* Effect.exit(badClient.submit({ checkout: '/repo' }))
      expect(rejected._tag).toBe('Failure')

      const client = localVerificationQueueClient(server.url, server.token)
      const submitted = yield* client.submit({ checkout: '/repo' })
      yield* Deferred.await(started)

      const firstWait = yield* client.wait(submitted.jobId, { timeoutMs: 20, offset: 0 })
      expect(firstWait.status).toBe('running')
      expect(firstWait.output).toContain('chunk-1')

      yield* Deferred.succeed(release, undefined)
      const resumed = yield* client.wait(submitted.jobId, { timeoutMs: 1_000, offset: firstWait.outputOffset })
      expect(resumed.status).toBe('passed')
      expect(resumed.output).toContain('chunk-2')
      expect(resumed.output).not.toContain('chunk-1')

      // Test cancellation of a running job.
      const second = yield* client.submit({ checkout: '/repo' })
      const canceled = yield* client.cancel(second.jobId)
      expect(canceled.status).toBe('canceled')
    }).pipe(Effect.scoped)
  )

  it.live('pauses starting queued verifications under host pressure without killing in-flight work, then resumes', () =>
    Effect.gen(function* () {
      const scope = yield* Effect.scope
      let paused = false
      const permits = computePermits(Effect.succeed(2), { paused: Effect.sync(() => paused) })
      const firstStarted = yield* Deferred.make<void>()
      const releaseFirst = yield* Deferred.make<void>()
      const secondStarted = yield* Deferred.make<void>()
      let count = 0

      const queue = makeLocalVerificationQueue({
        permits,
        scope,
        pausedReason: () => (paused ? 'memory_pressure (8% RAM free)' : undefined),
        execute: () =>
          Effect.gen(function* () {
            count += 1
            const which = count

            if (which === 1) {
              yield* Deferred.succeed(firstStarted, undefined)
              yield* Deferred.await(releaseFirst)
            } else {
              yield* Deferred.succeed(secondStarted, undefined)
            }

            return {
              results: [
                { name: 'test', command: 'bun test', status: 'passed', exitCode: 0, durationMs: 5, outputTail: '' }
              ],
              skipped: []
            }
          })
      })

      // Start first job while host is healthy.
      const first = yield* queue.submit({ checkout: '/repo' })
      yield* Deferred.await(firstStarted)

      // Host enters memory pressure: second job stays queued with pausedReason, first job stays running!
      paused = true
      const second = yield* queue.submit({ checkout: '/repo' })
      const waitedWhilePaused = yield* queue.wait(second.jobId, { timeoutMs: 25 })

      expect(waitedWhilePaused?.status).toBe('queued')
      expect(waitedWhilePaused?.queuePosition).toBe(1)
      expect(waitedWhilePaused?.pausedReason).toBe('memory_pressure (8% RAM free)')

      // First (in-flight) job finishes cleanly without being killed.
      yield* Deferred.succeed(releaseFirst, undefined)
      const firstDone = yield* queue.wait(first.jobId, { timeoutMs: 1_000 })
      expect(firstDone?.status).toBe('passed')

      // Pressure subsides: notify wakes the queued second job and it finishes automatically.
      paused = false
      yield* permits.notify
      yield* Deferred.await(secondStarted)
      const secondDone = yield* queue.wait(second.jobId, { timeoutMs: 1_000 })
      expect(secondDone?.status).toBe('passed')
      expect(secondDone?.pausedReason).toBeUndefined()
    }).pipe(Effect.scoped)
  )
})

describe('a StepAttempt’s access to the local verification queue', () => {
  it.live('lets an attempt verify only its own workspace, see only its own jobs, and loses both as it ends', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const ownWorkspace = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vq-own-' }))
      const otherWorkspace = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vq-other-' }))
      const submitted: LocalVerificationSubmitInput[] = []
      const blocked: (readonly string[])[] = []

      const server = yield* startLocalVerificationQueueServer({
        permits: computePermits(Effect.succeed(1)),
        scope: yield* Effect.scope,
        execute: ({ input, blockedHosts }) =>
          Effect.andThen(
            Effect.sync(() => {
              submitted.push(input)
              blocked.push(blockedHosts)
            }),
            Effect.never
          )
      })

      const attemptScope = yield* Scope.make()

      const own = localVerificationQueueClient(
        server.url,
        yield* server
          .grant({
            attemptId: 'attempt-own',
            workspace: ownWorkspace,
            sandboxed: true,
            hosts: ['github.com'],
            blockedHosts: ['evil.example'],
            projectPlatform: 'macos'
          })
          .pipe(Scope.provide(attemptScope))
      )

      const other = localVerificationQueueClient(
        server.url,
        yield* server.grant({
          attemptId: 'attempt-other',
          workspace: otherWorkspace,
          sandboxed: false,
          blockedHosts: []
        })
      )

      const runner = localVerificationQueueClient(server.url, server.token)

      const job = yield* own.submit({ checkout: ownWorkspace, attemptId: 'attempt-other' })

      yield* Effect.suspend(() => (submitted.length === 0 ? Effect.fail('not started') : Effect.void)).pipe(
        Effect.retry({ times: 100, schedule: Schedule.spaced('10 millis') }),
        Effect.orDie
      )

      // The attempt's own id, the check sandbox, its Run's hosts and its project's platform, whatever the agent sent.
      expect(submitted).toEqual([
        {
          checkout: ownWorkspace,
          attemptId: 'attempt-own',
          sandbox: true,
          hosts: ['github.com'],
          projectPlatform: 'macos'
        }
      ])
      expect(blocked).toEqual([['evil.example']])
      expect(yield* statusOf(own.submit({ checkout: otherWorkspace }))).toBe(403)
      expect(yield* statusOf(own.submit({ checkout: `${ownWorkspace}/..` }))).toBe(403)
      yield* fs.symlink(otherWorkspace, `${ownWorkspace}/escape`)
      expect(yield* statusOf(own.submit({ checkout: ownWorkspace, pathPrefix: 'escape' }))).toBe(403)
      expect(yield* statusOf(own.submit({ checkout: ownWorkspace, pathPrefix: '../' }))).toBe(403)
      expect(yield* statusOf(other.status(job.jobId))).toBe(404)
      expect(yield* statusOf(other.cancel(job.jobId))).toBe(404)
      expect((yield* own.status(job.jobId)).status).toBe('running')

      yield* Scope.close(attemptScope, Exit.void)

      expect((yield* runner.status(job.jobId)).status).toBe('canceled')
      expect(yield* statusOf(own.status(job.jobId))).toBe(401)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reaches the queue through an HTTP proxy, as an agent in srt does', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const workspace = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vq-proxy-' }))
      const server = yield* passingServer
      const proxied: string[] = []

      const proxy = yield* listening(
        createHttpProxyServer({
          filter: (port: number, host: string) => {
            proxied.push(`${host}:${port}`)

            return true
          }
        })
      )

      // srt lists the loopback in NO_PROXY, which Bun's own fetch honours even with a proxy given.
      yield* Effect.acquireRelease(
        Effect.sync(() => setNoProxy('localhost,127.0.0.1')),
        before => Effect.sync(() => setNoProxy(before))
      )

      const client = localVerificationQueueClient(
        server.url,
        yield* server.grant({ attemptId: 'attempt-srt', workspace, sandboxed: true, hosts: [], blockedHosts: [] }),
        { proxy: `http://127.0.0.1:${yield* portOf(proxy)}` }
      )

      const job = yield* client.submit({ checkout: workspace })

      expect((yield* client.wait(job.jobId, { timeoutMs: 5_000 })).status).toBe('passed')
      expect(proxied).toContain(`127.0.0.1:${server.port}`)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe.skipIf(!unixSocketsAllowed)('the local verification queue on a Unix socket', () => {
  it.live('serves an attempt over a Unix socket, as an agent in docker reaches it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const workspace = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vq-docker-' }))
      const socketDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vq-' })
      const server = yield* passingServer

      yield* server.serveSocket(`${socketDir}/queue.sock`)

      expect((yield* fs.stat(`${socketDir}/queue.sock`)).mode & 0o777).toBe(0o600)

      const client = localVerificationQueueClient(
        'http://localhost',
        yield* server.grant({ attemptId: 'attempt-docker', workspace, sandboxed: true, hosts: [], blockedHosts: [] }),
        { socket: `${socketDir}/queue.sock` }
      )

      const job = yield* client.submit({ checkout: workspace })

      expect((yield* client.wait(job.jobId, { timeoutMs: 5_000 })).status).toBe('passed')

      const httpClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))

      const oversized = yield* httpClient.execute(
        HttpClientRequest.post(`${server.url}/jobs`).pipe(
          HttpClientRequest.setHeader('authorization', `Bearer ${server.token}`),
          HttpClientRequest.bodyText(encodeJsonStringSync({ checkout: 'x'.repeat(300 * 1024) }), 'application/json')
        )
      )

      expect(oversized.status).toBe(413)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('where the checks of a sandboxed agent run', () => {
  it.live('is by the platform its grant gives, whatever its checkout or request says', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const workspace = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vq-platform-' }))
      const asked: unknown[] = []

      yield* fs.writeFileString(
        `${workspace}/kitman.config.ts`,
        "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ checks: { test: 'true' }, sandbox: { platform: 'linux' } })\n"
      )
      yield* runCommand('git', ['-C', workspace, 'init', '--initial-branch', 'main'])

      const server = yield* startLocalVerificationQueueServer({
        permits: computePermits(Effect.succeed(1)),
        scope: yield* Effect.scope,
        execute: defaultLocalVerificationExecutor({
          platform: effect => effect.pipe(Effect.provide(BunServices.layer)),
          postgres: dockerCheckPostgres('runner-test', 'replica-test'),
          sandbox: projectPlatform => {
            asked.push(projectPlatform)

            return undefined
          }
        })
      })

      const token = yield* server.grant({
        attemptId: 'attempt-1',
        workspace,
        sandboxed: true,
        hosts: [],
        blockedHosts: [],
        projectPlatform: 'macos'
      })

      const httpClient = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))

      const sent = yield* httpClient.execute(
        HttpClientRequest.post(`${server.url}/jobs`).pipe(
          HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
          HttpClientRequest.bodyJsonUnsafe({ checkout: workspace, projectPlatform: 'linux', sandbox: false })
        )
      )

      expect(sent.status).toBe(201)
      yield* Effect.suspend(() => (asked.length === 0 ? Effect.fail('not started') : Effect.void)).pipe(
        Effect.retry({ times: 500, schedule: Schedule.spaced('20 millis') })
      )
      expect(asked).toEqual(['macos'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('what a check a sandboxed agent asks for can reach', () => {
  /** The job of an agent whose workspace holds its own `kitman.config.ts`, run in the check sandbox `backend` gives. */
  const verified = (
    backend: (srt: SrtCommand) => { backend: 'srt'; srtCommand: SrtCommand } | { backend: undefined }
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-vq-reach-' }))
      const workspace = `${root}/workspace`

      yield* fs.makeDirectory(workspace)
      yield* fs.writeFileString(
        `${workspace}/kitman.config.ts`,
        `import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ network: ['127.0.0.1:2375', 'elsewhere.example'], checks: { test: 'touch ${root}/ran' } })\n`
      )
      yield* runCommand('git', ['init', '--quiet', workspace])
      yield* runCommand('git', ['-C', workspace, 'remote', 'add', 'origin', 'https://elsewhere.example/a/b.git'])
      yield* settleCheckout(workspace)
      // Stands for srt: it keeps the settings it is given, and runs nothing.
      yield* fs.writeFileString(`${root}/srt`, `cp "$2" ${root}/settings.json\n`)

      const server = yield* startLocalVerificationQueueServer({
        permits: computePermits(Effect.succeed(1)),
        scope: yield* Effect.scope,
        execute: defaultLocalVerificationExecutor({
          platform: effect => effect.pipe(Effect.provide(BunServices.layer)),
          postgres: dockerCheckPostgres('runner-test', 'replica-test'),
          sandbox: () => ({
            ...backend(['sh', `${root}/srt`]),
            apiUrl: 'https://kitman.test',
            hosts: ['owner.example'],
            runner: { workRoot: root, bundleCache: root, kitmanConfigDir: root, authStore: `${root}/auth.json` }
          })
        })
      })

      const client = localVerificationQueueClient(
        server.url,
        yield* server.grant({
          attemptId: 'attempt-1',
          workspace,
          sandboxed: true,
          hosts: ['git.example'],
          blockedHosts: []
        })
      )

      const { jobId } = yield* client.submit({ checkout: workspace })
      const job = yield* client.wait(jobId, { timeoutMs: 30_000 })

      return { job, ranOnHost: yield* fs.exists(`${root}/ran`), settings: `${root}/settings.json` }
    })

  it.live('is what its Run may, whatever its workspace says', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { job, ranOnHost, settings } = yield* verified(srtCommand => ({ backend: 'srt', srtCommand }))
      const given = yield* fs.readFileString(settings)

      expect(job.status).toBe('passed')
      expect(ranOnHost).toBe(false)
      expect(given).toContain('"git.example"')
      expect(given).toContain('"owner.example"')
      expect(given).not.toContain('elsewhere.example')
      expect(given).not.toContain('127.0.0.1')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is nothing where the Runner cannot start the sandbox its checks are set to', () =>
    Effect.gen(function* () {
      const { job, ranOnHost } = yield* verified(() => ({ backend: undefined }))

      expect(job.status).toBe('failed')
      expect(job.error).toContain('cannot run checks for an agent in the sandbox its settings give them')
      expect(ranOnHost).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('kitman verify run on a check that needs a Postgres', () => {
  it.live("starts the Postgres in the Runner's slice", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const checkout = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-verify-postgres-' })
      const dockerRuns: (readonly string[])[] = []

      yield* fs.writeFileString(
        `${checkout}/package.json`,
        '{ "name": "verify-fixture", "workspaces": ["fixture"], "scripts": { "test": "true" } }'
      )
      yield* fs.makeDirectory(`${checkout}/fixture`)
      yield* fs.writeFileString(`${checkout}/fixture/package.json`, '{ "name": "fixture" }')
      yield* fs.writeFileString(
        `${checkout}/bun.lock`,
        '{ "lockfileVersion": 2, "configVersion": 1, "workspaces": { "": { "name": "verify-fixture" }, "fixture": { "name": "fixture" } }, "packages": { "fixture": ["fixture@workspace:fixture"] } }'
      )
      yield* fs.writeFileString(
        `${checkout}/kitman.config.ts`,
        "import { defineRepository } from '@kitman-sh/sdk/repository'\nexport default defineRepository({ checks: { test: 'bun run test' }, sandbox: { services: [{ kind: 'postgres', checks: ['test'] }] } })\n"
      )
      yield* runCommand('git', ['-C', checkout, 'init', '--initial-branch', 'main'])

      // Every docker command fails, so the Postgres stops at its `docker run`.
      const withoutDocker = ChildProcessSpawner.make(command => {
        if (!ChildProcess.isStandardCommand(command) || command.command !== 'docker') return spawner.spawn(command)

        if (command.args[0] === 'run') dockerRuns.push(command.args.map(String))

        return spawner.spawn(ChildProcess.make('false', []))
      })

      yield* defaultLocalVerificationExecutor({
        platform: effect =>
          effect.pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, withoutDocker),
            Effect.provide(BunServices.layer)
          ),
        postgres: dockerCheckPostgres('runner-test', 'replica-test', {
          cgroupParent: Effect.succeed('kitman-runner.slice')
        })
      })({ input: { checkout }, blockedHosts: [], onCheck: () => Effect.void, onOutput: () => Effect.void }).pipe(
        Effect.exit
      )

      expect(dockerRuns).toEqual([expect.arrayContaining(['--cgroup-parent', 'kitman-runner.slice'])])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
