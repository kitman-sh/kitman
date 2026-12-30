import { describe, expect, it } from '@effect/vitest'
import type { AgentStepWorkUnit } from '@kitman/core'
import * as ByteSize from 'effect/ByteSize'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { AgentStepRun, AskAboutRefusedPush } from './agent-step-executor'
import {
  agentStepExecutor,
  committed,
  forge,
  kitman,
  services,
  submitted,
  work
} from './agent-step-executor.test-support'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'
import { fetchedByAPerson, refusesWorkflows, workflow } from './guarded-forge.test-support'
import { bundled } from './refused-push'
import { TestFailure } from '@kitman/core/test-failure'

const checkpointRef = 'refs/kitman/checkpoints/run-1/attempt-1'

const guardedForge = Effect.gen(function* () {
  const origin = yield* forge
  const github = yield* refusesWorkflows(origin)

  return { ...github, origin, branchHolds: (branch: string, path: string) => github.git('show', `${branch}:${path}`) }
})

/** A person's side: what was asked of them, and Kitman's record of the Step's checkpoints under any attempt. */
const asked = Effect.gen(function* () {
  const { checkpoints, saved, sessionUpdate } = yield* kitman
  const questions: Parameters<AskAboutRefusedPush>[1][] = []

  return {
    questions,
    saved,
    sessionUpdate,
    input: {
      checkpoints: { ...checkpoints, resume: () => Effect.succeed(saved.at(-1)) },
      askAboutRefusedPush: (_work: AgentStepWorkUnit, refused: Parameters<AskAboutRefusedPush>[1]) =>
        Effect.sync(() => void questions.push(refused))
    }
  }
})

const writesWorkflow = (worktree: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(`${worktree}/.github/workflows`, { recursive: true })
    yield* fs.writeFileString(`${worktree}/${workflow}`, 'on: push\n')
  }).pipe(Effect.provide(services))

const finishes: AgentStepRun = (_work, worktree) => Effect.as(writesWorkflow(worktree), { status: 'finished' as const })

const noAgent: AgentStepRun = () => Effect.die('an agent was started')

const newRoot = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'kitman-step-root-' }))

describe.concurrent('a push the forge refuses for a workflow file', () => {
  it.live('asks once while the agent works, and keeps each checkpoint for another Runner', () =>
    Effect.gen(function* () {
      const { origin } = yield* guardedForge
      const person = yield* asked
      const fs = yield* FileSystem.FileSystem

      const lost = yield* agentStepExecutor({
        rootDir: yield* newRoot,
        heartbeat: () => Effect.succeed({ settled: false }),
        ...person.input,
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* writesWorkflow(worktree)
            yield* person.sessionUpdate
            yield* fs.writeFileString(`${worktree}/notes.md`, 'second checkpoint\n')
            yield* person.sessionUpdate

            return { status: 'failed' as const, summary: 'The Runner went away' }
          })
      })(work(origin))

      expect(lost.status).toBe('failed')
      expect(person.questions).toEqual([{ file: workflow, missing: 'workflows permission' }])

      const found: string[] = []

      yield* agentStepExecutor({
        rootDir: yield* newRoot,
        heartbeat: () => Effect.succeed({ settled: true }),
        ...person.input,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            found.push(
              String(session.workspaceRestored),
              yield* fs.readFileString(`${worktree}/${workflow}`),
              yield* fs.readFileString(`${worktree}/notes.md`)
            )

            return { status: 'finished' as const }
          })
      })(work(origin, { id: 'attempt-2', attempt: 2 }))

      expect(found).toEqual(['true', 'on: push\n', 'second checkpoint\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('asks about the last checkpoint of a failed attempt, and says why it failed and where its work is', () =>
    Effect.gen(function* () {
      const { origin } = yield* guardedForge
      const person = yield* asked

      const outcome = yield* agentStepExecutor({
        rootDir: yield* newRoot,
        heartbeat: () => Effect.succeed({ settled: false }),
        ...person.input,
        runAgent: (_work, worktree) =>
          Effect.as(writesWorkflow(worktree), { status: 'failed' as const, summary: 'The agent gave up' })
      })(work(origin))

      expect(person.questions).toEqual([{ file: workflow, missing: 'workflows permission' }])
      expect(outcome).toMatchObject({ status: 'failed' })

      for (const said of ['The agent gave up', workflow, 'workflows permission', checkpointRef])
        expect(outcome).toHaveProperty('failureSummary', expect.stringContaining(said))
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'says where the finished work is when Kitman could not record it',
    () =>
      Effect.gen(function* () {
        const { origin, git } = yield* guardedForge
        const person = yield* asked

        const outcome = yield* agentStepExecutor({
          rootDir: yield* newRoot,
          heartbeat: () => Effect.succeed(submitted),
          ...person.input,
          checkpoints: {
            ...person.input.checkpoints,
            save: () => Effect.fail(new TestFailure({ message: 'Kitman is away' }))
          },
          runAgent: finishes
        })(work(origin))

        expect(person.questions).toEqual([])
        expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining(checkpointRef) })
        expect(yield* git('rev-parse', '--verify', checkpointRef)).toMatch(/^[0-9a-f]{40}$/)
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000
  )

  it.live('leaves the history the work began from out of a bundle too large with it', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      yield* committed(origin, 'release', { 'release.md': 'release\n' })
      const fs = yield* FileSystem.FileSystem
      const worktree = `${yield* newRoot}/worktree`

      const git = (...args: string[]) =>
        Effect.map(
          runCommand('git', ['-C', worktree, '-c', 'user.name=Kitman', '-c', 'user.email=k@example.test', ...args]),
          out => out.trim()
        )

      yield* runCommand('git', ['clone', '--quiet', '--branch', 'release', origin, worktree])
      yield* settleCheckout(worktree)
      yield* fs.writeFileString(`${worktree}/work.md`, 'work\n')
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'work')

      const work = {
        ref: checkpointRef,
        revision: yield* git('rev-parse', 'HEAD'),
        since: 'origin/main',
        base: 'origin/release'
      }

      /** The commits a clone must have to read the bundle. */
      const buildsOn = (checkpoint: string) =>
        Effect.map(
          runCommand('sh', [
            '-c',
            `cd "$0" && git show ${checkpoint}:kitman-work.bundle > ../read.bundle && sed -n 's/^-\\([0-9a-f]*\\).*/\\1/p;/^$/q' ../read.bundle`,
            worktree
          ]),
          out => out.trim()
        )

      expect(yield* buildsOn(yield* bundled(worktree, work))).toBe(yield* git('rev-parse', 'origin/main'))
      expect(yield* buildsOn(yield* bundled(worktree, work, ByteSize.zero))).toBe(
        yield* git('rev-parse', 'origin/release')
      )
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  const held = Effect.gen(function* () {
    const github = yield* guardedForge
    const person = yield* asked

    const execute = (runAgent: AgentStepRun, overrides: Partial<AgentStepWorkUnit> = {}) =>
      Effect.flatMap(newRoot, rootDir =>
        agentStepExecutor({ rootDir, heartbeat: () => Effect.succeed(submitted), ...person.input, runAgent })(
          work(github.origin, overrides)
        )
      )

    const outcome = yield* execute(finishes)

    return {
      github,
      person,
      outcome,
      execute,
      resumed: (overrides: Partial<AgentStepWorkUnit> = {}) => execute(noAgent, { finishedWork: true, ...overrides })
    }
  })

  it.live('parks the finished work and asks, naming the file, the permission and the commit', () =>
    Effect.gen(function* () {
      const { github, person, outcome } = yield* held

      expect(outcome).toEqual({ status: 'deferred' })
      expect(person.questions).toEqual([
        { file: workflow, missing: 'workflows permission', commit: expect.stringMatching(/^[0-9a-f]{40}$/) }
      ])

      const { git } = yield* fetchedByAPerson(github.origin, checkpointRef)
      expect(yield* git('show', `${person.questions[0]?.commit}:${workflow}`)).toBe('on: push')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('pushes the held work from another Runner once the permission is granted, starting no agent', () =>
    Effect.gen(function* () {
      const { github, person, resumed } = yield* held
      yield* github.granted

      const outcome = yield* resumed()

      expect(outcome).toMatchObject({
        status: 'completed',
        revision: person.questions[0]?.commit,
        boundary: { changedPaths: [workflow] }
      })
      expect(yield* github.branchHolds('kitman/run/run-1', workflow)).toBe('on: push')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('finds the commit a person pushed, and keeps what they added after it', () =>
    Effect.gen(function* () {
      const { github, person, resumed } = yield* held
      const fs = yield* FileSystem.FileSystem
      const { clone, git } = yield* fetchedByAPerson(github.origin, checkpointRef)
      yield* git('checkout', '--quiet', '--detach', String(person.questions[0]?.commit))
      yield* fs.writeFileString(`${clone}/added.md`, 'added\n')
      yield* git('add', 'added.md')
      yield* git('commit', '--quiet', '-m', 'Added by a person')
      const theirs = yield* git('rev-parse', 'HEAD')
      yield* github.asAPerson(git('push', '--quiet', 'origin', 'HEAD:refs/heads/kitman/run/run-1'))

      expect(yield* resumed()).toMatchObject({ status: 'completed', revision: theirs })
      expect(person.questions).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  /** Someone pushes `files` to the Run's branch, on `main` rather than on the held commit. */
  const pushedInstead = (github: Effect.Success<typeof guardedForge>, files: Readonly<Record<string, string>>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { clone, git } = yield* fetchedByAPerson(github.origin, checkpointRef)
      yield* git('checkout', '--quiet', '--detach', 'origin/main')
      yield* fs.makeDirectory(`${clone}/.github/workflows`, { recursive: true })

      for (const [path, content] of Object.entries(files)) yield* fs.writeFileString(`${clone}/${path}`, content)
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'Pushed by a person instead')
      yield* github.asAPerson(git('push', '--quiet', 'origin', 'HEAD:refs/heads/kitman/run/run-1'))

      return yield* git('rev-parse', 'HEAD')
    })

  it.live('merges the held work with another version a person pushed, and never replaces theirs', () =>
    Effect.gen(function* () {
      const { github, person, resumed } = yield* held
      const theirs = yield* pushedInstead(github, { [workflow]: 'on: push\n', 'added.md': 'added\n' })
      yield* github.granted

      expect(yield* resumed()).toMatchObject({ status: 'completed' })
      expect(person.questions).toHaveLength(1)
      yield* github.git('merge-base', '--is-ancestor', theirs, 'kitman/run/run-1')
      yield* github.git('merge-base', '--is-ancestor', String(person.questions[0]?.commit), 'kitman/run/run-1')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('asks again, leaving the branch as it is, when what a person pushed conflicts with the held work', () =>
    Effect.gen(function* () {
      const { github, person, resumed } = yield* held
      const theirs = yield* pushedInstead(github, { [workflow]: 'on: pull_request\n' })
      yield* github.granted

      expect(yield* resumed()).toEqual({ status: 'deferred' })
      expect(person.questions).toHaveLength(2)
      expect(person.questions[1]).toEqual(person.questions[0])
      expect(yield* github.git('rev-parse', 'kitman/run/run-1')).toBe(theirs)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('starts the push again, not the work, after a failure other than a refusal', () =>
    Effect.gen(function* () {
      const { github, resumed } = yield* held
      yield* github.git('update-ref', '-d', checkpointRef)

      expect(yield* resumed()).toMatchObject({
        status: 'failed',
        restart: { reason: 'forge_unreachable' },
        harnessStarted: false,
        failureSummary: expect.stringContaining(checkpointRef)
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('asks again, with the work still held, when the forge still refuses it', () =>
    Effect.gen(function* () {
      const { person, resumed } = yield* held

      expect(yield* resumed()).toEqual({ status: 'deferred' })
      expect(person.questions).toHaveLength(2)
      expect(person.questions[1]).toEqual(person.questions[0])
      expect(yield* resumed({ id: 'attempt-2', attempt: 2 })).toEqual({ status: 'deferred' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('takes a refusal on a branch the Run took over for what it is, not for a moved branch', () =>
    Effect.gen(function* () {
      const { origin } = yield* guardedForge
      const person = yield* asked
      yield* committed(origin, 'fix/theirs', { 'theirs.md': 'theirs\n' })

      const outcome = yield* agentStepExecutor({
        rootDir: yield* newRoot,
        heartbeat: () => Effect.succeed(submitted),
        ...person.input,
        runAgent: finishes
      })(
        work(origin, { branch: 'fix/theirs', baseRevision: 'origin/fix/theirs', runBaseRevision: 'origin/fix/theirs' })
      )

      expect(outcome).toEqual({ status: 'deferred' })
      expect(person.questions).toHaveLength(1)
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('reports a held base sync as it would have when it merged', () =>
    Effect.gen(function* () {
      const github = yield* guardedForge
      const person = yield* asked
      const fs = yield* FileSystem.FileSystem
      yield* committed(github.origin, 'fix/theirs', { 'theirs.md': 'theirs\n' })
      const from = yield* github.git('rev-parse', 'fix/theirs')
      yield* committed(github.origin, 'main', { 'main.md': 'main\n' })
      const target = yield* github.git('rev-parse', 'main')
      // GitHub also refuses a merge that brings a workflow file to the branch.
      yield* fs.writeFileString(
        `${github.origin}/hooks/update`,
        `#!/bin/sh
[ -e "${github.origin}/granted" ] && exit 0
case "$1" in refs/heads/*) printf 'refusing to allow a GitHub App to create or update workflow \\140%s\\140 without \\140workflows\\140 permission\\n' '${workflow}' >&2; exit 1;; esac
`
      )

      const sync = {
        branch: 'fix/theirs',
        baseRevision: 'origin/fix/theirs',
        runBaseRevision: 'origin/fix/theirs',
        mergeTarget: 'main'
      }

      const execute = (overrides: Partial<AgentStepWorkUnit>) =>
        Effect.flatMap(newRoot, rootDir =>
          agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed({ settled: false }),
            ...person.input,
            runAgent: noAgent
          })(work(github.origin, { ...sync, ...overrides }))
        )

      expect(yield* execute({})).toEqual({ status: 'deferred' })
      yield* github.granted

      expect(yield* execute({ finishedWork: true })).toMatchObject({
        status: 'completed',
        revision: person.questions[0]?.commit,
        syncedTarget: target,
        cleanSync: 'merged',
        catchUp: { from }
      })
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})
