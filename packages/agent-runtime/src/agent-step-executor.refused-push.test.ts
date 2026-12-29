import { describe, expect, it } from '@effect/vitest'
import type { AgentStepWorkUnit } from '@kitman/core'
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
import { runCommand } from './command'

const workflow = '.github/workflows/images.yml'

const checkpointRef = 'refs/kitman/checkpoints/run-1/attempt-1'

/** Refuses, as GitHub does, a push of commits new to it that change a workflow file, until `granted`. */
const guardedForge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const origin = yield* forge
  const hook = `${origin}/hooks/update`

  yield* fs.writeFileString(
    hook,
    `#!/bin/sh
[ -e "${origin}/granted" ] && exit 0
for commit in $(git rev-list "$3" --not --all 2>/dev/null); do
  file=$(git diff-tree -r -m --root --no-commit-id --name-only "$commit" -- .github/workflows | head -n 1)
  if [ -n "$file" ]; then
    printf 'refusing to allow a GitHub App to create or update workflow \\140%s\\140 without \\140workflows\\140 permission\\n' "$file" >&2
    exit 1
  fi
done
`
  )
  yield* fs.chmod(hook, 0o755)

  const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())
  yield* git('config', 'core.hooksPath', `${origin}/hooks`)

  return {
    origin,
    git,
    granted: fs.writeFileString(`${origin}/granted`, ''),
    branchHolds: (branch: string, path: string) => git('show', `${branch}:${path}`)
  }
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

describe('a push the forge refuses for a workflow file', () => {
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

      // What the Question tells a person to run.
      const elsewhere = yield* newRoot
      const git = (...args: string[]) => runCommand('git', ['-C', elsewhere, ...args])
      yield* runCommand('git', ['clone', '--quiet', github.origin, elsewhere])
      yield* git('fetch', '--quiet', 'origin', checkpointRef)
      yield* runCommand('sh', [
        '-c',
        'cd "$0" && git show FETCH_HEAD:kitman-work.bundle > kitman-work.bundle',
        elsewhere
      ])
      yield* git('fetch', '--quiet', 'kitman-work.bundle', checkpointRef)
      expect(yield* git('show', `${person.questions[0]?.commit}:${workflow}`)).toBe('on: push\n')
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
      const elsewhere = yield* newRoot

      const git = (...args: string[]) =>
        runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

      yield* runCommand('git', ['clone', '--quiet', github.origin, elsewhere])
      yield* git('fetch', '--quiet', 'origin', checkpointRef)
      yield* runCommand('sh', ['-c', 'cd "$0" && git show FETCH_HEAD:kitman-work.bundle > ../person.bundle', elsewhere])
      yield* git('fetch', '--quiet', '../person.bundle', checkpointRef)
      yield* git('checkout', '--quiet', '--detach', String(person.questions[0]?.commit))
      yield* fs.writeFileString(`${elsewhere}/added.md`, 'added\n')
      yield* git('add', 'added.md')
      yield* git('commit', '--quiet', '-m', 'Added by a person')
      const theirs = (yield* git('rev-parse', 'HEAD')).trim()
      yield* fs.writeFileString(`${github.origin}/granted`, '')
      yield* git('push', '--quiet', 'origin', 'HEAD:refs/heads/kitman/run/run-1')
      yield* fs.remove(`${github.origin}/granted`)

      expect(yield* resumed()).toMatchObject({ status: 'completed', revision: theirs })
      expect(person.questions).toHaveLength(1)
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
      yield* github.granted
      yield* committed(github.origin, 'fix/theirs', { 'theirs.md': 'theirs\n' })
      const from = yield* github.git('rev-parse', 'fix/theirs')
      yield* committed(github.origin, 'main', { 'main.md': 'main\n' })
      const target = yield* github.git('rev-parse', 'main')
      yield* fs.remove(`${github.origin}/granted`)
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
