import type { AgentStepWorkUnit, TranscriptAppendEntry } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { describe, expect, it } from '@effect/vitest'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import type { AgentStepRun, CheckpointTree, PlacedSession, StepCheckpoints, StepSession } from './agent-step-executor'
import {
  agentStepExecutor,
  askCall,
  committed,
  forge,
  kitman,
  services,
  submitted,
  work
} from './agent-step-executor.test-support'
import { makeCheckEnvironments } from './check-environments'
import { runCommand } from './command'
import { Engine, EnvironmentImage, GiB } from './environment/engine'
import { engineFiles } from './environment/engine-files'
import { pausableEngine } from './environment/engine-pause'
import { makeEnvironmentDisk } from './environment/environment-disk'
import { makeInMemoryEngine } from './environment/in-memory-engine.test-support'
import { parkedStep, type ParkedStep } from './environment/parked-step'
import { CheckEnvironmentLost } from './environment-shell'
import { makeMemoryFiles } from './memory-files.test-support'

const answer = 'You asked: “Which one?” The answer: “The blue one.”'

const claudeWork = (origin: string, overrides: Partial<AgentStepWorkUnit> = {}) =>
  work(origin, { brief: { ...work(origin).brief, harness: 'claude' }, ...overrides })

const directories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return {
    rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
    home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
  }
})

/** Writes a session where one of an Environment is copied to on this machine, under that home directory. */
const writeSession = (home: string, id: string, lines: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const project = `${home}/.claude/projects/-in-the-environment`
    yield* fs.makeDirectory(project, { recursive: true })
    yield* fs.writeFileString(`${project}/${id}.jsonl`, lines)
  }).pipe(Effect.provide(services))

/** Asks a person in `vm` until its Runner parks it, and gives what the Runner said of the session then. */
const parked = Effect.fnUntraced(function* (
  origin: string,
  {
    checkpoints,
    read,
    ...places
  }: {
    readonly rootDir: string
    readonly home: string
    readonly checkpoints?: StepCheckpoints
    /** Reads the files of the Environment, for a checkpoint. */
    readonly read?: CheckpointTree
  }
) {
  let session: StepSession | undefined
  let isKeptAtStart: boolean | undefined
  let isKept: boolean | undefined

  const outcome = yield* agentStepExecutor({
    ...places,
    ...(checkpoints === undefined ? undefined : { checkpoints }),
    sandbox: 'vm',
    parkedStep: () => Effect.undefined,
    parkCheckEvery: '20 millis',
    heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
    transcripts: () => Effect.void,
    runAgent: (_work, _worktree, given) =>
      Effect.gen(function* () {
        session = given
        isKeptAtStart = yield* given.parks ?? Effect.undefined
        yield* writeSession(`${given.configDir}/home`, given.id, `${askCall}\n`)
        yield* given.checkpointsRead?.(read) ?? Effect.void

        return yield* Effect.never
      }).pipe(
        Effect.orDie,
        Effect.onInterrupt(() => Effect.map(given.parks ?? Effect.undefined, kept => void (isKept = kept)))
      )
  })(claudeWork(origin))

  return { outcome, session, isKept: [isKeptAtStart, isKept] }
})

const treeAt = (origin: string, revision = 'HEAD') =>
  Effect.map(runCommand('git', ['-C', origin, 'rev-parse', `${revision}^{tree}`]), tree => tree.trim())

/** The Environment a Step was parked in, with its session, for the checkout `from` of another machine. */
const kept = (checkout: ParkedStep['checkout'], discarded: string[]): ParkedStep => ({
  environment: 'environment-1',
  isWorking: false,
  sessionId: 'session-1',
  ...(checkout === undefined ? undefined : { checkout }),
  home: '/root',
  harness: '/opt/kitman/claude',
  kitman: '/opt/kitman/kitman',
  env: {},
  copySessions: home => Effect.orDie(writeSession(home, 'session-1', `${askCall}\n`)),
  discard: reason => Effect.sync(() => void discarded.push(reason))
})

/** Runs the Step once its Question is answered, and gives the session its agent started with. */
const answered = Effect.fnUntraced(function* (
  origin: string,
  parkedStep: ParkedStep | undefined,
  overrides: Partial<AgentStepWorkUnit> = {},
  sandbox: 'srt' | 'vm' = 'vm',
  checkpoints?: StepCheckpoints
) {
  const fs = yield* FileSystem.FileSystem
  const asked: string[] = []
  let session: PlacedSession | undefined
  let files: readonly string[] = []

  const runAgent: AgentStepRun = (_work, worktree, given) =>
    Effect.gen(function* () {
      session = given
      files = (yield* fs.readDirectory(worktree)).filter(name => name !== '.git').toSorted()

      return { status: 'finished' as const }
    })

  const outcome = yield* agentStepExecutor({
    ...(yield* directories),
    ...(checkpoints === undefined ? undefined : { checkpoints }),
    sandbox,
    parkedStep: attemptId =>
      Effect.sync(() => {
        asked.push(attemptId)

        return parkedStep
      }),
    heartbeat: () => Effect.succeed(submitted),
    runAgent
  })(claudeWork(origin, { resumeNotes: [answer], ...overrides }))

  return { outcome, session, files, asked }
})

describe.concurrent('a Step in an Environment that waits on a person', () => {
  it.live('is parked in its Environment, though its files cannot be read for a checkpoint', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman

      const { outcome, session, isKept } = yield* parked(origin, {
        ...(yield* directories),
        checkpoints,
        read: Effect.fail(new CheckEnvironmentLost({ reason: 'exit code 1' }))
      })

      expect(outcome).toMatchObject({ status: 'deferred' })
      expect(isKept).toEqual([false, true])
      expect(session?.revision).toBe((yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim())
      expect(saved).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('is parked with a checkpoint of its files and its session, for the loss of its Environment', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      const tree = yield* treeAt(origin)

      const { session } = yield* parked(origin, { ...(yield* directories), checkpoints, read: Effect.succeed(tree) })
      const last = saved.at(-1)

      expect(yield* treeAt(origin, last?.revision)).toBe(tree)
      expect(last?.session).toMatchObject({ harness: 'claude', id: session?.id })

      const next = yield* answered(origin, undefined, { attempt: 2 }, 'vm', checkpoints)

      expect(next.session).toMatchObject({ id: session?.id, workspaceRestored: true, notes: [answer] })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('starts the next Step from the checkpoint after the disk budget deletes its paused Environment', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      const tree = yield* treeAt(origin)
      const { session } = yield* parked(origin, { ...(yield* directories), checkpoints, read: Effect.succeed(tree) })

      const gib = 1024 ** 3
      const files = engineFiles('/data', 'runner-1')
      const image = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)
      const memory = makeMemoryFiles()
      const fake = makeInMemoryEngine()
      const inMemory = Context.get(yield* Layer.build(fake.layer), Engine)
      const vmPaths = new Map<string, string>()

      const engine = pausableEngine({
        ...inMemory,
        remove: id =>
          Effect.andThen(
            inMemory.remove(id),
            Effect.sync(() => {
              const path = vmPaths.get(id)

              if (path !== undefined) {
                vmPaths.delete(id)
                memory.forget(path)
              }
            })
          )
      })

      const environments = makeCheckEnvironments({ engine: engine.engine, runnerId: 'runner-1', noteKey: 'note-key' })

      const disk = yield* makeEnvironmentDisk({
        files,
        engine,
        settings: () => ({ environmentDiskGib: 20, concurrency: 1 }),
        mayDelete: () => true,
        versionInUse: Effect.succeed('1.45.0'),
        withheldSpare: Effect.void,
        paused: {
          pausedAt: environments.pausedAt,
          remove: environments.removePaused
        },
        host: {
          space: Effect.sync(() => ({
            paths: [files.directory],
            size: 900 * gib,
            available: 900 * gib - memory.bytesIn(files.directory)
          })),
          use: Effect.sync(() => ({
            snapshots: memory.bytesIn(files.snapshots),
            images: memory.bytesIn(files.images),
            harnesses: memory.bytesIn(files.harnesses),
            versions: memory.bytesIn(files.versions),
            state: memory.bytesIn(files.state)
          })),
          flush: Effect.void,
          pruneUnpacked: () => Effect.void
        }
      }).pipe(Effect.provideService(FileSystem.FileSystem, memory.fs))

      const now = yield* Clock.currentTimeMillis
      const snap = `${files.snapshots}/workspace-1/repo-snap/snapshot-1`
      memory.put(`${snap}/snapshot`, 10 * gib, now - 10 * 60 * 60 * 1000, snap)
      memory.put(`${snap}/about.json`, 0, now - 10 * 60 * 60 * 1000, snap)

      const stepWork = claudeWork(origin, { attempt: 1 })

      const envId = yield* Effect.scoped(
        Effect.gen(function* () {
          const id = yield* environments.using(
            { workUnitId: stepWork.id, kind: 'agent' },
            Effect.flatMap(
              engine.engine.create({
                runnerId: 'runner-1',
                work: { kind: 'agent', runId: stepWork.runId, workUnitId: stepWork.id, repoBindingId: 'repo-1' },
                image,
                cpus: 1,
                memory: GiB.make(4)
              }),
              created => Effect.as(engine.engine.start(created.id), created.id)
            )
          )

          yield* environments.park(id)
          const path = `${files.state}/.cache/smolvm/vms/${id}/mem`
          vmPaths.set(id, path)
          memory.put(path, 12 * gib, now - 60 * 60 * 1000)

          return id
        })
      )

      yield* disk.check
      expect(disk.report()).toEqual({ hasRoom: true, problem: undefined })
      expect(memory.has(snap)).toBe(true)
      expect(yield* engine.engine.list({ runnerId: 'runner-1' })).toEqual([])
      expect(envId).toBeDefined()

      let nextSession: PlacedSession | undefined

      yield* agentStepExecutor({
        ...(yield* directories),
        checkpoints,
        sandbox: 'vm',
        parkedStep: attemptId => parkedStep({ engine: engine.engine, environments, files }, attemptId),
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, _worktree, given) =>
          Effect.sync(() => {
            nextSession = given

            return { status: 'finished' as const }
          })
      })(claudeWork(origin, { resumeNotes: [answer], attempt: 2 }))

      expect(nextSession).toMatchObject({ id: session?.id, workspaceRestored: true, notes: [answer] })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('carries on in its Environment, not from its checkpoint, unless that Environment cannot be used', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const base = yield* treeAt(origin)
      yield* committed(origin, 'work', { 'WORK.md': 'half done\n' })

      const checkpoint = {
        ref: 'refs/heads/work',
        revision: (yield* runCommand('git', ['-C', origin, 'rev-parse', 'work'])).trim()
      }

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.succeed(checkpoint),
        save: () => Effect.void,
        sessionUpdated: () => Effect.never
      }

      const discarded: string[] = []

      const carriedOn = yield* answered(origin, kept({ revision, tree: base }, discarded), {}, 'vm', checkpoints)

      expect(discarded).toEqual([])
      expect(carriedOn.session).toMatchObject({ workspaceRestored: false, parkedIn: { environment: 'environment-1' } })
      expect(carriedOn.files).not.toContain('WORK.md')

      const again = yield* answered(origin, kept({ revision, tree: 'another tree' }, discarded), {}, 'vm', checkpoints)

      expect(discarded).toHaveLength(1)
      expect(again.session).toMatchObject({ workspaceRestored: true })
      expect(again.files).toContain('WORK.md')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('carries on in the same session with the answer, from the files it began with, though its base moved', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const discarded: string[] = []
      const parkedStep = kept({ revision, tree: yield* treeAt(origin) }, discarded)
      yield* committed(origin, 'main', { 'LATER.md': 'later\n' })

      const { outcome, session, files, asked } = yield* answered(origin, parkedStep, { baseRevision: 'origin/main' })

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(asked).toEqual(['attempt-1'])
      expect(discarded).toEqual([])
      expect(session).toMatchObject({ id: 'session-1', parkedIn: { environment: 'environment-1' }, notes: [answer] })
      expect(session?.transcript).toContain('session-1.jsonl')
      expect(files).not.toContain('LATER.md')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('carries on in its Environment though its Runner runs new Steps in another sandbox now', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const discarded: string[] = []
      const parkedStep = kept({ revision, tree: yield* treeAt(origin) }, discarded)

      const { outcome, session } = yield* answered(origin, parkedStep, { ranIn: 'vm' }, 'srt')

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(discarded).toEqual([])
      expect(session).toMatchObject({ id: 'session-1', sandbox: 'vm', parkedIn: { environment: 'environment-1' } })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('starts over in the sandbox of new Steps, and its Environment is deleted, when it cannot carry on', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const discarded: string[] = []
      const parkedStep = kept({ revision, tree: 'another tree' }, discarded)

      const { session } = yield* answered(origin, parkedStep, { ranIn: 'vm' }, 'srt')

      expect(discarded).toHaveLength(1)
      expect(session).toMatchObject({ sandbox: 'srt' })
      expect(session).not.toHaveProperty('parkedIn')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('is not looked for in an Environment when it ran in none', () =>
    Effect.gen(function* () {
      const { session, asked } = yield* answered(yield* forge, undefined, { ranIn: 'srt' }, 'srt')

      expect(asked).toEqual([])
      expect(session).toMatchObject({ sandbox: 'srt' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('starts over from its base with the answer once its Environment is gone', () =>
    Effect.gen(function* () {
      const { outcome, session } = yield* answered(yield* forge, undefined)

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(session).toMatchObject({ workspaceRestored: false, notes: [answer] })
      expect(session).not.toHaveProperty('transcript')
      expect(session).not.toHaveProperty('parkedIn')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live.each([
    { name: 'its files are not those it began with', tree: 'another tree', copySessions: undefined },
    { name: 'its session is not in it', tree: undefined, copySessions: () => Effect.void }
  ])('starts over, and its Environment is deleted, when $name', ({ tree, copySessions }) =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const discarded: string[] = []
      const parkedStep = kept({ revision, tree: tree ?? (yield* treeAt(origin)) }, discarded)

      const { session } = yield* answered(origin, {
        ...parkedStep,
        ...(copySessions === undefined ? undefined : { copySessions })
      })

      expect(discarded).toHaveLength(1)
      expect(session?.id).not.toBe('session-1')
      expect(session?.notes).toEqual([answer])
      expect(session).not.toHaveProperty('transcript')
      expect(session).not.toHaveProperty('parkedIn')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('is given back, and its Environment is not deleted, when its session cannot be read now', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const discarded: string[] = []
      const unread = new CheckEnvironmentLost({ reason: 'exit code 1' })

      const error = yield* Effect.flip(
        answered(origin, {
          ...kept({ revision, tree: yield* treeAt(origin) }, discarded),
          copySessions: () => Effect.fail(unread)
        })
      )

      expect(error).toBe(unread)
      expect(discarded).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})

describe.concurrent('a Step whose agent its Runner left at work in an Environment', () => {
  const atWork = (checkout: ParkedStep['checkout'], discarded: string[]): ParkedStep => ({
    ...kept(checkout, discarded),
    isWorking: true
  })

  it.live('goes on in the same session, with what people sent it, though the shared branch it began from moved', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      yield* committed(origin, 'work', { 'WORK.md': 'of an earlier Step\n' })
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'work'])).trim()
      const checkout = { revision, tree: yield* treeAt(origin, 'work') }
      const discarded: string[] = []
      const shared = { branch: 'work', baseRevision: 'main', runBaseRevision: 'origin/work', steers: ['Keep the name'] }

      yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/heads/work', 'main'])

      const { session, files } = yield* answered(origin, atWork(checkout, discarded), shared)

      expect(discarded).toEqual([])
      expect(session).toMatchObject({
        id: 'session-1',
        parkedIn: { environment: 'environment-1' },
        steers: ['Keep the name']
      })
      expect(files).toContain('WORK.md')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('starts over from its base in a new Environment once its own cannot be used', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const discarded: string[] = []
      let isGone = false

      const { outcome, session } = yield* answered(origin, {
        ...atWork({ revision, tree: yield* treeAt(origin) }, discarded),
        get isWorking() {
          return !isGone
        },
        copySessions: () => Effect.sync(() => void (isGone = true))
      })

      expect(outcome).toMatchObject({ status: 'completed' })
      expect(discarded.length).toBeGreaterThan(0)
      expect(session?.id).not.toBe('session-1')
      expect(session).not.toHaveProperty('parkedIn')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('has each entry of its Transcript once, with what the agent did while no Runner was there', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const places = yield* directories
      const revision = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'HEAD'])).trim()
      const entries: TranscriptAppendEntry[] = []
      let isLeft = true

      const says = (text: string) =>
        `${encodeJsonStringSync({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`

      const attempt = (
        overrides: Partial<AgentStepWorkUnit>,
        parkedStep: ParkedStep | undefined,
        runAgent: AgentStepRun
      ) =>
        agentStepExecutor({
          ...places,
          sandbox: 'vm',
          parkedStep: () => Effect.succeed(parkedStep),
          leftAtWork: () => isLeft,
          heartbeat: () => Effect.succeed(submitted),
          transcripts: (_work, appended) => Effect.sync(() => void entries.push(...appended)),
          runAgent
        })(claudeWork(origin, overrides))

      const given = yield* Deferred.make<PlacedSession>()

      const running = yield* Effect.forkChild(
        attempt({}, undefined, (_work, _worktree, session, _steered, _refused, launched) =>
          Effect.gen(function* () {
            yield* writeSession(`${session.configDir}/home`, session.id, says('before'))
            yield* launched ?? Effect.void
            yield* Deferred.succeed(given, session)

            return yield* Effect.never
          }).pipe(Effect.orDie)
        )
      )

      const { id } = yield* Deferred.await(given)
      yield* Fiber.interrupt(running)

      const texts = () => entries.flatMap(({ event }) => (event.kind === 'message' ? [event.text] : []))
      expect(texts()).toEqual(['before'])
      isLeft = false

      yield* attempt(
        { transcriptSequence: Math.max(...entries.map(({ sequence }) => sequence)) },
        {
          ...atWork({ revision, tree: yield* treeAt(origin) }, []),
          sessionId: id,
          copySessions: home => Effect.orDie(writeSession(home, id, `${says('before')}${says('alone')}`))
        },
        () => Effect.succeed({ status: 'finished' as const })
      )

      expect(texts()).toEqual(['before', 'alone'])
      expect(entries.map(({ sequence }) => sequence)).toEqual(entries.map((_, index) => index + 1))
      expect(entries.flatMap(({ event }) => (event.kind === 'lifecycle' ? [event.state] : []))).toEqual([
        'started',
        'finished'
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})
