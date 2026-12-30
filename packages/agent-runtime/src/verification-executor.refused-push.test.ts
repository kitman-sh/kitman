import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { VerificationWorkUnit } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { checkedOrigin, checkedWork, checkedWorkId, declaringCommands } from './checked-origin.test-support'
import { fetchedByAPerson, refusesWorkflows, workflow } from './guarded-forge.test-support'
import { verificationExecutor, type HoldRefusedPush } from './verification-executor'

const checkpointRef = `refs/kitman/checkpoints/run-1/${checkedWorkId}`

const runBranch = 'kitman/run/run-1'

const trainBranch = 'kitman/train/main'

const newDirectory = Effect.flatMap(FileSystem.FileSystem, fs =>
  fs.makeTempDirectoryScoped({ prefix: 'kitman-refused-verification-' })
)

/** An origin that refuses workflow files, whose command `regenerate` changes one and notes each time it ran. */
const guarded = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const notes = `${yield* newDirectory}/ran`

  const commands = declaringCommands({
    regenerate: `echo ran >> ${notes} && mkdir -p .github/workflows && echo 'on: push' > ${workflow} && echo regenerated`
  })

  const origin = yield* checkedOrigin({ main: commands, feature: { [workflow]: 'on: pull_request\n' } })
  const github = yield* refusesWorkflows(origin.url)
  const asked: Parameters<HoldRefusedPush>[1][] = []

  const execute = (step: Partial<VerificationWorkUnit>, holds = true) =>
    Effect.flatMap(newDirectory, rootDir =>
      verificationExecutor({
        rootDir,
        known: () => Effect.die('no checks to look up'),
        commandPushRetryWait: '20 millis',
        ...(holds ? { holdRefusedPush: (_work, held) => Effect.sync(() => void asked.push(held)) } : undefined)
      })({ ...checkedWork(origin, []), ...step })
    )

  /** Runs the Step again as Kitman offers it once the last Question is answered, on another Runner. */
  const resumed = (step: Partial<VerificationWorkUnit>) =>
    Effect.suspend(() => {
      const last = asked.at(-1)

      return last === undefined
        ? Effect.die('nothing was held')
        : execute({ ...step, heldWork: { ref: last.ref, revision: last.revision, evidence: last.evidence } })
    })

  return {
    origin,
    github,
    asked,
    execute,
    resumed,
    timesRun: Effect.map(fs.readFileString(notes), ran => ran.trim().split('\n').length)
  }
})

describe('a command whose push the forge refuses for a workflow file', () => {
  const command = {
    stepKey: 'regenerate',
    revision: 'origin/main',
    command: { run: 'regenerate', branch: runBranch, runBase: 'origin/main' }
  } satisfies Partial<VerificationWorkUnit>

  const held = Effect.gen(function* () {
    const forge = yield* guarded
    const outcome = yield* forge.execute(command)

    return { ...forge, outcome }
  })

  it.live('holds what it changed and asks, naming the file, the permission and the commit', () =>
    Effect.gen(function* () {
      const { origin, asked, outcome } = yield* held

      expect(outcome).toEqual({ status: 'deferred' })
      expect(asked).toEqual([
        {
          file: workflow,
          missing: 'workflows permission',
          ref: checkpointRef,
          revision: expect.stringMatching(/^[0-9a-f]{40}$/),
          commit: expect.stringMatching(/^[0-9a-f]{40}$/),
          evidence: expect.objectContaining({
            commanded: expect.objectContaining({ status: 'exited', exitCode: 0, lastLine: 'regenerated' })
          })
        }
      ])

      const { git } = yield* fetchedByAPerson(origin.url, checkpointRef)
      expect(yield* git('show', `${asked[0]?.commit}:${workflow}`)).toBe('on: push')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('pushes the held commit once the permission is granted, and does not run again', () =>
    Effect.gen(function* () {
      const { github, asked, resumed, timesRun } = yield* held
      yield* github.granted

      expect(yield* resumed(command)).toMatchObject({
        status: 'completed',
        evidence: { ...asked[0]?.evidence, pushed: asked[0]?.commit, boundary: { changedPaths: [workflow] } }
      })
      expect(yield* github.git('rev-parse', runBranch)).toBe(asked[0]?.commit)
      expect(yield* timesRun).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('finds the commit a person pushed, and keeps what they added after it', () =>
    Effect.gen(function* () {
      const { origin, github, asked, resumed, timesRun } = yield* held
      const fs = yield* FileSystem.FileSystem
      const { clone, git } = yield* fetchedByAPerson(origin.url, checkpointRef)
      yield* git('checkout', '--quiet', '--detach', String(asked[0]?.commit))
      yield* fs.writeFileString(`${clone}/added.md`, 'added\n')
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'Added by a person')
      yield* github.asAPerson(git('push', '--quiet', 'origin', `HEAD:refs/heads/${runBranch}`))
      const theirs = yield* git('rev-parse', 'HEAD')

      expect(yield* resumed(command)).toMatchObject({ status: 'completed', evidence: { pushed: theirs } })
      expect(yield* github.git('rev-parse', runBranch)).toBe(theirs)
      expect(asked).toHaveLength(1)
      expect(yield* timesRun).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('says where the held commit is when what a person pushed conflicts with it', () =>
    Effect.gen(function* () {
      const { origin, github, resumed } = yield* held
      const fs = yield* FileSystem.FileSystem
      const { clone, git } = yield* fetchedByAPerson(origin.url, checkpointRef)
      yield* git('checkout', '--quiet', '--detach', 'origin/main')
      yield* fs.makeDirectory(`${clone}/.github/workflows`, { recursive: true })
      yield* fs.writeFileString(`${clone}/${workflow}`, 'on: pull_request\n')
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'Pushed by a person instead')
      yield* github.asAPerson(git('push', '--quiet', 'origin', `HEAD:refs/heads/${runBranch}`))
      const outcome = yield* resumed(command)

      expect(outcome).toMatchObject({
        status: 'failed',
        failureClass: 'BranchConflict',
        failureSummary: expect.stringContaining(`kept as a git bundle at ${checkpointRef}`)
      })
      expect(outcome).toHaveProperty('failureSummary', expect.not.stringContaining('cannot be fetched'))
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('asks again, with the same commit held, when the forge still refuses it', () =>
    Effect.gen(function* () {
      const { asked, resumed, timesRun } = yield* held

      expect(yield* resumed(command)).toEqual({ status: 'deferred' })
      expect(asked).toHaveLength(2)
      expect(asked[1]?.commit).toBe(asked[0]?.commit)
      expect(yield* timesRun).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails saying why where the Runner cannot ask', () =>
    Effect.gen(function* () {
      const { execute } = yield* guarded
      const outcome = yield* execute(command, false)

      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining(workflow) })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('a train whose push the forge refuses for a workflow file', () => {
  const held = Effect.gen(function* () {
    const forge = yield* guarded

    const train = {
      stepKey: 'build-train',
      resourceClass: 'io',
      revision: 'origin/main',
      train: { branch: trainBranch, target: 'main', heads: [forge.origin.feature, forge.origin.other] }
    } satisfies Partial<VerificationWorkUnit>

    const outcome = yield* forge.execute(train)

    return { ...forge, train, outcome }
  })

  it.live('holds the train it built and asks, and pushes that train once the permission is granted', () =>
    Effect.gen(function* () {
      const { origin, github, asked, resumed, train, outcome } = yield* held

      expect(outcome).toEqual({ status: 'deferred' })
      expect(asked).toHaveLength(1)
      const [built] = asked
      expect(built).toMatchObject({
        file: workflow,
        missing: 'workflows permission',
        ref: checkpointRef,
        evidence: {
          train: {
            target: origin.main,
            revision: built?.commit,
            cars: [{ head: origin.feature }, { head: origin.other }],
            left: []
          }
        }
      })

      yield* github.granted
      expect(yield* resumed(train)).toEqual({ status: 'completed', evidence: built?.evidence })
      expect(yield* github.git('rev-parse', trainBranch)).toBe(built?.commit)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('goes on from the train a person pushed', () =>
    Effect.gen(function* () {
      const { origin, github, asked, resumed, train } = yield* held
      const { git } = yield* fetchedByAPerson(origin.url, checkpointRef)
      yield* github.asAPerson(
        git('push', '--quiet', '--force', 'origin', `${asked[0]?.commit}:refs/heads/${trainBranch}`)
      )

      expect(yield* resumed(train)).toEqual({ status: 'completed', evidence: asked[0]?.evidence })
      expect(asked).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
