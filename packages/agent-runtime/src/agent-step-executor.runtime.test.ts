import { encodeJsonStringSync } from '@kitman/core/json'
import {
  type AgentStepWorkUnit,
  ForgeAccessPurpose,
  type TranscriptAppendEntry,
  type WorkUnitHeartbeatResult
} from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import { Compression } from '@kitman/core/compression'
import { TestFailure } from '@kitman/core/test-failure'
import type { JsonObject } from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Deferred from 'effect/Deferred'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import * as TestClock from 'effect/testing/TestClock'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DatabaseSync } from 'node:sqlite'
import {
  type AgentStepRun,
  clearSettledCheckpoints,
  gitRemote,
  pushWork,
  replaceBranch,
  runCheckouts,
  type StepCheckpoints,
  type SessionFiles,
  type StepCheckpointValue,
  type StepSession
} from './agent-step-executor'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'
import { openCodeRunning, realOpenCode2 } from './real-opencode.test-support'
import { conversationSessionName, findSession, packConversation, packStampedSession } from './harness-sessions'
import {
  agentStepExecutor,
  askCall,
  forge,
  kitman,
  LeaseFault,
  services,
  submitted,
  work
} from './agent-step-executor.test-support'

const forgeCredential = { username: 'oauth2', password: 'secret-token' }

/** Serves `origin` as the forge `work` names, answering 401 to the first `refusals` transfers `refuses` picks. */
const forgeRefusing = (origin: string, refusals: number, refuses: (args: readonly string[]) => boolean) =>
  Effect.gen(function* () {
    const real = yield* ChildProcessSpawner.ChildProcessSpawner
    let asked = 0

    const spawner = ChildProcessSpawner.make(command => {
      if (!Predicate.isTagged(command, 'StandardCommand') || command.options.env?.['GIT_CONFIG_VALUE_0'] === undefined)
        return real.spawn(command)

      if (refuses(command.args.filter(Predicate.isString))) {
        asked += 1

        if (asked <= refusals)
          return real.spawn(
            ChildProcess.make('sh', [
              '-c',
              `echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128`
            ])
          )
      }

      return real.spawn(
        ChildProcess.make(command.command, command.args, {
          ...command.options,
          env: {
            ...command.options.env,
            GIT_CONFIG_COUNT: '2',
            GIT_CONFIG_KEY_1: `url.${origin}.insteadOf`,
            GIT_CONFIG_VALUE_1: 'https://github.com/kitman/demo.git'
          }
        })
      )
    })

    return { asked: () => asked, layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner) }
  })

describe('agentStepExecutor', () => {
  /** A Kitman whose `checkpointed` waits for the checkpoint to end, saved or not. */
  const quietKitman = Effect.gen(function* () {
    const updates = yield* Queue.unbounded<void>()
    const saved: StepCheckpointValue[] = []
    let waiting = 0

    const checkpoints: StepCheckpoints = {
      resume: () => Effect.undefined,
      save: (_work, checkpoint) => Effect.sync(() => void saved.push(checkpoint)),
      sessionUpdated: () =>
        Effect.andThen(
          Effect.sync(() => waiting++),
          Queue.take(updates)
        )
    }

    const until = (done: () => boolean) =>
      Effect.sync(done).pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced('10 millis') }))

    // The loop asks for the next SessionUpdate once the checkpoint has ended.
    const checkpointed = Effect.gen(function* () {
      yield* until(() => waiting > 0)
      const before = waiting
      yield* Queue.offer(updates, undefined)
      yield* until(() => waiting > before)
    })

    const found: (string | undefined)[] = []
    let packs = 0

    const sessionFiles: SessionFiles = {
      find: (adapter, place, rolloutDirectories) =>
        Effect.tap(findSession(adapter, place, rolloutDirectories), file =>
          Effect.sync(() => void found.push(file?.id))
        ),
      pack: file =>
        Effect.andThen(
          Effect.sync(() => packs++),
          packStampedSession(file)
        ),
      conversation: packConversation
    }

    return { checkpoints, saved, checkpointed, sessionFiles, found, packs: () => packs }
  })

  const claudeProject = (home: string, worktree: string) =>
    `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`

  it.live('continues a retried attempt on another replica in the same session, from the checkpointed workspace', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const replica = (name: string) => fs.makeTempDirectoryScoped({ prefix: `kitman-replica-${name}-` })

      const [rootA, homeA, rootB, homeB] = yield* Effect.all([
        replica('a'),
        replica('a-home'),
        replica('b'),
        replica('b-home')
      ])

      const claude = { harness: 'claude' }
      let firstSession = ''

      // The fake Harness writes its transcript where claude does, under the id it was started with.
      const lost = yield* agentStepExecutor({
        rootDir: rootA,
        home: homeA,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            firstSession = session.id
            yield* fs.makeDirectory(claudeProject(homeA, worktree), { recursive: true })
            yield* fs.writeFileString(`${claudeProject(homeA, worktree)}/${session.id}.jsonl`, '{"turn":1}\n')
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n')
            yield* sessionUpdate

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin, { brief: { ...work(origin).brief, ...claude } }))

      expect(lost).toMatchObject({ status: 'failed' })
      expect(saved.at(-1)).toMatchObject({
        ref: 'refs/kitman/checkpoints/run-1/attempt-1',
        session: { harness: 'claude', id: firstSession, name: `${firstSession}.jsonl` }
      })
      expect(
        (yield* runCommand('git', ['-C', origin, 'rev-parse', 'refs/kitman/checkpoints/run-1/attempt-1'])).trim()
      ).toBe(saved.at(-1)?.revision)
      expect(yield* runCommand('git', ['-C', origin, 'branch', '--list'])).not.toContain('checkpoint')

      const continued: string[] = []

      const retried = yield* agentStepExecutor({
        rootDir: rootB,
        home: homeB,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            expect(session).toMatchObject({ id: firstSession, workspaceRestored: true })
            continued.push(
              yield* fs.readFileString(session.transcript ?? ''),
              yield* fs.readFileString(`${worktree}/PLAN.md`)
            )
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\npart 2\n')

            return { status: 'finished' as const }
          })
      })(work(origin, { id: 'attempt-2', attempt: 2, brief: { ...work(origin).brief, ...claude } }))

      expect(continued).toEqual(['{"turn":1}\n', 'part 1\n'])
      expect(retried).toMatchObject({ status: 'completed' })
      expect(yield* runCommand('git', ['-C', origin, 'show', 'refs/heads/kitman/run/run-1:PLAN.md'])).toBe(
        'part 1\npart 2\n'
      )
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps what a failed write Step left for its retry, never on the Run branch', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { checkpoints, saved } = yield* kitman
      const git = (...args: string[]) => runCommand('git', ['-C', origin, ...args])

      // Another attempt, holding the lease now, has pushed the branch.
      const accepted = (yield* git('rev-parse', 'HEAD')).trim()
      yield* git('update-ref', 'refs/heads/kitman/run/run-1', accepted)

      const failed = yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree) =>
          fs
            .writeFileString(`${worktree}/HALF.md`, 'half done\n')
            .pipe(Effect.as({ status: 'failed' as const, summary: 'The agent crashed' }))
      })(work(origin))

      expect(failed).toEqual({ status: 'failed', failureSummary: 'The agent crashed' })
      expect((yield* git('rev-parse', 'refs/heads/kitman/run/run-1')).trim()).toBe(accepted)
      expect(saved.at(-1)).toMatchObject({ ref: 'refs/kitman/checkpoints/run-1/attempt-1' })

      const resumed: string[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.as(
            Effect.map(fs.readFileString(`${worktree}/HALF.md`), text => void resumed.push(text)),
            { status: 'finished' as const }
          )
      })(work(origin, { id: 'attempt-2', attempt: 2 }))

      expect(resumed).toEqual(['half done\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves no checkpoint ref on the forge that Kitman did not record', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const updates = yield* Queue.unbounded<void>()
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      const saved: StepCheckpointValue[] = []
      const refused: StepCheckpointValue[] = []
      // The first save is refused, the second recorded, the third refused, as when the Step completes meanwhile.
      const accepts = [false, true, false]

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        save: (_work, checkpoint) =>
          accepts[saved.length + refused.length]
            ? Effect.sync(() => void saved.push(checkpoint))
            : Effect.andThen(
                Effect.sync(() => void refused.push(checkpoint)),
                Effect.fail(new TestFailure({ message: 'Orchestration lease does not match' }))
              ),
        sessionUpdated: () => Queue.take(updates)
      }

      const atOrigin = Effect.map(
        Effect.exit(runCommand('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', ref])),
        exit => (Exit.isSuccess(exit) ? exit.value.trim() : undefined)
      )

      const checkpointAfter = (path: string, expected: number) =>
        Effect.gen(function* () {
          yield* Queue.offer(updates, undefined)
          yield* Effect.sync(() => saved.length + refused.length).pipe(
            Effect.repeat({ until: count => count >= expected, schedule: Schedule.spaced('20 millis') })
          )
          // A refused save puts the ref back before the checkpoint ends; under load that can take a while.
          const recorded = saved[0]?.revision

          return {
            path,
            atOrigin: yield* atOrigin.pipe(
              Effect.repeat({ until: ref => ref === recorded, schedule: Schedule.spaced('20 millis') }),
              Effect.timeout('5 seconds'),
              Effect.catch(() => atOrigin)
            )
          }
        })

      const seen: { readonly path: string; readonly atOrigin: string | undefined }[] = []
      let done = false

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: done }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            for (const [index, path] of ['ONE.md', 'TWO.md', 'THREE.md'].entries()) {
              yield* fs.writeFileString(`${worktree}/${path}`, `${path}\n`)
              seen.push(yield* checkpointAfter(path, index + 1).pipe(Effect.provide(services)))
            }

            done = true

            return { status: 'finished' as const }
          })
      })(work(origin))

      expect(refused).toHaveLength(2)
      expect(seen).toEqual([
        { path: 'ONE.md', atOrigin: undefined },
        { path: 'TWO.md', atOrigin: saved[0]?.revision },
        { path: 'THREE.md', atOrigin: saved[0]?.revision }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('records the checkpoint under way when the agent finishes, so its ref is one Kitman knows of', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const updates = yield* Queue.unbounded<void>()
      const saving = yield* Deferred.make<void>()
      const saved: StepCheckpointValue[] = []

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        // The agent finishes while Kitman is still recording the checkpoint.
        save: (_work, checkpoint) =>
          Deferred.succeed(saving, undefined).pipe(
            Effect.andThen(Effect.sleep('200 millis')),
            Effect.andThen(Effect.sync(() => void saved.push(checkpoint)))
          ),
        sessionUpdated: () => Queue.take(updates)
      }

      let done = false

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: done }),
        runAgent: (_work, worktree) =>
          fs
            .writeFileString(`${worktree}/NOTES.md`, 'notes\n')
            .pipe(
              Effect.andThen(Queue.offer(updates, undefined)),
              Effect.andThen(Deferred.await(saving)),
              Effect.andThen(Effect.sync(() => (done = true))),
              Effect.as({ status: 'finished' as const })
            )
      })(work(origin))

      const atOrigin = yield* runCommand('git', [
        '-C',
        origin,
        'rev-parse',
        '--verify',
        '--quiet',
        'refs/kitman/checkpoints/run-1/attempt-1'
      ])

      expect(saved.map(checkpoint => checkpoint.revision)).toEqual([atOrigin.trim()])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('stops checkpointing once Kitman refuses a checkpoint for a lease the replica lost', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const updates = yield* Queue.unbounded<void>()
      let saves = 0

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        save: () =>
          Effect.andThen(
            Effect.sync(() => void (saves += 1)),
            Effect.fail(new LeaseFault({ message: 'Orchestration lease does not match', code: 'stale_lease' }))
          ),
        sessionUpdated: () => Queue.take(updates)
      }

      let done = false

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: done }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            for (const path of ['ONE.md', 'TWO.md']) {
              yield* fs.writeFileString(`${worktree}/${path}`, `${path}\n`)
              yield* Queue.offer(updates, undefined)
              yield* Effect.sleep('300 millis')
            }

            done = true

            return { status: 'finished' as const }
          })
      })(work(origin))

      expect(saves).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('continues from the workspace checkpoint alone with a Harness that has no resume form', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const rootA = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-a-' })
      const rootB = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-b-' })

      yield* agentStepExecutor({
        rootDir: rootA,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree) =>
          Effect.andThen(fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n'), sessionUpdate).pipe(
            Effect.as({ status: 'failed' as const, summary: 'The machine died' })
          )
      })(work(origin))

      expect(saved.at(-1)?.session).toBeUndefined()

      const started: unknown[] = []

      yield* agentStepExecutor({
        rootDir: rootB,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree, session) =>
          fs.readFileString(`${worktree}/PLAN.md`).pipe(
            Effect.map(plan =>
              started.push({ plan, transcript: session.transcript, restored: session.workspaceRestored })
            ),
            Effect.as({ status: 'finished' as const })
          )
      })(work(origin, { id: 'attempt-2', attempt: 2 }))

      expect(started).toEqual([{ plan: 'part 1\n', transcript: undefined, restored: true }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('resumes a retried Antigravity Step from the conversation its stopped Harness left', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const conversation = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
      const antigravity = { brief: { ...work(origin).brief, harness: 'antigravity' } }
      const cli = (home: string | undefined) => `${home}/.gemini/antigravity-cli`
      const logs = (home: string | undefined) => `${cli(home)}/brain/${conversation}/.system_generated/logs`
      const database = (home: string | undefined) => `${cli(home)}/conversations/${conversation}.db`
      let namesWhileRunning: (string | undefined)[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        harnessRunning: () => Effect.succeed(false),
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(logs(session.configDir), { recursive: true })
            yield* fs.makeDirectory(`${cli(session.configDir)}/conversations`, { recursive: true })
            yield* fs.writeFileString(`${logs(session.configDir)}/transcript_full.jsonl`, '{"step_index":0}\n')
            yield* fs.writeFileString(database(session.configDir), 'the conversation')
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n')
            yield* sessionUpdate
            namesWhileRunning = saved.map(point => point.session?.name)
            yield* fs.writeFileString(`${database(session.configDir)}-wal`, 'its last steps')

            return { status: 'failed' as const, summary: 'The model was unavailable' }
          })
      })(work(origin, antigravity))

      expect(namesWhileRunning).toEqual([undefined])
      expect(saved.at(-1)?.session).toMatchObject({
        harness: 'antigravity',
        id: conversation,
        name: conversationSessionName
      })

      const resumed: unknown[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        harnessRunning: () => Effect.succeed(false),
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            resumed.push({
              id: session.id,
              transcript: session.transcript?.replace(session.configDir ?? '', ''),
              database: yield* fs.readFileString(database(session.configDir)),
              wal: yield* fs.readFileString(`${database(session.configDir)}-wal`)
            })
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 2\n')
            yield* sessionUpdate
            namesWhileRunning = saved.map(point => point.session?.name)

            return { status: 'failed' as const, summary: 'The model was unavailable again' }
          })
      })(work(origin, { ...antigravity, id: 'attempt-2', attempt: 2 }))

      expect(namesWhileRunning.at(-1)).toBe(conversationSessionName)

      expect(resumed).toEqual([
        {
          id: conversation,
          transcript: `/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs/transcript_full.jsonl`,
          database: 'the conversation',
          wal: 'its last steps'
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps the conversation kept before when a process of the failed attempt outlived it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const conversation = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
      const antigravity = { brief: { ...work(origin).brief, harness: 'antigravity' } }
      const cli = (home: string | undefined) => `${home}/.gemini/antigravity-cli`
      const logs = (home: string | undefined) => `${cli(home)}/brain/${conversation}/.system_generated/logs`
      const database = (home: string | undefined) => `${cli(home)}/conversations/${conversation}.db`

      const attempt = (number: number, harnessRunning: boolean | undefined, written: string) =>
        agentStepExecutor({
          rootDir,
          checkpoints,
          ...(harnessRunning === undefined ? undefined : { harnessRunning: () => Effect.succeed(harnessRunning) }),
          heartbeat: () => Effect.succeed({ settled: false }),
          runAgent: (_work, _worktree, session) =>
            Effect.gen(function* () {
              const resumed = yield* fs.readFileString(database(session.configDir)).pipe(Effect.option)
              yield* fs.makeDirectory(logs(session.configDir), { recursive: true })
              yield* fs.makeDirectory(`${cli(session.configDir)}/conversations`, { recursive: true })
              yield* fs.writeFileString(
                `${logs(session.configDir)}/transcript_full.jsonl`,
                `{"step_index":${number}}\n`
              )
              yield* fs.writeFileString(database(session.configDir), written)
              databases.push(Option.getOrUndefined(resumed))

              return { status: 'failed' as const, summary: 'The model was unavailable' }
            })
        })(work(origin, { ...antigravity, id: `attempt-${number}`, attempt: number }))

      const databases: (string | undefined)[] = []

      yield* attempt(1, false, 'kept')
      yield* attempt(2, true, 'written while it ran')
      yield* attempt(3, undefined, 'unconfirmed')
      yield* attempt(4, false, 'kept again')

      expect(databases).toEqual([undefined, 'kept', 'kept', 'kept'])
      expect(saved.at(-1)?.session?.name).toBe(conversationSessionName)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('starts a retried Antigravity Step afresh when its conversation was not stored', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const conversation = '0199a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b'
      const antigravity = { brief: { ...work(origin).brief, harness: 'antigravity' } }

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        harnessRunning: () => Effect.succeed(false),
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const logs = `${session.configDir}/.gemini/antigravity-cli/brain/${conversation}/.system_generated/logs`
            yield* fs.makeDirectory(logs, { recursive: true })
            yield* fs.writeFileString(`${logs}/transcript_full.jsonl`, '{"step_index":0}\n')
            yield* fs.writeFileString(`${worktree}/PLAN.md`, 'part 1\n')

            return { status: 'failed' as const, summary: 'The model was unavailable' }
          })
      })(work(origin, antigravity))

      expect(saved.at(-1)?.session).toBeUndefined()

      const started: unknown[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            started.push({
              fresh: session.id !== conversation,
              transcript: session.transcript,
              plan: yield* fs.readFileString(`${worktree}/PLAN.md`),
              brain: yield* fs.exists(`${session.configDir}/.gemini/antigravity-cli/brain/${conversation}`)
            })

            return { status: 'finished' as const }
          })
      })(work(origin, { ...antigravity, id: 'attempt-2', attempt: 2 }))

      expect(started).toEqual([{ fresh: true, transcript: undefined, plan: 'part 1\n', brain: false }])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps a pi session from its agent directory for the retry, once the failed Harness has stopped', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const line = '{"type":"session"}\n'
      const name = (id: string) => `2026-10-25T10-00-00-000Z_${id}.jsonl`
      const project = (worktree: string) => `--${worktree.slice(1).replaceAll('/', '-')}--`

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/${project(worktree)}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(`${directory}/${name(session.id)}`, line)

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin))

      const resumed: (string | undefined)[] = []

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, _worktree, session) =>
          Effect.gen(function* () {
            resumed.push(session.transcript?.replace(session.configDir ?? '', ''))
            expect(yield* fs.readFileString(session.transcript ?? '')).toBe(line)

            return { status: 'finished' as const }
          })
      })(work(origin, { id: 'attempt-2', attempt: 2 }))

      expect(resumed).toEqual([expect.stringMatching(/^\/agent\/sessions\/--.+--\/.+\.jsonl$/u)])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps a host file out of the checkpoint when a pi agent links it as its session', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const host = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })
      yield* fs.writeFileString(`${host}/id_ed25519`, 'host secret')

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.symlink(`${host}/id_ed25519`, `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'work')

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin))

      expect(saved.at(-1)).toMatchObject({ ref: 'refs/kitman/checkpoints/run-1/attempt-1' })
      expect(saved.at(-1)?.session).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('sends the last session it read with a checkpoint whose session it could not read', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const host = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-host-' })
      yield* fs.writeFileString(`${host}/id_ed25519`, 'host secret')

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
            const file = `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(file, '{"turn":1}\n')
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'first')
            yield* sessionUpdate

            yield* fs.remove(file)
            yield* fs.symlink(`${host}/id_ed25519`, file)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'second')

            return { status: 'failed' as const, summary: 'The machine died' }
          })
      })(work(origin))

      const [first, last] = [saved.at(0), saved.at(-1)]

      expect(saved.length).toBeGreaterThan(1)
      expect(last?.revision).not.toBe(first?.revision)
      expect(last?.session?.content).toEqual(first?.session?.content)
      const unpacked = yield* (yield* Compression).decompress(last?.session?.content ?? new Uint8Array())

      expect(new TextDecoder().decode(unpacked)).toBe('{"turn":1}\n')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reads and packs a session file again only once its size, mtime or inode changed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const { checkpoints, saved, checkpointed, sessionFiles, packs: packed } = yield* quietKitman
      const packs: number[] = []

      let done = false

      yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        sessionFiles,
        heartbeat: () => Effect.succeed(done ? submitted : { settled: false }),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const file = `${claudeProject(home, worktree)}/${session.id}.jsonl`
            const written = 1_796_000_000

            const checkpointNow = Effect.andThen(
              checkpointed,
              Effect.sync(() => void packs.push(packed()))
            )

            yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
            yield* fs.writeFileString(file, '{"turn":1}\n')
            yield* fs.utimes(file, written, written)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'first')
            yield* checkpointNow

            // Same size, mtime and inode: only the workspace is saved, with the session as it was checkpointed.
            yield* fs.writeFileString(file, '{"turn":2}\n')
            yield* fs.utimes(file, written, written)
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'second')
            yield* checkpointNow

            // An mtime less than a millisecond on.
            yield* fs.utimes(file, written, written + 0.000_000_5)
            yield* checkpointNow
            yield* checkpointNow

            // Another inode with the same bytes, size and mtime: read again, and not saved.
            yield* fs.writeFileString(`${file}.new`, '{"turn":2}\n')
            yield* fs.utimes(`${file}.new`, written, written + 0.000_000_5)
            yield* fs.rename(`${file}.new`, file)
            yield* checkpointNow
            yield* checkpointNow

            yield* fs.writeFileString(file, '{"turn":3}\n', { flag: 'a' })
            yield* checkpointNow

            // Moved to another project directory, it is not re-packed.
            yield* fs.makeDirectory(`${home}/.claude/projects/elsewhere`)
            yield* fs.rename(file, `${home}/.claude/projects/elsewhere/${session.id}.jsonl`)
            yield* checkpointNow

            done = true

            return { status: 'finished' as const }
          })
      })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

      const compression = yield* Compression

      const sessions = yield* Effect.forEach(saved, checkpoint =>
        Effect.map(compression.decompress(checkpoint.session?.content ?? new Uint8Array()), unpacked =>
          new TextDecoder().decode(unpacked)
        )
      )

      expect(packs).toEqual([1, 1, 2, 2, 3, 3, 4, 4])

      expect(sessions.slice(0, 4)).toEqual(['{"turn":1}\n', '{"turn":1}\n', '{"turn":2}\n', '{"turn":2}\n{"turn":3}\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('finds a fresh Codex rollout by its worktree, reading an unchanged one again for neither', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const { checkpoints, checkpointed, sessionFiles, found, packs } = yield* quietKitman
      const first = '01a1c17c-3ee0-7e53-af83-d64fb82b0ee2'
      const newer = '01a1c17c-3ee0-7e53-af83-d64fb82b0ee3'
      const written = 1_796_000_000
      const seen: number[] = []

      let done = false

      yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        sessionFiles,
        heartbeat: () => Effect.succeed(done ? submitted : { settled: false }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            const directory = `${home}/.codex/sessions/2026/11/09`
            const rollout = `${directory}/rollout-2026-11-09T10-00-00-${first}.jsonl`
            const startedIn = (cwd: string) => `${encodeJsonStringSync({ type: 'session_meta', payload: { cwd } })}\n`

            const checkpointNow = Effect.andThen(
              checkpointed,
              Effect.sync(() => void seen.push(packs()))
            )

            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(rollout, startedIn(worktree))
            yield* fs.utimes(rollout, written, written)
            yield* checkpointNow

            // Read again, it would name another worktree.
            yield* fs.writeFileString(rollout, startedIn(`${worktree.slice(0, -1)}#`))
            yield* fs.utimes(rollout, written, written)
            yield* checkpointNow

            yield* fs.rename(rollout, `${directory}/rollout-2026-11-09T09-00-00-${first}.jsonl`)
            yield* checkpointNow

            yield* fs.writeFileString(`${directory}/rollout-2026-11-09T11-00-00-${newer}.jsonl`, startedIn(worktree))
            yield* checkpointNow

            done = true

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'codex', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(found.slice(0, 4)).toEqual([first, first, first, newer])
      expect(seen).toEqual([1, 1, 1, 2])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'parks a Step whose agent waits on a Question: it stops the agent, keeps its session and gives the slot back',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const { checkpoints, saved } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const lines: string[] = []
        let stopped = false

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: (_work, entries) =>
            Effect.sync(() => void lines.push(...entries.map(entry => encodeJsonStringSync(entry.event)))),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
              yield* fs.writeFileString(`${claudeProject(home, worktree)}/${session.id}.jsonl`, `${askCall}\n`)

              return yield* Effect.never
            }).pipe(Effect.onInterrupt(() => Effect.sync(() => void (stopped = true))))
        })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
        expect(stopped).toBe(true)
        expect(saved.at(-1)?.session?.harness).toBe('claude')
        expect(lines.at(-1)).toContain('parked')
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  const quietAgent =
    (fs: FileSystem.FileSystem, home: string, keepWriting: boolean) =>
    (_work: AgentStepWorkUnit, worktree: string, session: StepSession) =>
      Effect.gen(function* () {
        const file = `${claudeProject(home, worktree)}/${session.id}.jsonl`

        yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
        yield* fs.writeFileString(file, '{"turn":1}\n')

        if (!keepWriting) return yield* Effect.never

        for (let turn = 2; turn < 8; turn++) {
          yield* Effect.sleep('500 millis')
          yield* fs.writeFileString(
            file,
            `${encodeJsonStringSync({ type: 'assistant', message: { content: [{ type: 'text', text: `Turn ${turn}` }] } })}\n`,
            { flag: 'a' }
          )
        }

        return { status: 'finished' as const }
      }).pipe(Effect.orDie)

  const claudeBrief = {
    checkout: 'none',
    brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
  } as const

  it.effect('relays what the agent writes to its session every 2 seconds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { checkpoints } = yield* kitman
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const written = yield* Deferred.make<void>()
      const relayed = yield* Deferred.make<void>()
      const finish = yield* Deferred.make<void>()
      const turns: string[] = []

      const running = yield* Effect.forkChild(
        agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          heartbeat: () => Effect.succeed(submitted),
          transcripts: (_work, entries) =>
            Effect.gen(function* () {
              const said = entries
                .map(entry => encodeJsonStringSync(entry.event))
                .filter(line => line.includes('Turn 1'))

              if (said.length === 0) return
              turns.push(...said)
              yield* Deferred.succeed(relayed, undefined)
            }),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
              yield* fs.writeFileString(
                `${claudeProject(home, worktree)}/${session.id}.jsonl`,
                `${encodeJsonStringSync({ type: 'assistant', message: { content: [{ type: 'text', text: 'Turn 1' }] } })}\n`
              )
              yield* Deferred.succeed(written, undefined)
              yield* Deferred.await(finish)

              return { status: 'finished' as const }
            }).pipe(Effect.orDie)
        })(work('unused', claudeBrief))
      )

      yield* Deferred.await(written)
      yield* TestClock.adjust('1999 millis')
      yield* TestClock.withLive(Effect.sleep('200 millis'))
      expect(turns).toEqual([])

      yield* TestClock.adjust('1 millis')
      yield* TestClock.withLive(Deferred.await(relayed).pipe(Effect.timeout('5 seconds')))
      expect(turns).toHaveLength(1)

      yield* Deferred.succeed(finish, undefined)
      yield* Fiber.join(running)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'parks an agent gone quiet for the stall limit on a Question only a subagent asked',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          stallAfter: '500 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: quietAgent(fs, home, false)
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'leaves running a subagent that keeps writing beside a Question another subagent asked',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          stallAfter: '3 seconds',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const project = claudeProject(home, worktree)
              yield* fs.makeDirectory(`${project}/${session.id}/subagents`, { recursive: true })
              yield* fs.writeFileString(`${project}/${session.id}.jsonl`, '{"turn":1}\n')

              for (let turn = 0; turn < 24; turn++) {
                yield* Effect.sleep('300 millis')
                yield* fs.writeFileString(`${project}/${session.id}/subagents/agent-a.jsonl`, '{}\n', { flag: 'a' })
              }

              return { status: 'finished' as const }
            }).pipe(Effect.orDie)
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'gives an agent the stall limit again from the answer to a Question that outlasted it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        let questionOpen = true

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          stallAfter: '300 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: () =>
            Effect.gen(function* () {
              yield* Effect.sleep('1500 millis')
              questionOpen = false
              yield* Effect.sleep('150 millis')

              return { status: 'finished' as const }
            })
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'does not take a failed heartbeat for a closed Question',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        let beats = 0

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          stallAfter: '300 millis',
          heartbeat: () =>
            ++beats === 3
              ? Effect.fail(new TestFailure({ message: 'Kitman is away' }))
              : Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: () => Effect.as(Effect.sleep('1500 millis'), { status: 'finished' as const })
        })(work('unused', claudeBrief))

        expect(beats).toBeGreaterThan(3)
        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'leaves running an agent that keeps working while a Question is open',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          parkCheckEvery: '1500 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: quietAgent(fs, home, true)
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  const openCodeBrief = {
    checkout: 'none',
    brief: { stepAttemptId: 'attempt-1', harness: 'opencode', prompt: 'Draft it', outputSchema: { type: 'object' } }
  } as const

  /** An agent whose OpenCode 2.x session holds one running call, and which says nothing more for `runs`. */
  const inOpenCodeCall =
    (home: string, call: { readonly name: string; readonly input: JsonObject }, runs?: Duration.Input) =>
    (_work: AgentStepWorkUnit, worktree: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
        const now = yield* Clock.currentTimeMillis
        const db = new DatabaseSync(`${home}/.local/share/opencode/opencode.db`)
        db.exec(
          'create table session_v2 (id text primary key, parent_id text, directory text, time_created integer);' +
            'create table session_message (id text primary key, session_id text, type text, seq integer, time_updated integer, data text)'
        )
        db.prepare('insert into session_v2 values (?, ?, ?, ?)').run('ses_1', null, worktree, now)
        db.prepare('insert into session_message values (?, ?, ?, ?, ?, ?)').run(
          'msg_1',
          'ses_1',
          'assistant',
          1,
          now,
          encodeJsonStringSync({
            time: { created: now },
            content: [
              {
                type: 'tool',
                id: 'call_1',
                name: call.name,
                state: { status: 'running', input: call.input, metadata: {} }
              }
            ]
          })
        )
        db.close()

        if (runs === undefined) return yield* Effect.never
        yield* Effect.sleep(runs)

        return { status: 'finished' as const }
      }).pipe(Effect.orDie, Effect.provide(services))

  const runningScript = (home: string, code: string, runs?: Duration.Input) =>
    inOpenCodeCall(home, { name: 'execute', input: { code } }, runs)

  const stepDirectories = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return {
      rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
      home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
    }
  })

  it.live.each([
    ['calls ask directly', 'await tools.kitman.ask({ prompt: "Which?" })'],
    ['calls ask through a renamed variable', 'const { ask: put } = tools.kitman; await put({ prompt: "Which?" })'],
    ['calls ask by a computed name', 'await tools["kit" + "man"][["a", "sk"].join("")]({ prompt: "Which?" })'],
    ['calls submit_output, refused twice', 'await tools.kitman.submit_output({ output: {} })']
  ] as const)(
    'parks an OpenCode Step on its open Question while its script %s',
    ([, code]) =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, code)
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'parks an OpenCode Step whose `ask` is a call of its own',
    () =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
          transcripts: () => Effect.void,
          runAgent: inOpenCodeCall(directories.home, { name: 'kitman_ask', input: { prompt: 'Which?' } })
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live.each([
    ['is not open at two checks in a row', Effect.succeed({ settled: false, outputSubmitted: true })],
    ['cannot be read at every other check', Effect.fail(new TestFailure({ message: 'Kitman is away' }))]
  ] as const)(
    'leaves an OpenCode Step running its script while a Question %s',
    ([, between]) =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories
        let beats = 0
        let finished = false

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          parkCheckEvery: '20 millis',
          heartbeat: (): Effect.Effect<WorkUnitHeartbeatResult, TestFailure> =>
            ++beats % 2 === 0 && !finished
              ? between
              : Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (unit, worktree) =>
            runningScript(
              directories.home,
              'await tools.kitman.ask({ prompt: "Which?" })',
              '3 seconds'
            )(unit, worktree).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  finished = true
                })
              )
            )
        })(work('unused', openCodeBrief))

        expect(beats).toBeGreaterThan(4)
        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.live(
    'never ends an OpenCode Step at the stall limit while its script waits on an open Question',
    () =>
      Effect.gen(function* () {
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          stallAfter: '100 millis',
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, 'await tools.kitman.ask({ prompt: "Which?" })', '4 seconds')
        })(work('unused', openCodeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  it.effect(
    'gives a script the stall limit again from a Question answered between two stall checks',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories
        const beats: number[] = []
        let scriptRead = false

        const liveUntil = <E>(reached: Effect.Effect<boolean, E>) =>
          TestClock.withLive(
            Effect.gen(function* () {
              while (!(yield* reached)) yield* Effect.sleep('5 millis')
            })
          )

        const step = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          stallAfter: '3 seconds',
          parkCheckEvery: '4 seconds',
          // Open at the park check at 4 seconds only, so neither stall check around it, at 3 and 6 seconds, sees it.
          heartbeat: () =>
            Effect.map(Clock.currentTimeMillis, now => {
              beats.push(now)

              return { settled: false, questionOpen: now === 4000, outputSubmitted: true }
            }),
          transcripts: (_work, entries) =>
            Effect.sync(() => {
              scriptRead ||= entries.some(({ event }) => event.kind === 'tool_call')
            }),
          runAgent: runningScript(directories.home, 'await tools.kitman.ask({ prompt: "Which?" })', '7 seconds')
        })(work('unused', openCodeBrief)).pipe(Effect.forkChild)

        yield* liveUntil(fs.exists(`${directories.home}/.local/share/opencode/opencode.db`))
        yield* TestClock.adjust('2 seconds')
        yield* liveUntil(Effect.sync(() => scriptRead))

        for (const at of [3000, 4000, 6000]) {
          yield* TestClock.setTime(at)
          yield* liveUntil(Effect.sync(() => beats.includes(at)))
        }

        yield* TestClock.adjust('1 second')

        expect(yield* Fiber.join(step)).toEqual({ status: 'completed', tokens: 'none' })
        expect(beats.slice(0, 3)).toEqual([3000, 4000, 6000])
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 60_000 }
  )

  it.live(
    'ends a quiet OpenCode Step at the stall limit when no Question is open, though its script names ask',
    () =>
      Effect.gen(function* () {
        const { checkpoints } = yield* kitman
        const directories = yield* stepDirectories

        const outcome = yield* agentStepExecutor({
          ...directories,
          checkpoints,
          stallAfter: '1 second',
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: false }),
          transcripts: () => Effect.void,
          runAgent: runningScript(directories.home, '// tools.kitman.ask\nawait work("await tools.kitman.ask({})")')
        })(work('unused', openCodeBrief))

        expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
      }).pipe(Effect.scoped, Effect.provide(services)),
    { timeout: 15_000 }
  )

  describe.runIf(realOpenCode2)('on the installed OpenCode 2.x', () => {
    it.live(
      'offers Kitman’s tools through execute, and records the ask and submit_output its script completes',
      () =>
        Effect.gen(function* () {
          const directories = yield* stepDirectories
          const sent: TranscriptAppendEntry[] = []

          const { offered, called, run } = yield* openCodeRunning(
            'const { answer } = JSON.parse(await tools.kitman.ask({ prompt: "Which colour?" })); return await tools.kitman.submit_output({ output: { answer } })',
            { ask: { questionId: 'q1', answer: 'Blue' }, submit_output: { accepted: true } }
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            heartbeat: () => Effect.succeed(submitted),
            transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
            runAgent: (_work, worktree) =>
              Effect.gen(function* () {
                const ran = yield* run(directories.home, worktree)
                expect(ran).toMatchObject({ exitCode: 0 })

                return { status: 'finished' as const }
              }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          const events = sent.map(({ event }) => event)
          const names = events.flatMap(event => (event.kind === 'tool_call' ? [event.name] : []))

          expect(outcome).toMatchObject({ status: 'completed' })
          expect(offered).toContain('execute')
          expect(offered.filter(name => name.includes('kitman'))).toEqual([])
          expect(called).toEqual([
            expect.objectContaining({ name: 'ask', arguments: { prompt: 'Which colour?' } }),
            expect.objectContaining({ name: 'submit_output', arguments: { output: { answer: 'Blue' } } })
          ])
          expect(names).toEqual(['execute', 'kitman_ask', 'kitman_submit_output'])
          expect(events).toContainEqual({ kind: 'question', text: 'Which colour?' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )

    it.live(
      'parks a Step whose script waits in an ask it calls by a computed name',
      () =>
        Effect.gen(function* () {
          const { checkpoints } = yield* kitman
          const directories = yield* stepDirectories

          const { called, run } = yield* openCodeRunning(
            'const { kitman: k } = tools; return await k[["a", "sk"].join("")]({ prompt: "Which colour?" })',
            {}
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            checkpoints,
            parkCheckEvery: '200 millis',
            heartbeat: () => Effect.succeed({ settled: false, questionOpen: called.length > 0 }),
            transcripts: () => Effect.void,
            runAgent: (_work, worktree) =>
              Effect.as(run(directories.home, worktree), { status: 'finished' as const }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          expect(called).toHaveLength(1)
          expect(outcome).toMatchObject({ status: 'deferred' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )

    it.live.each([
      ['config', { config: { experimental: { full_codemode: true } } }],
      ['environment', { env: { OPENCODE_FLAGS: 'all,full_codemode' } }]
    ] as const)(
      'parks a Step whose script asks to run in the background, where the operator’s %s turns that on',
      ([, setup]) =>
        Effect.gen(function* () {
          const { checkpoints } = yield* kitman
          const directories = yield* stepDirectories

          const { called, run } = yield* openCodeRunning(
            'return await tools.kitman.ask({ prompt: "Which colour?" })',
            {},
            { ...setup, input: { background: true } }
          )

          const outcome = yield* agentStepExecutor({
            ...directories,
            checkpoints,
            parkCheckEvery: '200 millis',
            heartbeat: () => Effect.succeed({ settled: false, questionOpen: called.length > 0, outputSubmitted: true }),
            transcripts: () => Effect.void,
            runAgent: (_work, worktree) =>
              Effect.as(run(directories.home, worktree), { status: 'finished' as const }).pipe(Effect.orDie)
          })(work('unused', openCodeBrief))

          expect(called).toHaveLength(1)
          expect(outcome).toMatchObject({ status: 'deferred' })
        }).pipe(Effect.scoped, Effect.provide(services)),
      { timeout: 90_000 }
    )
  })

  const askAnswered = encodeJsonStringSync({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'Yes' }] }
  })

  it.live('keeps an agent running when the checkpoint before parking fails, and parks at the next check', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const saved: StepCheckpointValue[] = []
      const order: string[] = []

      const checkpoints: StepCheckpoints = {
        resume: () => Effect.undefined,
        save: (_work, checkpoint) =>
          order.includes('refused')
            ? Effect.sync(() => {
                saved.push(checkpoint)
                order.push('saved')
              })
            : Effect.andThen(
                Effect.sync(() => void order.push('refused')),
                Effect.fail(new TestFailure({ message: 'The API is restarting' }))
              ),
        sessionUpdated: () => Effect.never
      }

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        parkCheckEvery: '20 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen: true }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
            yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
            yield* fs.writeFileString(`${claudeProject(home, worktree)}/${session.id}.jsonl`, `${askCall}\n`)

            return yield* Effect.never
          }).pipe(Effect.onInterrupt(() => Effect.sync(() => void order.push('stopped'))))
      })(work(origin, { brief: { ...work(origin).brief, harness: 'claude' } }))

      expect(outcome).toEqual({ status: 'deferred', tokens: 'none' })
      expect(order).toEqual(['refused', 'saved', 'stopped'])
      expect(saved.at(-1)).toMatchObject({ ref: 'refs/kitman/checkpoints/run-1/attempt-1' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'gives an agent in `ask` a whole check for its answer before parking',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const { checkpoints } = yield* kitman

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          checkpoints,
          parkCheckEvery: '3 seconds',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const file = `${claudeProject(home, worktree)}/${session.id}.jsonl`
              yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
              yield* fs.writeFileString(file, `${askCall}\n`)
              yield* Effect.sleep('3500 millis')
              yield* fs.writeFileString(file, `${askCall}\n${askAnswered}\n`)
              yield* Effect.sleep('3500 millis')

              return { status: 'finished' as const }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: {
              stepAttemptId: 'attempt-1',
              harness: 'claude',
              prompt: 'Draft it',
              outputSchema: { type: 'object' }
            }
          })
        )

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(services)),
    15_000
  )

  it.live('keeps the checkpoint an attempt came back to when its next one is refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      const own: StepCheckpoints = { ...checkpoints, resume: () => Effect.succeed(saved.at(-1)) }

      const execute = (runAgent: AgentStepRun, kept: StepCheckpoints = own) => {
        let done = false

        return agentStepExecutor({
          rootDir,
          checkpoints: kept,
          heartbeat: () => Effect.succeed({ settled: done }),
          runAgent: (unit, worktree, session, steered, refused, launched) =>
            runAgent(unit, worktree, session, steered, refused, launched).pipe(
              Effect.tap(() => Effect.sync(() => (done = true)))
            )
        })(work(origin))
      }

      yield* execute((_work, worktree) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
          yield* sessionUpdate

          return { status: 'finished' as const }
        }).pipe(Effect.provide(services))
      )

      const recorded = saved.at(-1)?.revision
      const updates = yield* Queue.unbounded<void>()
      let refused = 0

      yield* execute(
        (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/MORE.md`, 'more\n')
            yield* Queue.offer(updates, undefined)
            yield* Effect.sync(() => refused).pipe(
              Effect.repeat({ until: count => count > 0, schedule: Schedule.spaced('20 millis') })
            )

            return { status: 'finished' as const }
          }).pipe(Effect.provide(services)),
        {
          ...own,
          save: () =>
            Effect.andThen(
              Effect.sync(() => void refused++),
              Effect.fail(new TestFailure({ message: 'The API is restarting' }))
            ),
          sessionUpdated: () => Queue.take(updates)
        }
      )

      const atOrigin = Effect.map(
        Effect.exit(runCommand('git', ['-C', origin, 'rev-parse', '--verify', '--quiet', ref])),
        exit => (Exit.isSuccess(exit) ? exit.value.trim() : undefined)
      )

      expect(yield* atOrigin).toBe(recorded)

      let held = false

      yield* execute((_work, worktree) =>
        Effect.map(fs.exists(`${worktree}/WORK.md`), exists => {
          held = exists

          return { status: 'finished' as const }
        })
      )

      expect(held).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('leaves an agent in `ask` running while Kitman has no open Question for it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const { checkpoints } = yield* kitman

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        checkpoints,
        parkCheckEvery: '10 millis',
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: () => Effect.void,
        runAgent: () => Effect.as(Effect.sleep('60 millis'), { status: 'finished' as const })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('deletes settled Runs’ checkpoint refs from the forge before Kitman forgets them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const forgotten: string[][] = []
      const repoBinding = work(origin).repoBinding

      yield* clearSettledCheckpoints(
        {
          settledCheckpoints: Effect.succeed([
            { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) },
            { stepAttemptId: 'scratch-attempt' }
          ]),
          forgetCheckpoints: ids => Effect.sync(() => void forgotten.push([...ids]))
        },
        runCheckouts(rootDir)
      )

      expect(forgotten).toEqual([['attempt-1', 'scratch-attempt']])
      expect(yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman'])).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  /** Each git transfer `run` starts: the purpose its env names, or else the one last asked for, and git's command. */
  const transfersOf = <A, E, R>(
    run: (asks: (purpose: ForgeAccessPurpose) => Effect.Effect<undefined>) => Effect.Effect<A, E, R>
  ) =>
    Effect.gen(function* () {
      const real = yield* ChildProcessSpawner.ChildProcessSpawner
      const transfers: string[] = []
      let asked: ForgeAccessPurpose | undefined

      yield* run(purpose =>
        Effect.sync(() => {
          asked = purpose

          return undefined
        })
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(command => {
            const transfer = Predicate.isTagged(command, 'StandardCommand')
              ? command.args.find(arg => arg === 'fetch' || arg === 'ls-remote' || arg === 'push')
              : undefined

            if (transfer !== undefined && Predicate.isTagged(command, 'StandardCommand')) {
              const named = ForgeAccessPurpose.literals.find(
                purpose => purpose === command.options.env?.['TEST_PURPOSE']
              )

              transfers.push(`${named ?? asked}: ${transfer}`)
            }

            return real.spawn(command)
          })
        )
      )

      return transfers
    })

  it.live('reads the forge with access to fetch, never with access to push, when it deletes a checkpoint ref', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const repoBinding = work(origin).repoBinding

      const transfers = yield* transfersOf(asks =>
        clearSettledCheckpoints(
          {
            settledCheckpoints: Effect.succeed([
              { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) }
            ]),
            forgetCheckpoints: () => Effect.void
          },
          runCheckouts(rootDir, (_binding, purpose) => asks(purpose))
        )
      )

      expect(transfers.slice(-2)).toEqual(['fetch: ls-remote', 'push: push'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reads the forge with access to fetch when the branch it pushes to has moved', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const theirs = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pusher-' })
      const ours = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pusher-' })
      const author = ['-c', 'user.name=Someone', '-c', 'user.email=someone@example.com']

      for (const clone of [theirs, ours]) yield* runCommand('git', ['clone', '--quiet', origin, clone])
      yield* runCommand('git', ['-C', theirs, ...author, 'commit', '--quiet', '--allow-empty', '-m', 'Their commit'])
      yield* runCommand('git', ['-C', theirs, 'push', '--quiet', 'origin', 'HEAD:refs/heads/fix/theirs'])
      yield* settleCheckout(ours)
      yield* fs.writeFileString(`${ours}/OURS.md`, 'ours\n')

      const transfers = yield* transfersOf(() =>
        pushWork(ours, 'fix/theirs', 'build', true, false, purpose => Effect.succeed({ TEST_PURPOSE: purpose }))
      )

      expect(transfers).toEqual(['push: push', 'fetch: fetch', 'push: push'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('deletes a checkpoint ref once the forge knows the token it is looked up with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const repoBinding = work(origin).repoBinding
      const { asked, layer } = yield* forgeRefusing(origin, 1, args => args.includes('ls-remote'))
      const forgotten: string[][] = []

      yield* clearSettledCheckpoints(
        {
          settledCheckpoints: Effect.succeed([
            { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) }
          ]),
          forgetCheckpoints: ids => Effect.sync(() => void forgotten.push([...ids]))
        },
        runCheckouts(rootDir, () => Effect.succeed(forgeCredential))
      ).pipe(Effect.provide(layer))

      expect(asked()).toBe(2)
      expect(forgotten).toEqual([['attempt-1']])
      expect(yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman'])).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('keeps a checkpoint once the forge knows the token it is pushed with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      const { asked, layer } = yield* forgeRefusing(origin, 1, args => args.some(arg => arg.endsWith(`:${ref}`)))

      yield* agentStepExecutor({
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: false }),
        forgeAccess: () => Effect.succeed(forgeCredential),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
            yield* sessionUpdate

            return { status: 'finished' as const }
          })
      })(work(origin)).pipe(Effect.provide(layer))

      expect(asked()).toBe(2)
      expect(saved[0]?.revision).toBe((yield* runCommand('git', ['-C', origin, 'rev-parse', ref])).trim())
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('takes back an unrecorded checkpoint when the forge first refuses the token it is deleted with', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      const updates = yield* Queue.unbounded<void>()
      const { asked, layer } = yield* forgeRefusing(origin, 1, args => args.includes('--delete'))
      let saves = 0

      yield* agentStepExecutor({
        rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
        checkpoints: {
          ...checkpoints,
          sessionUpdated: () => Queue.take(updates),
          save: () =>
            Effect.suspend(() => {
              saves += 1

              return Effect.fail(new LeaseFault({ message: 'Not held', code: 'stale_lease' }))
            })
        },
        heartbeat: () => Effect.succeed({ settled: false }),
        forgeAccess: () => Effect.succeed(forgeCredential),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
            yield* Queue.offer(updates, undefined)
            yield* Effect.sync(() => saves).pipe(
              Effect.repeat({ until: count => count > 0, schedule: Schedule.spaced('20 millis') })
            )

            return { status: 'finished' as const }
          })
      })(work(origin)).pipe(Effect.exit, Effect.provide(layer))

      expect(asked()).toBeGreaterThanOrEqual(2)
      expect(yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman'])).toBe('')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.effect('gives up a push after one round of tries while the forge keeps refusing its token', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-pusher-' })
      yield* runCommand('git', ['clone', '--quiet', origin, worktree])
      yield* settleCheckout(worktree)

      const { env } = gitRemote(
        {
          id: 'repo-1',
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          name: 'demo',
          defaultTargetBranch: 'main'
        },
        forgeCredential
      )

      const triesOf = <A>(
        push: Effect.Effect<A, Error, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem>
      ) =>
        Effect.gen(function* () {
          const transfers = yield* forgeRefusing(
            origin,
            Number.POSITIVE_INFINITY,
            args => args.includes('push') || args.includes('fetch')
          )

          const pushing = yield* Effect.forkChild(Effect.flip(push).pipe(Effect.provide(transfers.layer)))

          yield* TestClock.adjust('1 second').pipe(
            Effect.andThen(TestClock.withLive(Effect.sleep('20 millis'))),
            Effect.repeat({ until: () => pushing.pollUnsafe() !== undefined })
          )

          expect((yield* Fiber.join(pushing)).message).toContain('could not read Username')

          return transfers.asked()
        })

      const transferEnv = () => Effect.succeed(env)

      expect({
        own: yield* triesOf(pushWork(worktree, 'kitman/run/run-1', 'build', false, false, transferEnv)),
        shared: yield* triesOf(pushWork(worktree, 'fix/theirs', 'build', true, false, transferEnv)),
        replaced: yield* triesOf(replaceBranch(worktree, 'kitman/train', env))
      }).toEqual({ own: 5, shared: 5, replaced: 5 })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const sweepOneCheckpoint = (rejection: 'after another sweep deleted the ref' | 'outright') =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const real = yield* ChildProcessSpawner.ChildProcessSpawner

      const rejectDeletePush = ChildProcessSpawner.make(command => {
        if (
          Predicate.isTagged(command, 'StandardCommand') &&
          command.command === 'git' &&
          command.args.includes('push') &&
          command.args.includes('--delete')
        ) {
          const script =
            rejection === 'outright'
              ? "echo 'deletion denied' >&2; exit 1"
              : `git -C '${origin}' update-ref -d '${ref}' && echo 'reference does not exist' >&2; exit 1`

          return real.spawn(ChildProcess.make('sh', ['-c', script]))
        }

        return real.spawn(command)
      })

      const forgotten: string[][] = []
      const logged: { level: string; message: unknown }[] = []
      const repoBinding = work(origin).repoBinding

      yield* clearSettledCheckpoints(
        {
          settledCheckpoints: Effect.succeed([
            { stepAttemptId: 'attempt-1', ref, ...(repoBinding === undefined ? undefined : { repoBinding }) }
          ]),
          forgetCheckpoints: ids => Effect.sync(() => void forgotten.push([...ids]))
        },
        runCheckouts(rootDir)
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, rejectDeletePush),
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make(({ logLevel, message }) => void logged.push({ level: logLevel, message }))])
        )
      )

      return { forgotten, logged, left: yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman']) }
    }).pipe(Effect.scoped, Effect.provide(services))

  it.live('forgets a checkpoint quietly when another sweep deleted its ref first', () =>
    Effect.gen(function* () {
      const { forgotten, logged, left } = yield* sweepOneCheckpoint('after another sweep deleted the ref')

      expect(left).toBe('')
      expect(logged).toEqual([])
      expect(forgotten).toEqual([['attempt-1']])
    })
  )

  it.live('keeps a checkpoint and warns with the cause when the forge refuses to delete its ref', () =>
    Effect.gen(function* () {
      const { forgotten, logged, left } = yield* sweepOneCheckpoint('outright')

      expect(left).not.toBe('')
      expect(logged).toEqual([
        { level: 'Warn', message: ['runner_checkpoint_ref_kept', expect.stringContaining('deletion denied')] }
      ])
      expect(forgotten).toEqual([])
    })
  )
})
