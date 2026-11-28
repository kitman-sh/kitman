import { type RunnerSignal, RunSettled, UpdateAvailable } from '@kitman/live/rpc/runner'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as BunServices from '@effect/platform-bun/BunServices'
import type { AgentStepWorkUnit, RunFileRecord, TranscriptAppendEntry, WorkUnitHeartbeatResult } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { describe, expect, it } from '@effect/vitest'
import { TestFailure } from '@kitman/core/test-failure'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type { PlatformError } from 'effect/PlatformError'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Logger from 'effect/Logger'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import { DatabaseSync } from 'node:sqlite'
import {
  type AgentStepRun,
  agentStepExecutor as stepExecutorOf,
  clearSettledCheckpoints,
  gitRemote,
  listenForSignals,
  repositoryClone,
  rpcStepCheckpoints,
  runCheckouts,
  type StepCheckpoints,
  type StepCheckpointValue,
  type StepSession
} from './agent-step-executor'
import { runCommand } from './command'
import { repositoryUrl } from './repo-materializer'
import { makeReplicaSignals, type HarnessSpend } from './runner-replica'
import { gunzipSync, gzipSync } from 'node:zlib'

/** Each fake agent here starts its Harness first, unless a test runs the executor through `stepExecutorOf` itself. */
const agentStepExecutor = (input: Parameters<typeof stepExecutorOf>[0]) =>
  stepExecutorOf({
    ...input,
    runAgent: (unit, worktree, session, steered, refused, launched) =>
      Effect.andThen(launched, input.runAgent(unit, worktree, session, steered, refused, launched))
  })

/** A bare origin repository with one commit on `main`, standing in for the forge. */
const forge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const seed = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-seed-' })
  const origin = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-step-origin-' })
  const git = (...args: string[]) => runCommand('git', ['-C', seed, ...args])

  yield* git('init', '--initial-branch', 'main')
  yield* fs.writeFileString(`${seed}/README.md`, 'hello\n')
  yield* git('add', 'README.md')
  yield* git('-c', 'user.name=Kitman', '-c', 'user.email=kitman@example.test', 'commit', '-m', 'init')
  yield* runCommand('git', ['clone', '--bare', seed, origin])

  return origin
})

const work = (origin: string, overrides: Partial<AgentStepWorkUnit> = {}): AgentStepWorkUnit => ({
  kind: 'agent_step',
  id: 'attempt-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'draft',
  attempt: 1,
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } },
  stepCredential: 'credential',
  checkout: 'write',
  repoBinding: {
    id: 'repo-1',
    provider: 'github',
    host: 'github.com',
    owner: 'kitman',
    name: 'demo',
    repositoryUrl: origin,
    defaultTargetBranch: 'main'
  },
  branch: 'kitman/run/run-1',
  ...overrides
})

const submitted: WorkUnitHeartbeatResult = { settled: false, outputSubmitted: true }

class LeaseFault extends Data.TaggedError('LeaseFault')<{ readonly message: string; readonly code: string }> {}

const askCall = encodeJsonStringSync({
  type: 'assistant',
  message: {
    content: [{ type: 'tool_use', id: 'call-1', name: 'mcp__kitman__ask', input: { prompt: 'Which one?' } }]
  }
})

describe('agentStepExecutor', () => {
  it.effect('pushes a write Step to the Run branch, and a later Step on another Runner starts from it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const firstRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-a-' })
      const secondRoot = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-b-' })
      const seen: string[] = []

      const first = yield* agentStepExecutor({
        rootDir: firstRoot,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      expect(first).toMatchObject({ status: 'completed', revision: expect.stringMatching(/^[a-f0-9]{40}$/) })

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')
      const pushed = yield* runCommand('git', ['-C', origin, 'rev-parse', 'refs/heads/kitman/run/run-1'])

      expect(pushed.trim()).toBe(first.revision)

      const second = yield* agentStepExecutor({
        rootDir: secondRoot,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          fs.readFileString(`${worktree}/PLAN.md`).pipe(
            Effect.tap(plan => Effect.sync(() => seen.push(plan))),
            Effect.as({ status: 'finished' as const })
          )
      })(work(origin, { id: 'attempt-2', stepKey: 'review', checkout: 'read', baseRevision: first.revision }))

      expect(second).toEqual({ status: 'settled' })
      expect(seen).toEqual(['the plan\n'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('leaves out the empty files srt leaves at the worktree root for its masks', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-srt-' })

      const result = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.all([
            fs.writeFileString(`${worktree}/.bashrc`, ''),
            fs.writeFileString(`${worktree}/.idea`, ''),
            fs.writeFileString(`${worktree}/.mcp.json`, '{"servers":{}}\n'),
            fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n')
          ]).pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      if (result.status !== 'completed' || result.revision === undefined) return yield* Effect.die('no revision')
      const files = yield* runCommand('git', ['-C', origin, 'ls-tree', '--name-only', result.revision])

      expect(files.trim().split('\n').sort()).toEqual(['.mcp.json', 'PLAN.md', 'README.md'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("merges someone's commits pushed meanwhile into a branch the Run took over, never force-pushing it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())

      yield* git('update-ref', 'refs/heads/fix/theirs', 'refs/heads/main')

      const taken = (id: string) =>
        work(origin, {
          id,
          branch: 'fix/theirs',
          baseRevision: 'origin/fix/theirs',
          runBaseRevision: 'origin/fix/theirs'
        })

      const fastForward = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/FIX.md`, 'fixed\n').pipe(Effect.as({ status: 'finished' as const }))
      })(taken('attempt-1'))

      expect(fastForward).toMatchObject({ status: 'completed' })

      /** Someone's commit on the branch, writing `file` as `text`. */
      const theirCommit = (file: string, text: string) =>
        Effect.gen(function* () {
          const blob = yield* Effect.map(
            runCommand('sh', ['-c', `printf '%s' '${text}' | git -C '${origin}' hash-object -w --stdin`]),
            out => out.trim()
          )

          const index = { GIT_INDEX_FILE: `${rootDir}/their-index` }
          const indexed = (...args: string[]) => runCommand('git', ['-C', origin, ...args], { env: index })

          yield* indexed('read-tree', 'refs/heads/fix/theirs')
          yield* indexed('update-index', '--add', '--cacheinfo', `100644,${blob},${file}`)

          const tree = (yield* indexed('write-tree')).trim()

          return yield* git(
            '-c',
            'user.name=Someone',
            '-c',
            'user.email=someone@example.com',
            'commit-tree',
            '-p',
            'refs/heads/fix/theirs',
            '-m',
            'Their commit',
            tree
          )
        })

      const theirs = yield* theirCommit('THEIRS.md', 'theirs\n')

      const raced = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.andThen(
            git('update-ref', 'refs/heads/fix/theirs', theirs).pipe(Effect.provide(BunServices.layer)),
            fs.writeFileString(`${worktree}/MORE.md`, 'more\n').pipe(Effect.as({ status: 'finished' as const }))
          )
      })(taken('attempt-2'))

      expect(raced).toMatchObject({ status: 'completed' })
      expect(
        Exit.isSuccess(yield* Effect.exit(git('merge-base', '--is-ancestor', theirs, 'refs/heads/fix/theirs')))
      ).toBe(true)
      expect(yield* git('show', 'refs/heads/fix/theirs:MORE.md')).toBe('more')

      const conflicting = yield* theirCommit('FIX.md', 'their fix\n')

      const conflicted = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.andThen(
            git('update-ref', 'refs/heads/fix/theirs', conflicting).pipe(Effect.provide(BunServices.layer)),
            fs.writeFileString(`${worktree}/FIX.md`, 'our fix\n').pipe(Effect.as({ status: 'finished' as const }))
          )
      })(taken('attempt-3')).pipe(Effect.exit)

      expect(Exit.isFailure(conflicted)).toBe(true)
      expect(yield* git('rev-parse', 'refs/heads/fix/theirs')).toBe(conflicting)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('pushes a finished Step again when its push fails, rather than lose its work', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const hook = `${origin}/hooks/pre-receive`

      yield* fs.writeFileString(hook, '#!/bin/sh\n[ -e failed-once ] && exit 0\ntouch failed-once\nexit 1\n')
      yield* fs.chmod(hook, 0o755)

      const result = yield* agentStepExecutor({
        rootDir: root,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      expect(result).toMatchObject({ status: 'completed' })
      expect(yield* fs.exists(`${origin}/failed-once`)).toBe(true)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('starts a later Step from a commit its replica already holds when the forge cannot be reached', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const seen: string[] = []

      const first = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')

      // The forge is gone: only a fetch would notice.
      yield* fs.rename(origin, `${origin}-away`)

      const second = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          fs.readFileString(`${worktree}/PLAN.md`).pipe(
            Effect.tap(plan => Effect.sync(() => seen.push(plan))),
            Effect.as({ status: 'finished' as const })
          )
      })(work(origin, { id: 'attempt-2', stepKey: 'review', checkout: 'read', baseRevision: first.revision })).pipe(
        Effect.ensuring(Effect.ignore(fs.rename(`${origin}-away`, origin)))
      )

      expect(second).toEqual({ status: 'settled' })
      expect(seen).toEqual(['the plan\n'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fetches origin before a Step whose base it holds, so the branch it merges in is the forge head', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const seen: string[] = []
      const git = (...args: string[]) => Effect.map(runCommand('git', ['-C', origin, ...args]), out => out.trim())

      const first = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          fs.writeFileString(`${worktree}/PLAN.md`, 'the plan\n').pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin))

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')

      // main moves on at the forge after the first Step.
      const tree = yield* git('rev-parse', 'main^{tree}')

      const next = yield* git(
        '-c',
        'user.name=Kitman',
        '-c',
        'user.email=kitman@example.test',
        'commit-tree',
        tree,
        '-p',
        'main',
        '-m',
        'next'
      )

      yield* git('update-ref', 'refs/heads/main', next)

      yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          runCommand('git', ['-C', worktree, 'rev-parse', 'origin/main']).pipe(
            Effect.tap(head => Effect.sync(() => seen.push(head.trim()))),
            Effect.as({ status: 'finished' as const }),
            Effect.provide(BunServices.layer),
            Effect.orDie
          )
      })(work(origin, { id: 'attempt-2', stepKey: 'sync:1', checkout: 'read', baseRevision: first.revision }))

      expect(seen).toEqual([next])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('a merge Step', () => {
    /** A Run branch that changed README.md, and a `main` at the forge that has changed it since, as `target`. */
    const movedOn = (target: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const origin = yield* forge
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

        const built = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs.writeFileString(`${worktree}/README.md`, 'build\n').pipe(Effect.as({ status: 'finished' as const }))
        })(work(origin))

        if (built.status !== 'completed' || built.revision === undefined) return yield* Effect.die('no revision')

        const git = (...args: string[]) =>
          runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

        yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])
        yield* fs.writeFileString(`${elsewhere}/README.md`, target)
        yield* fs.writeFileString(`${elsewhere}/TARGET.md`, 'only on main\n')
        yield* git('add', '--all')
        yield* git('commit', '--quiet', '-m', 'main moves on')
        yield* git('push', '--quiet', 'origin', 'main')

        return { origin, rootDir, branchHead: built.revision, main: (yield* git('rev-parse', 'HEAD')).trim() }
      })

    const answeredMerged: WorkUnitHeartbeatResult = { ...submitted, outputMerged: true }

    const mergeStep = (origin: string, branchHead: string) =>
      work(origin, { id: 'attempt-2', stepKey: 'sync:1', baseRevision: branchHead, mergeTarget: 'main' })

    const parents = (origin: string, revision: string) =>
      Effect.map(runCommand('git', ['-C', origin, 'rev-list', '--parents', '-n', '1', revision]), out =>
        out.trim().split(' ').slice(1)
      )

    it.effect('merges the target outside the agent, which settles the conflict in its files, and commits it', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* movedOn('target\n')
        const notes: (readonly string[] | undefined)[] = []

        const merged = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              notes.push(session.notes)
              expect(yield* fs.readFileString(`${worktree}/README.md`)).toContain('<<<<<<< ')
              yield* fs.writeFileString(`${worktree}/README.md`, 'build and target\n')

              return { status: 'finished' as const }
            })
        })(mergeStep(origin, branchHead))

        if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')

        expect(notes).toEqual([
          [
            [
              "Kitman's merge of `origin/main`: it conflicts, and the merge stays open until you answer.",
              '- README.md: it holds conflict markers.',
              'Answer merged and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman aborts the merge.'
            ].join('\n')
          ]
        ])
        expect(yield* parents(origin, 'refs/heads/kitman/run/run-1')).toEqual([branchHead, main])
        expect(yield* runCommand('git', ['-C', origin, 'show', `${merged.revision}:README.md`])).toBe(
          'build and target\n'
        )
        expect(yield* runCommand('git', ['-C', origin, 'show', `${merged.revision}:TARGET.md`])).toBe('only on main\n')
        // The settled conflict changed the branch's own diff, so only a review of README.md can approve the merge.
        expect(merged.catchUp).toEqual({
          from: branchHead,
          head: merged.revision,
          conflicted: ['README.md'],
          rewritten: [],
          changed: ['README.md'],
          truncated: false
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect("reports the target's commit it merged, which a review diffs the pushed branch against", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* movedOn('target\n')

        const synced = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/README.md`, 'build and target\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        if (synced.status !== 'completed' || synced.revision === undefined) return yield* Effect.die('not merged')

        expect(synced.syncedTarget).toBe(main)
        expect(synced.syncedTarget).not.toBe(synced.revision)
        expect(yield* runCommand('git', ['-C', origin, 'diff', '--name-only', `${main}...${synced.revision}`])).toBe(
          'README.md\n'
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('reports what the agent changed besides the conflict while the merge was open as rewritten', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const merged = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree) =>
            Effect.gen(function* () {
              yield* fs.writeFileString(`${worktree}/README.md`, 'build and target\n')
              yield* fs.writeFileString(`${worktree}/MIGRATION.sql`, 'regenerated\n')
              yield* fs.writeFileString(`${worktree}/TARGET.md`, 'only on main, fixed for the merge\n')

              return { status: 'finished' as const }
            })
        })(mergeStep(origin, branchHead))

        if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')

        expect(merged.catchUp).toEqual({
          from: branchHead,
          head: merged.revision,
          conflicted: ['README.md'],
          rewritten: ['MIGRATION.sql', 'TARGET.md'],
          changed: ['MIGRATION.sql', 'README.md', 'TARGET.md'],
          truncated: false
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    const branchAt = (origin: string) =>
      Effect.map(runCommand('git', ['-C', origin, 'rev-parse', 'refs/heads/kitman/run/run-1']), out => out.trim())

    it.effect('aborts the merge when the agent answers conflict, so the branch is as it was', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/README.md`, 'half settled\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        expect(result).toMatchObject({ status: 'completed', revision: branchHead })
        expect(result).not.toHaveProperty('catchUp')
        expect(result).not.toHaveProperty('cleanSync')
        expect(yield* branchAt(origin)).toBe(branchHead)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect.each([
      ['edits a file the merge brought in cleanly', 'TARGET.md'],
      ['makes a new file', 'NOTES.md']
    ])('aborts the merge when the agent %s and then answers conflict, pushing nothing', ([, file]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs.writeFileString(`${worktree}/${file}`, 'tried\n').pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        expect(result).toMatchObject({ status: 'completed', revision: branchHead })
        expect(yield* branchAt(origin)).toBe(branchHead)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect('fails the attempt and aborts the merge when the agent answers merged but leaves a marker', () =>
      Effect.gen(function* () {
        const { origin, rootDir, branchHead } = yield* movedOn('target\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: () => Effect.succeed({ status: 'finished' as const })
        })(mergeStep(origin, branchHead))

        expect(result).toEqual({
          status: 'failed',
          failureSummary:
            'The agent answered merged but left conflict markers in README.md, so Kitman aborted the merge'
        })
        expect(yield* branchAt(origin)).toBe(branchHead)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    /** `movedOn`, with `main` deleting README.md and changing a binary file the Run's branch changed too. */
    const unmarkedConflicts = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

      const git = (...args: string[]) =>
        runCommand('git', ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args])

      yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])
      yield* fs.writeFile(`${elsewhere}/logo.bin`, new Uint8Array([0, 1, 2]))
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'logo')
      yield* git('push', '--quiet', 'origin', 'main')

      const built = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_work, worktree) =>
          Effect.all([
            fs.writeFileString(`${worktree}/README.md`, 'build\n'),
            fs.writeFile(`${worktree}/logo.bin`, new Uint8Array([0, 1, 3]))
          ]).pipe(Effect.as({ status: 'finished' as const }))
      })(work(origin, { baseRevision: (yield* git('rev-parse', 'HEAD')).trim() }))

      if (built.status !== 'completed' || built.revision === undefined) return yield* Effect.die('no revision')

      yield* git('rm', '--quiet', 'README.md')
      yield* fs.writeFile(`${elsewhere}/logo.bin`, new Uint8Array([0, 1, 4]))
      yield* git('add', '--all')
      yield* git('commit', '--quiet', '-m', 'main moves on')
      yield* git('push', '--quiet', 'origin', 'main')

      return { origin, rootDir, branchHead: built.revision, main: (yield* git('rev-parse', 'HEAD')).trim() }
    })

    it.effect(
      "names a deleted file's and a binary file's conflict, which have no markers, and aborts on conflict",
      () =>
        Effect.gen(function* () {
          const { origin, rootDir, branchHead } = yield* unmarkedConflicts
          const notes: (readonly string[] | undefined)[] = []

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: (_work, _worktree, session) =>
              Effect.sync(() => notes.push(session.notes)).pipe(Effect.as({ status: 'finished' as const }))
          })(mergeStep(origin, branchHead))

          expect(notes).toEqual([
            [
              [
                "Kitman's merge of `origin/main`: it conflicts, and the merge stays open until you answer.",
                "- README.md: the target deleted it and this branch changed it; this branch's version is in place.",
                "- logo.bin: git could not mark it, and this branch's version is in place.",
                'Answer merged and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman aborts the merge.'
              ].join('\n')
            ]
          ])
          expect(result).toMatchObject({ status: 'completed', revision: branchHead })
          expect(yield* branchAt(origin)).toBe(branchHead)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect("commits a deleted file's and a binary file's conflict as the agent settled them on merged", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, branchHead, main } = yield* unmarkedConflicts

        const merged = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(answeredMerged),
          runAgent: (_work, worktree) =>
            Effect.all([
              fs.remove(`${worktree}/README.md`),
              fs.writeFile(`${worktree}/logo.bin`, new Uint8Array([0, 1, 4]))
            ]).pipe(Effect.as({ status: 'finished' as const }))
        })(mergeStep(origin, branchHead))

        if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')

        expect(yield* parents(origin, merged.revision)).toEqual([branchHead, main])
        expect(yield* runCommand('git', ['-C', origin, 'ls-tree', '--name-only', merged.revision])).not.toContain(
          'README.md'
        )
        expect(yield* runCommand('git', ['-C', origin, 'rev-parse', `${merged.revision}:logo.bin`])).toBe(
          yield* runCommand('git', ['-C', origin, 'rev-parse', `${main}:logo.bin`])
        )
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.effect(
      'tells the agent a clean merge is committed, and answers one already up to date without starting the agent',
      () =>
        Effect.gen(function* () {
          const { origin, rootDir, branchHead, main } = yield* movedOn('hello\n')
          const notes: (readonly string[] | undefined)[] = []

          const runAgent: AgentStepRun = (_work, _worktree, session) =>
            Effect.sync(() => notes.push(session.notes)).pipe(Effect.as({ status: 'finished' as const }))

          const merged = yield* agentStepExecutor({ rootDir, heartbeat: () => Effect.succeed(submitted), runAgent })(
            mergeStep(origin, branchHead)
          )

          if (merged.status !== 'completed' || merged.revision === undefined) return yield* Effect.die('not merged')
          expect(yield* parents(origin, merged.revision)).toEqual([branchHead, main])
          // The agent answered without merged, as one does whose own `git merge` met a read-only git directory.
          expect(merged.cleanSync).toBe('merged')

          // No agent ran, so none submitted an Output: the heartbeat is never asked.
          const upToDate = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.die('the up-to-date sync asked for a heartbeat'),
            runAgent
          })(work(origin, { id: 'attempt-3', stepKey: 'sync:2', baseRevision: merged.revision, mergeTarget: 'main' }))

          expect(upToDate).toMatchObject({
            status: 'completed',
            revision: merged.revision,
            syncedTarget: main,
            cleanSync: 'up_to_date'
          })
          expect(upToDate).not.toHaveProperty('catchUp')
          expect(notes).toEqual([["Kitman's merge of `origin/main`: merged cleanly and committed."]])
          expect(yield* branchAt(origin)).toBe(merged.revision)
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.effect("reports the Run's whole change since its first Step began, with a secret-looking file redacted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const step = (
        id: string,
        write: (worktree: string) => Effect.Effect<unknown, PlatformError>,
        baseRevision?: string
      ) =>
        agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) => Effect.orDie(write(worktree)).pipe(Effect.as({ status: 'finished' as const }))
        })(
          work(origin, {
            id,
            runBaseRevision: 'origin/main',
            ...(baseRevision === undefined ? undefined : { baseRevision })
          })
        )

      const first = yield* step('attempt-1', worktree =>
        Effect.all([
          fs.makeDirectory(`${worktree}/secrets`),
          fs.writeFileString(`${worktree}/secrets/a.txt`, 'one\n'),
          fs.writeFileString(`${worktree}/.env`, 'TOKEN=hunter2\n')
        ])
      )

      expect(first).toMatchObject({
        status: 'completed',
        boundary: {
          kind: 'change',
          changedPaths: ['.env', 'secrets/a.txt'],
          omittedPaths: 0,
          files: [
            { path: '.env', excerpt: '', redacted: true, truncated: false },
            { path: 'secrets/a.txt', excerpt: expect.stringContaining('+one'), redacted: false, truncated: false }
          ],
          truncated: false
        }
      })

      if (first.status !== 'completed' || first.revision === undefined) return yield* Effect.die('no revision')

      const second = yield* step(
        'attempt-2',
        worktree => fs.remove(`${worktree}/secrets`, { recursive: true }),
        first.revision
      )

      expect(second).toMatchObject({ status: 'completed', boundary: { changedPaths: ['.env'] } })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('fails a Step whose agent finished without submitting its Output', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: false }),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin))

      expect(outcome).toEqual({ status: 'failed', failureSummary: 'The agent finished without submitting its Output' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reports a Harness that cannot run, so Kitman holds it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: false }),
        runAgent: () =>
          Effect.succeed({
            status: 'failed' as const,
            summary: 'The Harness did not start.',
            harnessHold: { reason: 'failed_to_start' as const }
          })
      })(work(origin))

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: 'The Harness did not start.',
        harnessHold: { reason: 'failed_to_start' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('checks out Steps of one repository at once on a replica that has not cloned it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { repoBinding, ...step } = work(origin)
      const checkouts = runCheckouts(rootDir)

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      const worktrees = yield* Effect.forEach(
        ['attempt-1', 'attempt-2', 'attempt-3', 'attempt-4'],
        id => checkouts.checkout({ ...step, id }, repoBinding),
        { concurrency: 'unbounded' }
      )

      for (const worktree of worktrees) expect(yield* fs.readFileString(`${worktree}/README.md`)).toBe('hello\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reaches a repository its clone would reach, and not one that is not there', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { repoBinding } = work(origin)
      const checkouts = runCheckouts(rootDir)

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      expect(yield* checkouts.reaches(repoBinding)).toBe(true)
      expect(yield* checkouts.reaches({ ...repoBinding, repositoryUrl: `${origin}-missing` })).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reconnects for signals after the connection ends in a defect', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const reconnected = yield* Deferred.make<void>()
      let listens = 0

      // SAFETY: a test double; listening reads only these.
      const rpc = {
        settledCheckpoints: Effect.succeed([]),
        forgetCheckpoints: () => Effect.void,
        listen: () =>
          ++listens === 1
            ? Effect.die(new Error('Defect frame'))
            : Effect.andThen(Deferred.succeed(reconnected, undefined), Effect.never)
      } as never

      const listening = yield* Effect.forkChild(
        listenForSignals({
          rpc,
          runnerReplicaId: 'replica-1',
          signals: yield* makeReplicaSignals,
          checkouts: runCheckouts(yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })),
          reconnectAfter: '1 millis'
        })
      )

      yield* Deferred.await(reconnected).pipe(Effect.timeout('5 seconds'))
      expect(listens).toBe(2)
      yield* Fiber.interrupt(listening)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live("hears an update while a settled Run's checkouts are still being dropped", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<string>()

      // SAFETY: test doubles; listening reads only these.
      const checkouts = {
        held: Effect.succeed(['run-1']),
        drop: () => Effect.never
      } as never

      // SAFETY: a test double; listening reads only these.
      const rpc = {
        settledRuns: () => Effect.succeed(['run-1']),
        settledCheckpoints: Effect.succeed([]),
        forgetCheckpoints: () => Effect.void,
        listen: (_: string, onSignal: (signal: RunnerSignal) => Effect.Effect<void>) =>
          Effect.andThen(
            Effect.andThen(
              onSignal(RunSettled.make({ runId: 'run-2' })),
              onSignal(UpdateAvailable.make({ version: '2.0.0' }))
            ),
            Effect.never
          )
      } as never

      const listening = yield* Effect.forkChild(
        listenForSignals({
          rpc,
          runnerReplicaId: 'replica-1',
          signals: yield* makeReplicaSignals,
          checkouts,
          reconnectAfter: '1 millis',
          update: version => Deferred.succeed(offered, version).pipe(Effect.asVoid)
        })
      )

      expect(yield* Deferred.await(offered).pipe(Effect.timeout('5 seconds'))).toBe('2.0.0')
      yield* Fiber.interrupt(listening)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect("reuses its clone where git config rewrites the repository's URL", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const { repoBinding, ...step } = work(origin)

      if (repoBinding === undefined) return yield* new TestFailure({ message: 'The Step has no repository' })

      const url = repositoryUrl(repoBinding)
      const clone = repositoryClone(rootDir, repoBinding.id)
      // The repository is reached by another name, as a developer's global SSH rewrite of an HTTPS URL does.
      const alias = `${rootDir}/alias.git`
      yield* fs.symlink(url, alias)
      yield* fs.makeDirectory(`${rootDir}/repos`, { recursive: true })
      yield* runCommand('git', ['clone', '--no-checkout', url, clone])
      yield* runCommand('git', ['-C', clone, 'config', `url.${alias}.insteadOf`, url])

      const worktree = yield* runCheckouts(rootDir).checkout({ ...step, id: 'attempt-1' }, repoBinding)

      expect(yield* fs.readFileString(`${worktree}/README.md`)).toBe('hello\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('removes a settled Run’s checkouts', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })

      yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: () => Effect.succeed({ status: 'finished' as const })
      })(work(origin, { checkout: 'read' }))

      const checkouts = runCheckouts(rootDir)

      expect(yield* checkouts.held).toEqual(['run-1'])
      yield* checkouts.drop('run-1')
      expect(yield* checkouts.held).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('keeps a no-checkout Step’s directory while it runs past its Run settling, and removes it after', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const checkouts = runCheckouts(rootDir)
      let workedIn = ''

      const outcome = yield* agentStepExecutor({
        rootDir,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        runAgent: (_work, directory) =>
          Effect.gen(function* () {
            workedIn = directory
            yield* checkouts.drop('run-1')
            expect(yield* fs.exists(directory)).toBe(true)

            return { status: 'finished' as const }
          }).pipe(Effect.provide(BunServices.layer))
      })(work(origin, { checkout: 'none' }))

      expect(outcome).toEqual({ status: 'completed' })
      expect(yield* fs.exists(workedIn)).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /** Checkpoints kept as Kitman keeps them, with the agent's SessionUpdates as a queue. */
  const kitman = Effect.gen(function* () {
    const updates = yield* Queue.unbounded<void>()
    const saved: StepCheckpointValue[] = []

    const checkpoints: StepCheckpoints = {
      resume: retried => Effect.succeed(retried.attempt > 1 ? saved.at(-1) : undefined),
      save: (_work, checkpoint) => Effect.sync(() => void saved.push(checkpoint)),
      sessionUpdated: () => Queue.take(updates)
    }

    const sessionUpdate = Effect.andThen(
      Queue.offer(updates, undefined),
      Effect.sync(() => saved.length)
    ).pipe(
      Effect.flatMap(before =>
        Effect.sync(() => saved.length).pipe(
          Effect.repeat({ until: count => count > before, schedule: Schedule.spaced('20 millis') })
        )
      )
    )

    return { checkpoints, saved, sessionUpdate }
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
        heartbeat: () => Effect.succeed(submitted),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
        heartbeat: () => Effect.succeed(submitted),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            for (const [index, path] of ['ONE.md', 'TWO.md', 'THREE.md'].entries()) {
              yield* fs.writeFileString(`${worktree}/${path}`, `${path}\n`)
              seen.push(yield* checkpointAfter(path, index + 1).pipe(Effect.provide(BunServices.layer)))
            }

            return { status: 'finished' as const }
          })
      })(work(origin))

      expect(refused).toHaveLength(2)
      expect(seen).toEqual([
        { path: 'ONE.md', atOrigin: undefined },
        { path: 'TWO.md', atOrigin: saved[0]?.revision },
        { path: 'THREE.md', atOrigin: saved[0]?.revision }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          fs
            .writeFileString(`${worktree}/NOTES.md`, 'notes\n')
            .pipe(
              Effect.andThen(Queue.offer(updates, undefined)),
              Effect.andThen(Deferred.await(saving)),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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

      yield* agentStepExecutor({
        rootDir,
        checkpoints,
        heartbeat: () => Effect.succeed({ settled: true }),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            for (const path of ['ONE.md', 'TWO.md']) {
              yield* fs.writeFileString(`${worktree}/${path}`, `${path}\n`)
              yield* Queue.offer(updates, undefined)
              yield* Effect.sleep('300 millis')
            }

            return { status: 'finished' as const }
          })
      })(work(origin))

      expect(saves).toBe(1)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
        heartbeat: () => Effect.succeed(submitted),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
        heartbeat: () => Effect.succeed(submitted),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
        heartbeat: () => Effect.succeed(submitted),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
        heartbeat: () => Effect.succeed(submitted),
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
      expect(new TextDecoder().decode(gunzipSync(last?.session?.content ?? new Uint8Array()))).toBe('{"turn":1}\n')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
          stallAfter: '1500 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const project = claudeProject(home, worktree)
              yield* fs.makeDirectory(`${project}/${session.id}/subagents`, { recursive: true })
              yield* fs.writeFileString(`${project}/${session.id}.jsonl`, '{"turn":1}\n')

              for (let turn = 0; turn < 12; turn++) {
                yield* Effect.sleep('300 millis')
                yield* fs.writeFileString(`${project}/${session.id}/subagents/agent-a.jsonl`, '{}\n', { flag: 'a' })
              }

              return { status: 'finished' as const }
            }).pipe(Effect.orDie)
        })(work('unused', claudeBrief))

        expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    { timeout: 15_000 }
  )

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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
          parkCheckEvery: '1500 millis',
          heartbeat: () => Effect.succeed({ settled: false, questionOpen: true, outputSubmitted: true }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const file = `${claudeProject(home, worktree)}/${session.id}.jsonl`
              yield* fs.makeDirectory(claudeProject(home, worktree), { recursive: true })
              yield* fs.writeFileString(file, `${askCall}\n`)
              yield* Effect.sleep('1600 millis')
              yield* fs.writeFileString(file, `${askCall}\n${askAnswered}\n`)
              yield* Effect.sleep('1600 millis')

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
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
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

      const execute = (runAgent: AgentStepRun, kept: StepCheckpoints = own) =>
        agentStepExecutor({
          rootDir,
          checkpoints: kept,
          heartbeat: () => Effect.succeed({ settled: true }),
          runAgent
        })(work(origin))

      yield* execute((_work, worktree) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${worktree}/WORK.md`, 'half done\n')
          yield* sessionUpdate

          return { status: 'finished' as const }
        }).pipe(Effect.provide(BunServices.layer))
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
          }).pipe(Effect.provide(BunServices.layer)),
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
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
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const sweepOneCheckpoint = (rejection: 'after another sweep deleted the ref' | 'outright') =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const ref = 'refs/kitman/checkpoints/run-1/attempt-1'
      yield* runCommand('git', ['-C', origin, 'update-ref', ref, 'refs/heads/main'])
      const deleteFirst = `env -u GIT_QUARANTINE_PATH git update-ref -d ${ref}\necho 'reference does not exist' >&2\n`
      yield* fs.writeFileString(
        `${origin}/hooks/pre-receive`,
        `#!/bin/sh\n${rejection === 'outright' ? "echo 'deletion denied' >&2\n" : deleteFirst}exit 1\n`,
        { mode: 0o755 }
      )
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
        Effect.provideService(
          Logger.CurrentLoggers,
          new Set([Logger.make(({ logLevel, message }) => void logged.push({ level: logLevel, message }))])
        )
      )

      return { forgotten, logged, left: yield* runCommand('git', ['-C', origin, 'for-each-ref', 'refs/kitman']) }
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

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

describe('agent Step Transcript', () => {
  it.effect('relays the session between its start and its end, with each steer as it is delivered', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      const said = (text: string) =>
        `{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"${text}"}]}}\n`

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session, steered) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Reading'))
            yield* steered({ messageId: 'message-1', text: 'Use main' })
            yield* fs.writeFileString(`${directory}/${session.id}.jsonl`, said('Done'), { flag: 'a' })

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(sent).toEqual([
        { sequence: 1, event: { kind: 'lifecycle', state: 'started' } },
        { sequence: 2, event: { kind: 'steer', messageId: 'message-1', text: 'Use main' } },
        { sequence: 3, event: { kind: 'message', role: 'assistant', text: 'Reading' } },
        { sequence: 4, event: { kind: 'message', role: 'assistant', text: 'Done' } },
        { sequence: 5, event: { kind: 'lifecycle', state: 'finished' } }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('gives way on its last flush, so the closing lifecycle entry passes an entry the API fails', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) =>
          entries.some(({ event }) => event.kind === 'message')
            ? Effect.fail(Object.assign(new Error('failed'), { status: 500 }))
            : Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
            )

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

      expect(sent.map(({ event }) => event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  describe('in an outage at the end of an attempt', () => {
    const outage = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []
      const api = { down: true }

      const sessionDirectory = (worktree: string) =>
        `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`

      const options = {
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work: AgentStepWorkUnit, entries: readonly TranscriptAppendEntry[]) =>
          api.down
            ? Effect.fail(Object.assign(new Error('down'), { status: 503 }))
            : Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work: AgentStepWorkUnit, worktree: string, session: { readonly id?: string }) =>
          Effect.gen(function* () {
            const directory = sessionDirectory(worktree)
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      }

      const unit = work('unused', {
        checkout: 'none',
        brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
      })

      return { api, fs, options, sent, sessionDirectory, unit }
    })

    const sentCount = (sent: readonly TranscriptAppendEntry[], count: number) =>
      Effect.sleep('50 millis').pipe(Effect.repeat({ until: () => sent.length >= count }))

    it.live('reads the session of a docker Step from the home in its config directory', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, unit } = yield* outage
        api.down = false

        const result = yield* agentStepExecutor({
          ...options,
          sandbox: 'docker',
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/${session.id}.jsonl`,
                '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
              )

              return { status: 'finished' as const }
            })
        })(unit)

        expect(result).toEqual({ status: 'settled', tokens: 'none' })
        yield* sentCount(sent, 3)
        expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('takes a Step that requires docker for one, whatever the Runner’s default', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, unit } = yield* outage
        api.down = false

        yield* agentStepExecutor({
          ...options,
          sandbox: 'srt',
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/${session.id}.jsonl`,
                '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
              )

              return { status: 'finished' as const }
            })
        })({ ...unit, sandbox: 'docker' })

        yield* sentCount(sent, 3)
        expect(sent.map(({ event }) => event.kind)).toContain('message')
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live(
      'in srt, reads the session from the directory it emptied for the agent, never through a link out of it',
      () =>
        Effect.gen(function* () {
          const { api, fs, options, sent, sessionDirectory, unit } = yield* outage
          api.down = false
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-outside-' })
          yield* fs.writeFileString(
            `${outside}/auth.json`,
            '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"secret"}]}}\n'
          )
          const found: string[][] = []

          const run = (link: boolean) =>
            agentStepExecutor({
              ...options,
              sandbox: 'srt',
              runAgent: (_work, worktree, session) =>
                Effect.gen(function* () {
                  const directory = sessionDirectory(worktree)
                  found.push(yield* fs.readDirectory(directory))

                  if (link) yield* fs.symlink(`${outside}/auth.json`, `${directory}/${session.id}.jsonl`)
                  else
                    yield* fs.writeFileString(
                      `${directory}/${session.id}.jsonl`,
                      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Done"}]}}\n'
                    )

                  return { status: 'finished' as const }
                })
            })(unit)

          yield* run(false)
          yield* sentCount(sent, 3)
          expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])

          sent.length = 0
          yield* run(true)
          yield* sentCount(sent, 2)
          expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'lifecycle'])
          expect(found).toEqual([[], []])
        }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('sends what it held back once Kitman is back, though the Step has settled', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage

        expect(yield* agentStepExecutor(options)(unit)).toEqual({ status: 'settled', tokens: 'none' })
        expect(sent).toEqual([])

        api.down = false
        yield* sentCount(sent, 3)

        expect(sent.map(({ sequence }) => sequence)).toEqual([1, 2, 3])
        expect(sent.map(({ event }) => event.kind)).toEqual(['lifecycle', 'message', 'lifecycle'])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('numbers a re-claimed attempt after what the last one still had to send', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage
        const execute = agentStepExecutor(options)

        yield* execute(unit)
        const again = yield* Effect.forkChild(execute(unit))
        yield* Effect.sleep('100 millis')
        api.down = false
        yield* Fiber.join(again)
        yield* sentCount(sent, 4)

        const numbers = sent.map(({ sequence }) => sequence)

        expect(numbers).toEqual([...new Set(numbers)].sort((left, right) => left - right))
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('numbers a parked Step after a send that ended before its next attempt looked for it', () =>
      Effect.gen(function* () {
        const { api, fs, options, sent, sessionDirectory, unit } = yield* outage
        let attempts = 0

        const execute = agentStepExecutor({
          ...options,
          checkpoints: {
            save: () => Effect.void,
            sessionUpdated: () => Effect.never,
            // The send ends here: after the claim read its sequence, before the attempt looks for the send.
            resume: () =>
              Effect.gen(function* () {
                attempts += 1

                if (attempts === 1) return undefined

                api.down = false
                yield* sentCount(sent, 5)
                yield* Effect.sleep('50 millis')

                return undefined
              })
          },
          parkCheckEvery: '20 millis',
          heartbeat: () => Effect.succeed({ settled: attempts > 1, questionOpen: attempts === 1 }),
          runAgent: (running, worktree, session) =>
            attempts === 1
              ? options.runAgent(running, worktree, session).pipe(
                  Effect.andThen(
                    fs.writeFileString(`${sessionDirectory(worktree)}/${session.id}.jsonl`, `${askCall}\n`, {
                      flag: 'a'
                    })
                  ),
                  Effect.andThen(Effect.never)
                )
              : options.runAgent(running, worktree, session)
        })

        expect(yield* execute(unit)).toEqual({ status: 'deferred', tokens: 'none' })
        yield* execute(unit)
        yield* sentCount(sent, 8)

        expect(sent.map(({ sequence }) => sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )

    it.live('stops sending with the Runner', () =>
      Effect.gen(function* () {
        const { api, options, sent, unit } = yield* outage
        const runnerScope = Scope.makeUnsafe()

        yield* agentStepExecutor({ ...options, runnerScope })(unit)
        yield* Scope.close(runnerScope, Exit.void)
        api.down = false
        yield* Effect.sleep('1500 millis')

        expect(sent).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
  })

  it.live('stops an agent whose session gains nothing for the stall limit', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        stallAfter: '200 millis',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: () => Effect.never
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('stops a Claude Code out of quota and reports it held until its limit resets', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const limit = 'You’ve hit your weekly limit · resets Nov 14, 4pm (Europe/Copenhagen)'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: limit }] },
                apiError: 'usage_limit_reached',
                apiErrorParams: {
                  rate_limit_info: { status: 'rejected', resetsAt: 1_794_668_400, rateLimitType: 'seven_day' }
                },
                error: 'rate_limit',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota', until: '2026-11-14T15:00:00.000Z' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'stops a Pi whose provider hit its usage limit and reports it held, so the Step moves to its next choice',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const limit = 'Codex error: The usage limit has been reached'

        const outcome = yield* agentStepExecutor({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: false }),
          transcripts: () => Effect.void,
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(
                `${directory}/2026-11-09T10-00-00-000Z_${session.id}.jsonl`,
                `${encodeJsonStringSync({
                  type: 'message',
                  message: {
                    role: 'assistant',
                    content: [],
                    api: 'openai-codex-responses',
                    provider: 'openai-codex',
                    model: 'gpt-6.2-sol',
                    stopReason: 'error',
                    errorMessage: limit
                  }
                })}\n`
              )

              // Pi then sits idle in its error state; this attempt never ends unless the error is noticed.
              yield* Effect.sleep('5 seconds')

              return { status: 'failed' as const, summary: 'The agent finished without submitting its Output.' }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
          })
        )

        expect(outcome).toEqual({
          status: 'failed',
          failureSummary: limit,
          harnessHold: { reason: 'out_of_quota' },
          tokens: 'none'
        })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /**
   * An attempt whose session holds `lines`, which ends with `ended` after `endsAfter` (1.5 s), or never by itself.
   * `writesAfterStallCheck` writes the session only once the stall check has begun, as a busy host can.
   */
  const attemptThatSaid = (input: {
    readonly harness?: 'pi' | 'codex'
    readonly lines: readonly JsonValue[]
    readonly ended?: { readonly summary: string; readonly status?: 'failed' | 'canceled' | 'finished' }
    readonly endsAfter?: Duration.Input
    readonly stallAfter?: Duration.Input
    readonly sandbox?: 'docker'
    readonly outputSubmitted?: true
    readonly writesAfterStallCheck?: true
    readonly settled?: true
    readonly spending?: Map<string, HarnessSpend>
    readonly written?: Deferred.Deferred<void>
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const harness = input.harness ?? 'pi'
      const sessionWritten = yield* Deferred.make<void>()
      const stallChecked = yield* Deferred.make<void>()

      return yield* agentStepExecutor({
        rootDir,
        home,
        ...(input.sandbox === undefined ? undefined : { sandbox: input.sandbox }),
        ...(input.stallAfter === undefined ? undefined : { stallAfter: input.stallAfter }),
        ...(input.spending === undefined ? undefined : { spending: input.spending }),
        // The stall check waits on the heartbeat, so a busy host cannot stall the attempt before its session is written.
        heartbeat: () =>
          Effect.as(Effect.andThen(Deferred.succeed(stallChecked, undefined), Deferred.await(sessionWritten)), {
            settled: input.settled === true,
            outputSubmitted: input.outputSubmitted === true
          }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const [directory, file, lines] =
              harness === 'pi'
                ? [
                    `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`,
                    `2026-11-09T10-00-00-000Z_${session.id}.jsonl`,
                    input.lines
                  ]
                : [
                    `${home}/.codex/sessions/2026/11/09`,
                    'rollout-2026-11-09T10-00-00-01a1c17c-3ee0-7e53-af83-d64fb82b0ee2.jsonl',
                    [{ type: 'session_meta', payload: { cwd: worktree } }, ...input.lines]
                  ]

            if (input.writesAfterStallCheck === true) yield* Deferred.await(stallChecked)
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${file}`,
              lines.map(line => `${encodeJsonStringSync(line)}\n`).join('')
            )
            yield* Deferred.succeed(sessionWritten, undefined)

            if (input.written !== undefined) yield* Deferred.succeed(input.written, undefined)

            if (input.ended === undefined) return yield* Effect.never
            yield* Effect.sleep(input.endsAfter ?? '1500 millis')
            const { status = 'failed', summary } = input.ended

            return status === 'finished' ? { status } : { status, summary }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness, prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )
    })

  const piReply = (fields: JsonObject) => ({
    type: 'message',
    message: { role: 'assistant', content: [], provider: 'anthropic', model: 'opus', ...fields }
  })

  const idleInError = { summary: 'The Harness stopped in its error state before it submitted its Output.' }

  it.live('stops a Pi whose provider refused its login, and holds it so the Step moves to its next choice', () =>
    Effect.gen(function* () {
      const refused = '401 Unauthorized: invalid x-api-key'
      const outcome = yield* attemptThatSaid({ lines: [piReply({ stopReason: 'error', errorMessage: refused })] })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: refused,
        harnessHold: { reason: 'login_refused' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('in docker, passes over for the Step alone what the provider refused the Step’s own Secrets', () =>
    Effect.gen(function* () {
      const limit = 'Codex error: The usage limit has been reached'

      const outcome = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: limit })],
        sandbox: 'docker'
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota', scope: 'step' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('delivers the Output an agent submitted before its provider refused it', () =>
    Effect.gen(function* () {
      const refusedAtOnce = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: 'Codex error: The usage limit has been reached' })],
        outputSubmitted: true
      })

      expect(refusedAtOnce).toEqual({ status: 'completed', tokens: 'none' })

      const refusedAtTheEnd = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: '429 Too Many Requests' })],
        ended: idleInError,
        outputSubmitted: true
      })

      expect(refusedAtTheEnd).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('holds a Pi whose attempt ended on a rate limit it gave up retrying, as rate limited', () =>
    Effect.gen(function* () {
      const limited = '429 Too Many Requests'

      const outcome = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: limited })],
        ended: idleInError
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limited,
        harnessHold: { reason: 'rate_limited' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('stops a Codex whose turn ended on its usage limit, and holds it', () =>
    Effect.gen(function* () {
      const limit = 'You’ve hit your usage limit. Upgrade to Pro or try again at Nov 10th, 2026 9:40 AM.'

      const outcome = yield* attemptThatSaid({
        harness: 'codex',
        lines: [
          { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn_1' } },
          {
            type: 'event_msg',
            payload: {
              type: 'task_complete',
              turn_id: 'turn_1',
              last_agent_message: null,
              error: { message: limit, codex_error_info: 'usage_limit_exceeded' }
            }
          }
        ]
      })

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: limit,
        harnessHold: { reason: 'out_of_quota' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  /** Codex's real lines at its usage limit, trimmed: the full window, the premium line after it, the failed turn. */
  const codexAtItsLimit = [
    {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: {
          limit_id: 'codex',
          primary: { used_percent: 100, window_minutes: 300, resets_at: 1_793_741_755 },
          secondary: { used_percent: 42, window_minutes: 10_080, resets_at: 1_794_100_000 }
        }
      }
    },
    {
      type: 'event_msg',
      payload: { type: 'token_count', info: null, rate_limits: { limit_id: 'premium', primary: null, secondary: null } }
    },
    {
      type: 'event_msg',
      payload: {
        type: 'task_complete',
        turn_id: 'turn_1',
        last_agent_message: null,
        error: { message: 'You’ve hit your usage limit.', codex_error_info: 'usage_limit_exceeded' }
      }
    }
  ]

  const outOfQuota = {
    status: 'failed',
    failureSummary: 'You’ve hit your usage limit.',
    harnessHold: { reason: 'out_of_quota', until: '2026-11-03T21:35:55.000Z' },
    tokens: 'none'
  }

  it.live('holds a Harness out of quota whose attempt ended as output missing, blocked or stalled', () =>
    Effect.gen(function* () {
      for (const summary of ['The agent finished without submitting its Output.', 'The agent is blocked.']) {
        const outcome = yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { summary },
          endsAfter: '1 millis'
        })

        expect({ summary, outcome }).toEqual({ summary, outcome: outOfQuota })
      }

      expect(yield* attemptThatSaid({ harness: 'codex', lines: codexAtItsLimit, stallAfter: '100 millis' })).toEqual(
        outOfQuota
      )
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('holds a stalled Harness out of quota whose session was written only after the stall check began', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          stallAfter: '100 millis',
          writesAfterStallCheck: true
        })
      ).toEqual(outOfQuota)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('holds no Harness for an attempt that submitted its Output or was canceled, whatever its session says', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { status: 'finished', summary: '' },
          endsAfter: '1 millis',
          outputSubmitted: true
        })
      ).toEqual({ status: 'completed', tokens: 'none' })

      expect(
        yield* attemptThatSaid({
          harness: 'codex',
          lines: codexAtItsLimit,
          ended: { status: 'canceled', summary: 'Canceled by a person.' },
          endsAfter: '1 millis'
        })
      ).toEqual({ status: 'canceled', failureSummary: 'Canceled by a person.', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('reports the tokens the session says the attempt spent', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          lines: [
            piReply({ stopReason: 'stop', usage: { input: 900, output: 40, cacheRead: 3_000, cacheWrite: 100 } }),
            piReply({ stopReason: 'stop', usage: { input: 50, output: 10, cacheRead: 4_000, cacheWrite: 0 } })
          ],
          ended: { status: 'finished', summary: 'Done.' },
          endsAfter: '1 millis',
          outputSubmitted: true
        })
      ).toEqual({ status: 'completed', tokens: { input: 1_050, output: 50, cached: 7_000 }, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  const spentLines = [
    piReply({ stopReason: 'stop', usage: { input: 900, output: 40, cacheRead: 3_000, cacheWrite: 0 } })
  ]

  const spentTokens = { input: 900, output: 40, cached: 3_000 }

  it.live('reports the tokens of an attempt Kitman settled before the Runner reported it', () =>
    Effect.gen(function* () {
      expect(
        yield* attemptThatSaid({
          lines: spentLines,
          ended: { status: 'finished', summary: 'Done.' },
          endsAfter: '1 millis',
          outputSubmitted: true,
          settled: true
        })
      ).toEqual({ status: 'settled', tokens: spentTokens, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves the tokens and model of an attempt cut off before it returned for its Runner to report', () =>
    Effect.gen(function* () {
      const spending = new Map<string, HarnessSpend>()
      const written = yield* Deferred.make<void>()
      const attempt = yield* Effect.forkChild(attemptThatSaid({ lines: spentLines, spending, written }))

      yield* Deferred.await(written)
      yield* Fiber.interrupt(attempt)

      expect(spending.get('attempt-1')).toEqual({ tokens: spentTokens, ranModel: 'opus' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves no spend to release for an attempt cut off before its Harness started', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const spending = new Map<string, HarnessSpend>()
      const preparing = yield* Deferred.make<void>()

      const attempt = yield* Effect.forkChild(
        stepExecutorOf({
          rootDir,
          home,
          spending,
          heartbeat: () => Effect.succeed({ settled: false }),
          transcripts: () => Effect.void,
          runAgent: () => Effect.andThen(Deferred.succeed(preparing, undefined), Effect.never)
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
      )

      yield* Deferred.await(preparing)
      yield* Fiber.interrupt(attempt)

      expect(spending.has('attempt-1')).toBe(false)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('tells Kitman its Harness started as soon as it does, before the agent ends', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const preparing = yield* Deferred.make<void>()
      const reported = yield* Deferred.make<string>()
      const started: string[] = []

      const attempt = yield* Effect.forkChild(
        stepExecutorOf({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: false }),
          harnessStarted: work =>
            Effect.andThen(
              Effect.sync(() => started.push(work.id)),
              Deferred.succeed(reported, work.id)
            ),
          transcripts: () => Effect.void,
          runAgent: (_work, _worktree, _session, _steered, _refused, launched) =>
            Effect.andThen(Deferred.succeed(preparing, undefined), Effect.andThen(launched, Effect.never))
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
      )

      yield* Deferred.await(preparing)
      expect(yield* Deferred.await(reported)).toBe('attempt-1')
      yield* Fiber.interrupt(attempt)

      expect(started).toEqual(['attempt-1'])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('holds no Harness for a rate limit Pi got past, nor for an error of the agent’s own work', () =>
    Effect.gen(function* () {
      const recovered = yield* attemptThatSaid({
        lines: [
          piReply({ stopReason: 'error', errorMessage: '429 Too Many Requests' }),
          piReply({ stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] })
        ],
        ended: { summary: 'The agent finished without submitting its Output.' }
      })

      expect(recovered).toEqual({
        status: 'failed',
        failureSummary: 'The agent finished without submitting its Output.',
        tokens: 'none'
      })

      const ownError = yield* attemptThatSaid({
        lines: [piReply({ stopReason: 'error', errorMessage: 'prompt is too long: 210000 tokens' })],
        ended: idleInError
      })

      expect(ownError).toEqual({ status: 'failed', failureSummary: idleInError.summary, tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('stops a Claude Code whose login was revoked and asks for the Step to start again', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: revoked,
        restart: { reason: 'login_revoked' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('in docker, passes over for the Step alone a Claude Code whose login its provider refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        sandbox: 'docker',
        heartbeat: () => Effect.succeed({ settled: false }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/home/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({
        status: 'failed',
        failureSummary: revoked,
        harnessHold: { reason: 'login_refused', scope: 'step' },
        tokens: 'none'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('delivers the Output a Claude Code submitted before its login was revoked', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const revoked = 'OAuth token revoked · Please run /login'

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: () => Effect.void,
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${home}/.claude/projects/${worktree.replace(/[^a-zA-Z0-9]/g, '-')}`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/${session.id}.jsonl`,
              `${encodeJsonStringSync({
                type: 'assistant',
                message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: revoked }] },
                error: 'authentication_failed',
                isApiErrorMessage: true
              })}\n`
            )

            return yield* Effect.never
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(outcome).toEqual({ status: 'completed', tokens: 'none' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keeps an agent that shows no progress while a Question is open, as a subagent’s `ask` leaves it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      let questionOpen = true

      const outcome = yield* agentStepExecutor({
        rootDir,
        home,
        stallAfter: '100 millis',
        heartbeat: () => Effect.succeed({ settled: false, questionOpen }),
        transcripts: () => Effect.void,
        runAgent: () =>
          Effect.sleep('400 millis').pipe(
            Effect.andThen(
              Effect.sync(() => {
                questionOpen = false
              })
            ),
            Effect.andThen(Effect.never)
          )
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(questionOpen).toBe(false)
      expect(outcome).toMatchObject({ status: 'failed', failureSummary: expect.stringContaining('no progress') })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('tells a Step that carries on what it was away for, and writes after the Transcript it holds', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sequences: number[] = []
      let notes: readonly string[] | undefined

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: false, outputSubmitted: true }),
        transcripts: (_work, entries) =>
          Effect.sync(() => void sequences.push(...entries.map(entry => entry.sequence))),
        runAgent: (_work, _worktree, session) =>
          Effect.sync(() => {
            notes = session.notes

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          resumeNotes: ['The answer: Yes'],
          transcriptSequence: 7,
          brief: { stepAttemptId: 'attempt-1', harness: 'claude', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(notes).toEqual(['The answer: Yes'])
      expect(sequences[0]).toBe(8)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('relays a pi session it started with the id Kitman chose', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree, session) =>
          Effect.gen(function* () {
            const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* fs.writeFileString(
              `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`,
              '{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"Reading"}]}}\n'
            )

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
        })
      )

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'message', role: 'assistant', text: 'Reading' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live(
    'records how an attempt ended though its session is too large to finish reading',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
        const sent: TranscriptAppendEntry[] = []

        yield* agentStepExecutor({
          rootDir,
          home,
          heartbeat: () => Effect.succeed({ settled: true }),
          transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              const directory = `${session.configDir}/agent/sessions/--${worktree.slice(1).replaceAll('/', '-')}--`
              const path = `${directory}/2026-10-25T10-00-00-000Z_${session.id}.jsonl`
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* fs.writeFileString(path, '')
              yield* fs.truncate(path, 1024 ** 4)

              return { status: 'finished' as const }
            })
        })(
          work('unused', {
            checkout: 'none',
            brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } }
          })
        )

        expect(sent.at(-1)?.event).toEqual({ kind: 'lifecycle', state: 'finished' })
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    20_000
  )

  it.effect('relays the opencode session its worktree started, from OpenCode’s database', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
      const sent: TranscriptAppendEntry[] = []

      yield* agentStepExecutor({
        rootDir,
        home,
        heartbeat: () => Effect.succeed({ settled: true }),
        transcripts: (_work, entries) => Effect.sync(() => void sent.push(...entries)),
        runAgent: (_work, worktree) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(`${home}/.local/share/opencode`, { recursive: true })
            const db = new DatabaseSync(`${home}/.local/share/opencode/opencode.db`)
            db.exec(
              'create table session (id text primary key, parent_id text, directory text, time_created integer);' +
                'create table message (id text primary key, session_id text, time_created integer, data text);' +
                'create table part (id text primary key, message_id text, session_id text, time_created integer, data text)'
            )
            db.prepare('insert into session values (?, ?, ?, ?)').run('ses_1', null, worktree, 1)
            db.prepare('insert into message values (?, ?, ?, ?)').run('msg_1', 'ses_1', 1, '{"role":"assistant"}')
            db.prepare('insert into part values (?, ?, ?, ?, ?)').run(
              'prt_1',
              'msg_1',
              'ses_1',
              1,
              '{"type":"text","text":"Reading","time":{"start":1,"end":2}}'
            )
            db.close()

            return { status: 'finished' as const }
          })
      })(
        work('unused', {
          checkout: 'none',
          brief: {
            stepAttemptId: 'attempt-1',
            harness: 'opencode',
            prompt: 'Draft it',
            outputSchema: { type: 'object' }
          }
        })
      )

      expect(sent.map(entry => entry.event)).toEqual([
        { kind: 'lifecycle', state: 'started' },
        { kind: 'message', role: 'assistant', text: 'Reading' },
        { kind: 'lifecycle', state: 'finished' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

/** Kitman's checkpoint calls and the storage its presigned URLs name, holding what was PUT to each. */
const checkpointKitman = (resumed: { readonly url: string }) => {
  const slots: unknown[] = []
  const saved: unknown[] = []
  const stored = new Map<string, Uint8Array>()

  const record = (status: RunFileRecord['status']): RunFileRecord => ({
    id: 'session-file',
    runId: 'run-1',
    step: 'draft',
    name: 'session.gz',
    contentType: 'application/gzip',
    kind: 'other',
    byteSize: 0,
    sha256: '',
    status
  })

  const rpc: Parameters<typeof rpcStepCheckpoints>[0] = {
    createCheckpointFile: input =>
      Effect.sync(() => {
        slots.push(input)

        return {
          file: record('uploading'),
          upload: { kind: 'single', url: 'https://storage.test/session-file', expiresAt: '2999-01-01T00:00:00.000Z' }
        }
      }),
    checkpointFileParts: () => Effect.die('a session is uploaded in one part'),
    completeCheckpointFile: () => Effect.succeed(record('available')),
    saveCheckpoint: input => Effect.sync(() => void saved.push(input)),
    resumeCheckpoint: () =>
      Effect.succeed({
        ref: 'refs/kitman/checkpoints/run-1/attempt-1',
        revision: 'rev-1',
        session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', url: resumed.url }
      })
  }

  const storage = HttpClient.make(request =>
    Effect.sync(() => {
      if (request.method === 'PUT') {
        stored.set(
          request.url,
          new Uint8Array(Predicate.isTagged(request.body, 'Uint8Array') ? request.body.body : new Uint8Array())
        )

        return HttpClientResponse.fromWeb(request, new Response(null, { headers: { etag: '"etag"' } }))
      }

      const bytes = stored.get(request.url)

      return HttpClientResponse.fromWeb(
        request,
        new Response(bytes ?? null, { status: bytes === undefined ? 404 : 200 })
      )
    })
  )

  const checkpoints = rpcStepCheckpoints(rpc, { sessionUpdated: () => Effect.never }, storage)

  return { checkpoints, slots, saved, stored }
}

describe('rpcStepCheckpoints', () => {
  const session = new Uint8Array(gzipSync('the transcript'))
  const attempt = work('unused')

  const checkpoint = {
    ref: 'refs/kitman/checkpoints/run-1/attempt-1',
    revision: 'rev-1',
    session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', content: session }
  }

  it.effect('uploads the session through a checkpoint slot, names its file in the checkpoint, and resumes it', () =>
    Effect.gen(function* () {
      const kitman = checkpointKitman({ url: 'https://storage.test/session-file' })

      yield* kitman.checkpoints.save(attempt, checkpoint)

      expect(kitman.slots).toEqual([
        {
          lease: expect.objectContaining({ workUnitId: 'attempt-1', leaseId: 'lease-1', fencingToken: '1' }),
          byteSize: session.byteLength,
          sha256: digestSha256(session, 'hex')
        }
      ])
      expect(kitman.stored.get('https://storage.test/session-file')).toEqual(session)
      expect(kitman.saved).toEqual([
        {
          lease: expect.objectContaining({ workUnitId: 'attempt-1' }),
          checkpoint: {
            ref: checkpoint.ref,
            revision: 'rev-1',
            session: { harness: 'claude', id: 'session-1', name: 'session-1.jsonl', fileId: 'session-file' }
          }
        }
      ])
      expect(yield* kitman.checkpoints.resume(attempt)).toEqual(checkpoint)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('resumes the workspace alone when the session cannot be read', () =>
    Effect.gen(function* () {
      const kitman = checkpointKitman({ url: 'https://storage.test/missing' })

      expect(yield* kitman.checkpoints.resume(attempt)).toEqual({ ref: checkpoint.ref, revision: 'rev-1' })
    })
  )
})

describe('gitRemote', () => {
  const binding = {
    id: 'rb-1',
    provider: 'gitlab' as const,
    host: 'gitlab.example',
    owner: 'group/sub',
    name: 'repo',
    repositoryUrl: 'git@gitlab.example:group/sub/repo.git',
    defaultTargetBranch: 'main'
  }

  it.effect('reaches the forge over HTTPS with the credential as a header git reads for that host only', () =>
    Effect.gen(function* () {
      const remote = gitRemote(binding, { username: 'oauth2', password: 'secret-token' })

      const header = (url: string) =>
        runCommand('git', ['config', '--get-urlmatch', 'http.extraHeader', url], { env: remote.env }).pipe(
          Effect.map(out => out.trim()),
          Effect.orElseSucceed(() => '')
        )

      expect(remote.url).toBe('https://gitlab.example/group/sub/repo.git')
      expect(remote.url).not.toContain('secret-token')
      expect(yield* header(remote.url)).toBe(`Authorization: Basic ${btoa('oauth2:secret-token')}`)
      expect(yield* header('https://elsewhere.example/repo.git')).toBe('')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect("is not sent back over SSH by the operator's global insteadOf rewrite", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const global = yield* fs.makeTempFileScoped({ prefix: 'kitman-gitconfig-' })

      yield* fs.writeFileString(global, '[url "ssh://git@gitlab.example/"]\n\tinsteadOf = https://gitlab.example/\n')
      const remote = gitRemote(binding, { username: 'oauth2', password: 'secret-token' })

      const resolved = (env: Readonly<Record<string, string>>) =>
        runCommand('git', ['ls-remote', '--get-url', remote.url], { env }).pipe(Effect.map(out => out.trim()))

      expect(yield* resolved({ GIT_CONFIG_GLOBAL: global })).toBe('ssh://git@gitlab.example/group/sub/repo.git')
      expect(yield* resolved({ GIT_CONFIG_GLOBAL: global, ...remote.env })).toBe(remote.url)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it("keeps the binding's own URL and the host's git auth without a credential", () => {
    expect(gitRemote(binding, undefined)).toEqual({ url: binding.repositoryUrl, env: { GIT_TERMINAL_PROMPT: '0' } })
  })
})
