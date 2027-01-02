import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import {
  type AgentStepWorkUnit,
  type SurfaceDefinition,
  type SurfaceRef,
  type WorkUnitHeartbeatResult
} from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import { agentStepExecutor, runCheckouts, surfaceStateRoot, type AgentStepRun } from './agent-step-executor'
import { runReplica } from './runner-replica'
import { makeStepProcesses, procProcessTable } from './step-processes'
import { stepSurfaces } from './step-surfaces'
import { groupAlive, surfaceForge } from './surface.test-support'

const services = Layer.mergeAll(BunServices.layer, Compression.layer, FetchHttpClient.layer)

/** A `web` Surface that serves the text `says`, and writes its process group to its state directory. */
const profile = (says: string, more = '') => `{
  surfaces: {
    web: {
      up: { command: 'echo $$ > "$KITMAN_SURFACE_STATE/group"; SAYS=${says} exec bun serve.ts' },
      ports: ['PORT'],
      address: 'http://localhost:$PORT/',
      skills: ['browse'],
      paths: ['apps/web/**'],
      ${more}
    }
  }
}`

const serve = `import { readFileSync } from 'node:fs'
const page = () => process.env.SAYS + ' ' + readFileSync('page.txt', 'utf8')
Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response(page()) })
`

/** A forge whose `main` declares the approved Surface, and whose branch `change` declares another `up` for it. */
const forge = (more?: string) =>
  surfaceForge(profile('approved', more), {
    base: { 'serve.ts': serve, 'page.txt': 'base' },
    change: config => ({ 'kitman.config.ts': config.replace('SAYS=approved', 'SAYS=changed'), 'page.txt': 'head' })
  })

const step = (origin: string, refs: readonly SurfaceRef[], overrides: Partial<AgentStepWorkUnit> = {}) =>
  ({
    kind: 'agent_step',
    id: 'attempt-1',
    workspaceId: 'workspace-1',
    resourceClass: 'io',
    teamId: 'team-1',
    runId: 'run-1',
    stepKey: 'look',
    attempt: 1,
    lease: {
      leaseOwnerId: 'runner-b',
      runnerReplicaId: 'replica-b',
      leaseId: 'lease-1',
      attempt: 1,
      fencingToken: '1',
      capacitySlot: 'slot-1',
      leaseExpiresAt: '2999-01-01T00:00:00.000Z',
      lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
    },
    brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Look at it', outputSchema: { type: 'object' } },
    stepCredential: 'credential',
    checkout: 'read',
    repoBinding: {
      id: 'repo-1',
      provider: 'github',
      host: 'github.com',
      owner: 'kitman',
      name: 'demo',
      repositoryUrl: origin,
      defaultTargetBranch: 'main'
    },
    surfaces: refs,
    ...overrides
  }) satisfies AgentStepWorkUnit

const submitted: WorkUnitHeartbeatResult = { settled: false, outputSubmitted: true }

class LeaseFault extends Data.TaggedError('LeaseFault')<{
  readonly message: string
  readonly code: string
  readonly status: number
}> {}

const askedForNone = () => Effect.die('a Surface that names no Secrets asks for none')

/** One Runner replica, which runs agent Steps with `runAgent` in a root of its own. */
const replica = (
  definition: SurfaceDefinition,
  runAgent: AgentStepRun,
  options: {
    readonly refuse?: RunnerRpcError
    readonly rootDir?: string
    readonly prepareSecrets?: Parameters<typeof stepSurfaces>[0]['prepareSecrets']
  } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = options.rootDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }))

    return {
      rootDir,
      run: agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent,
        bringUpSurfaces: stepSurfaces({
          rootDir,
          approvedSurface: () =>
            options.refuse === undefined ? Effect.succeed(definition) : Effect.fail(options.refuse),
          prepareSecrets: options.prepareSecrets ?? askedForNone
        })
      })
    }
  })

/** What an agent was told of its Surface. */
const told = (notes: readonly string[] | undefined) => {
  const [, name = '', address = '', stateDir = ''] =
    /^- (\S+): address (\S+), state directory (\S+)$/mu.exec((notes ?? []).join('\n')) ?? []

  return { name, address, stateDir }
}

type Seen = ReturnType<typeof told> & { readonly said: string; readonly group: number }

/** An agent that opens its Surface, then ends as `outcome` says. */
const looking = (seen: Seen[], outcome: Effect.Success<ReturnType<AgentStepRun>>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const http = yield* HttpClient.HttpClient

    const run: AgentStepRun = (_work, _worktree, session) =>
      Effect.gen(function* () {
        const surface = told(session.notes)
        const said = yield* Effect.flatMap(http.get(surface.address), response => response.text)
        const group = Number(yield* fs.readFileString(`${surface.stateDir}/group`))

        seen.push({ ...surface, said, group })

        return outcome
      })

    return run
  })

/** Whether nothing of the Surface is left: neither its process group nor its state directory. */
const tornDown = (seen: Pick<Seen, 'group' | 'stateDir'> | undefined) =>
  Effect.gen(function* () {
    if (seen === undefined) return yield* Effect.die('the agent never saw its Surface')

    const fs = yield* FileSystem.FileSystem

    return !groupAlive(seen.group) && !(yield* fs.exists(seen.stateDir))
  })

describe('an agent Step given a Surface', () => {
  it.live("brings it up at the ref's commit with the approved up, not the one that commit declares", () =>
    Effect.gen(function* () {
      const { origin, definition, ref } = yield* forge()
      const seen: Seen[] = []
      const { run } = yield* replica(definition, yield* looking(seen, { status: 'finished' }))

      expect(yield* run(step(origin, [ref]))).toMatchObject({ status: 'completed' })
      expect(seen).toMatchObject([{ name: 'web', said: 'approved head' }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('brings it up on the replica that runs the agent, though another replica ran the Steps before it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin, definition, ref } = yield* forge()
      const seen: Seen[] = []
      const agent = yield* looking(seen, { status: 'finished' })
      const a = yield* replica(definition, () => Effect.succeed({ status: 'finished' }))
      const b = yield* replica(definition, agent)

      yield* a.run(step(origin, [], { id: 'attempt-0', stepKey: 'draft' }))
      yield* b.run(step(origin, [ref]))

      expect(seen).toMatchObject([{ said: 'approved head' }])
      expect(seen[0]?.stateDir.startsWith(surfaceStateRoot(b.rootDir))).toBe(true)
      expect(yield* fs.exists(surfaceStateRoot(a.rootDir))).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('tears it down when the agent succeeds and when it fails, and brings a new one up for a retry', () =>
    Effect.gen(function* () {
      const { origin, definition, ref } = yield* forge()
      const seen: Seen[] = []
      const failing = yield* replica(definition, yield* looking(seen, { status: 'failed', summary: 'It gave up' }))
      const retrying = yield* replica(definition, yield* looking(seen, { status: 'finished' }), failing)

      expect(yield* failing.run(step(origin, [ref]))).toMatchObject({ status: 'failed', failureSummary: 'It gave up' })
      expect(yield* tornDown(seen[0])).toBe(true)

      expect(yield* retrying.run(step(origin, [ref], { id: 'attempt-2', attempt: 2 }))).toMatchObject({
        status: 'completed'
      })
      expect(seen).toHaveLength(2)
      expect(yield* tornDown(seen[1])).toBe(true)
      expect(seen[1]?.stateDir).not.toBe(seen[0]?.stateDir)
      expect(seen[1]?.group).not.toBe(seen[0]?.group)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'tears it down when the replica loses the lease of the Step',
    () =>
      Effect.gen(function* () {
        const { origin, definition, ref } = yield* forge()
        const seen: Seen[] = []
        const working = yield* Deferred.make<void>()
        const look = yield* looking(seen, { status: 'finished' })

        const { run } = yield* replica(definition, (...args) =>
          look(...args).pipe(Effect.andThen(Deferred.succeed(working, undefined)), Effect.andThen(Effect.never))
        )

        const work = step(origin, [ref])
        let completed = false

        const exit = yield* Effect.exit(
          runReplica(
            {
              heartbeatReplica: () => Effect.void,
              claim: () => Effect.succeed({ workUnit: work }),
              heartbeatWork: () =>
                Effect.andThen(
                  Deferred.await(working),
                  Effect.fail(new LeaseFault({ message: 'stale', code: 'stale_lease', status: 409 }))
                ),
              complete: () => Effect.sync(() => void (completed = true)),
              release: () => Effect.void,
              releaseUnstarted: () => Effect.void,
              finished: () => Effect.void
            },
            { execute: () => Effect.provide(run(work), services) }
          )
        )

        expect(Exit.isFailure(exit)).toBe(true)
        expect(completed).toBe(false)
        expect(seen).toMatchObject([{ said: 'approved head' }])
        expect(yield* tornDown(seen[0])).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000
  )

  it.live('fails the Step with the refusal of Kitman, starting no agent', () =>
    Effect.gen(function* () {
      const { origin, definition, ref } = yield* forge()

      for (const code of ['SurfaceDefinitionMismatch', 'SurfaceBindingRefused', 'SurfaceCommitRefused']) {
        const refuse = new RunnerRpcError({ code, message: `Surface web is refused: ${code}`, status: 409 })
        const { run } = yield* replica(definition, () => Effect.die('no agent starts'), { refuse })

        expect(yield* run(step(origin, [ref]))).toEqual({
          status: 'failed',
          failureSummary: refuse.message,
          failureClass: code,
          harnessStarted: false
        })
      }
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails the Step, starting no agent, when its up ends before it is ready', () =>
    Effect.gen(function* () {
      const { origin, definition, ref } = yield* forge()
      const broken = { ...definition, up: { command: 'echo broken; exit 3' } }
      const { run } = yield* replica(broken, () => Effect.die('no agent starts'))
      const outcome = yield* run(step(origin, [ref]))

      expect(outcome).toMatchObject({ status: 'failed', failureClass: 'SurfaceUpFailed', harnessStarted: false })
      expect(outcome).toMatchObject({ failureSummary: expect.stringContaining('exited with code 3') })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('fails the Step when the Surface ends while its agent works', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { origin, definition, ref } = yield* forge()

      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, _worktree, session) =>
          Effect.gen(function* () {
            process.kill(-Number(yield* fs.readFileString(`${told(session.notes).stateDir}/group`)), 'SIGKILL')

            return yield* Effect.never
          }),
        bringUpSurfaces: stepSurfaces({
          rootDir,
          approvedSurface: () => Effect.succeed(definition),
          prepareSecrets: askedForNone
        })
      })(step(origin, [ref]))

      expect(outcome).toMatchObject({ status: 'failed', failureClass: 'SurfaceLost' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const password = 'hunter2-value'

  /** A prepare hook that names QA_PASSWORD and runs `script`. */
  const preparing = (script: string) =>
    `prepare: { command: ${encodeUnknownJsonStringSync(script)}, secrets: ['QA_PASSWORD'] }`

  it.live('asks for the Secrets the approved definition names, and gives them to prepare alone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      const { origin, definition, ref } = yield* forge(
        `${preparing('printf %s "$QA_PASSWORD" > "$KITMAN_SURFACE_STATE/given"; echo \'{"problems":[]}\'')},
        ready: { command: 'env > "$KITMAN_SURFACE_STATE/ready-env"; echo \\'{"ready":true}\\'' }`
      )

      const asked: (readonly string[])[] = []
      const seen: string[] = []

      const { run } = yield* replica(
        definition,
        (work, _worktree, session) =>
          Effect.gen(function* () {
            const { stateDir } = told(session.notes)

            for (const kept of ['given', 'ready-env']) seen.push(yield* fs.readFileString(`${stateDir}/${kept}`))
            seen.push(encodeUnknownJsonStringSync([work, session.notes]))

            return { status: 'finished' as const }
          }),
        {
          prepareSecrets: (_work, _ref, names) => {
            asked.push(names)

            return Effect.succeed({ values: { QA_PASSWORD: password }, refused: [] })
          }
        }
      )

      expect(yield* run(step(origin, [ref]))).toMatchObject({ status: 'completed' })
      expect(asked).toEqual([['QA_PASSWORD']])

      const [given, readyEnv, told_] = seen

      expect(given).toBe(password)
      expect(readyEnv).toContain('KITMAN_SURFACE_STATE')
      expect(readyEnv).not.toContain('QA_PASSWORD')
      expect(told_).not.toContain(password)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    ['its output', 'echo "signed in as $QA_PASSWORD"; exit 3', 'signed in as'],
    ['its problems', `echo '{"problems":[{"message":"'"$QA_PASSWORD"' was refused"}]}'`, 'was refused']
  ] as const)('redacts a Secret that prepare prints in %s', ([_where, script, kept]) =>
    Effect.gen(function* () {
      const { origin, definition, ref } = yield* forge(preparing(script))

      const { run } = yield* replica(definition, () => Effect.die('no agent starts'), {
        prepareSecrets: () => Effect.succeed({ values: { QA_PASSWORD: password }, refused: [] })
      })

      const outcome = yield* run(step(origin, [ref]))

      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining(kept) })
      expect(outcome).toMatchObject({ failureSummary: expect.stringContaining('[REDACTED:') })
      expect(encodeUnknownJsonStringSync(outcome)).not.toContain(password)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each(['SurfaceSecretNotApproved', 'secret_missing', 'secret_hosts_missing'] as const)(
    'fails the Step with %s when Kitman refuses one of its Secrets, bringing nothing up',
    code =>
      Effect.gen(function* () {
        const { origin, definition, ref } = yield* forge(preparing('exit 9'))

        const { run } = yield* replica(definition, () => Effect.die('no agent starts'), {
          prepareSecrets: () =>
            Effect.succeed({ values: {}, refused: [{ name: 'QA_PASSWORD', code, message: 'QA_PASSWORD is refused' }] })
        })

        expect(yield* run(step(origin, [ref]))).toEqual({
          status: 'failed',
          failureSummary: 'Surface web could not be prepared: QA_PASSWORD is refused',
          failureClass: code,
          harnessStarted: false
        })
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('refuses to bring one up for an agent that runs in a sandbox', () =>
    Effect.gen(function* () {
      const { origin, definition, ref } = yield* forge()
      const { run } = yield* replica(definition, () => Effect.die('no agent starts'))

      expect(yield* run(step(origin, [ref], { sandbox: 'docker' }))).toMatchObject({
        status: 'failed',
        failureClass: 'SurfaceSandboxUnsupported',
        harnessStarted: false
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'clears the state directories and stops the process groups a crashed Runner left when it starts again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, definition, ref } = yield* forge()
        const seen: Seen[] = []
        const working = yield* Deferred.make<void>()
        const look = yield* looking(seen, { status: 'finished' })

        const { run, rootDir } = yield* replica(definition, (...args) =>
          look(...args).pipe(Effect.andThen(Deferred.succeed(working, undefined)), Effect.andThen(Effect.never))
        )

        const crashed = yield* Effect.forkScoped(run(step(origin, [ref])))

        yield* Deferred.await(working)

        const processes = makeStepProcesses(yield* procProcessTable)

        yield* processes.reapRunner('runner-b')
        yield* runCheckouts(rootDir).clearScratch

        const [left] = seen

        if (left === undefined) return yield* Effect.die('the agent never saw its Surface')

        expect(groupAlive(left.group)).toBe(false)
        expect(yield* fs.exists(surfaceStateRoot(rootDir))).toBe(false)
        yield* Fiber.interrupt(crashed)
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000
  )
})
