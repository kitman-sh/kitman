import { describe, expect, it } from '@effect/vitest'
import type { AgentStepWorkUnit } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type { AgentStepRun, CheckpointTree, PlacedSession } from './agent-step-executor'
import {
  agentStepExecutor,
  committed,
  forge,
  kitman,
  services,
  submitted,
  work
} from './agent-step-executor.test-support'
import { checkoutTree } from './checkout-git'
import { runCommand } from './command'
import type { ParkedStep } from './environment/parked-step'
import { stepCheckout } from './environment/step-checkout'
import { CheckEnvironmentLost } from './environment-shell'

const directories = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return {
    rootDir: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' }),
    home: yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-home-' })
  }
})

/** The tree of the workspace with `files` in it, which are on this machine only while it is made. */
const treeWith = (worktree: string, files: Readonly<Record<string, string>>): CheckpointTree =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    for (const [name, content] of Object.entries(files)) yield* fs.writeFileString(`${worktree}/${name}`, content)
    const tree = yield* checkoutTree(worktree)

    for (const name of Object.keys(files)) yield* fs.remove(`${worktree}/${name}`)

    return tree
  })

const claudeWork = (origin: string, attempt = 1, overrides: Partial<AgentStepWorkUnit> = {}) =>
  work(origin, { brief: { ...work(origin).brief, harness: 'claude' }, attempt, ...overrides })

const writeSession = (session: PlacedSession, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const project = `${session.configDir}/home/.claude/projects/-in-the-environment`
    yield* fs.makeDirectory(project, { recursive: true })
    yield* fs.writeFileString(`${project}/${session.id}.jsonl`, text)
  })

const inVm = Effect.fnUntraced(function* (
  origin: string,
  checkpoints: Effect.Success<typeof kitman>['checkpoints'],
  runAgent: AgentStepRun,
  { attempt = 1, overrides }: { readonly attempt?: number; readonly overrides?: Partial<AgentStepWorkUnit> } = {}
) {
  return yield* agentStepExecutor({
    ...(yield* directories),
    sandbox: 'vm',
    checkpoints,
    checkpointEvery: '1 hour',
    parkedStep: () => Effect.undefined,
    heartbeat: () => Effect.succeed({ settled: false }),
    runAgent
  })(claudeWork(origin, attempt, overrides))
})

const files = (origin: string, revision = '') =>
  Effect.map(runCommand('git', ['-C', origin, 'ls-tree', '-r', '--name-only', revision]), names =>
    names.trim().split('\n')
  )

describe.concurrent('checkpoints of a Step in an Environment', () => {
  it.live('hold what the Environment has, not the workspace of this machine, and none while it cannot be read', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const { checkpoints, saved, sessionUpdate } = yield* kitman

      const outcome = yield* inVm(origin, checkpoints, (_work, worktree, session) =>
        Effect.gen(function* () {
          yield* writeSession(session, 'half done\n')
          yield* session.checkpointsRead?.(treeWith(worktree, { 'inside.txt': 'work\n' })) ?? Effect.void
          yield* sessionUpdate
          yield* session.checkpointsRead?.(undefined) ?? Effect.void

          return { status: 'failed' as const, summary: 'It stopped' }
        }).pipe(Effect.provide(services), Effect.orDie)
      )

      expect(outcome).toMatchObject({ status: 'failed' })
      expect(saved).toHaveLength(1)
      expect(yield* files(origin, saved[0]?.revision)).toEqual(['README.md', 'inside.txt'])
      expect(saved[0]?.session).toMatchObject({ harness: 'claude' })
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live(
    'hold what the agent did up to the end of a Harness that ran out of memory, and not of a lost Environment',
    () =>
      Effect.gen(function* () {
        const origin = yield* forge
        const { checkpoints, saved } = yield* kitman

        const lostWith = (ranOut: { readonly outOfMemoryMib?: number }) =>
          inVm(origin, checkpoints, (_work, worktree, session) =>
            Effect.gen(function* () {
              yield* writeSession(session, 'half done\n')
              yield* session.checkpointsRead?.(treeWith(worktree, { 'inside.txt': 'work\n' })) ?? Effect.void

              return yield* new CheckEnvironmentLost({ reason: 'gone', opened: true, ...ranOut })
            }).pipe(Effect.provide(services))
          ).pipe(Effect.flip)

        expect(yield* lostWith({})).toMatchObject({ opened: true })
        expect(saved).toEqual([])

        expect(yield* lostWith({ outOfMemoryMib: 2048 })).toMatchObject({ outOfMemoryMib: 2048 })
        expect(yield* files(origin, saved[0]?.revision)).toEqual(['README.md', 'inside.txt'])
        expect(saved[0]?.session).toMatchObject({ harness: 'claude' })
      }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('save no session without the files it speaks of', () =>
    Effect.gen(function* () {
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman

      yield* inVm(origin, checkpoints, (_work, _worktree, session) =>
        Effect.gen(function* () {
          yield* writeSession(session, 'half done\n')
          yield* session.checkpointsRead?.(Effect.fail(new CheckEnvironmentLost({ reason: 'gone' }))) ?? Effect.void

          return { status: 'failed' as const, summary: 'It stopped' }
        }).pipe(Effect.provide(services), Effect.orDie)
      )

      expect(saved).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('have another Runner start from them, with the session where its Environment has the workspace', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      let first: PlacedSession | undefined
      let second: PlacedSession | undefined
      let found: readonly string[] = []

      yield* inVm(origin, checkpoints, (_work, worktree, session) =>
        Effect.gen(function* () {
          first = session
          yield* writeSession(session, 'half done\n')
          yield* session.checkpointsRead?.(treeWith(worktree, { 'inside.txt': 'work\n' })) ?? Effect.void

          return { status: 'failed' as const, summary: 'It stopped' }
        }).pipe(Effect.provide(services), Effect.orDie)
      )

      yield* inVm(
        origin,
        checkpoints,
        (_work, worktree, session) =>
          Effect.gen(function* () {
            second = session
            found = [
              yield* fs.readFileString(`${worktree}/inside.txt`),
              yield* fs.readFileString(session.transcript ?? '')
            ]

            return { status: 'failed' as const, summary: 'It stopped' }
          }).pipe(Effect.orDie),
        { attempt: 2 }
      )

      expect(second).toMatchObject({ id: first?.id, workspaceRestored: true })
      expect(second?.transcript).toContain(`/projects/${stepCheckout.replaceAll(/[^a-zA-Z0-9]/gu, '-')}/`)
      expect(found).toEqual(['work\n', 'half done\n'])
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('have a merge Step start over from the merge, without the conversation of what it had settled', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints, saved } = yield* kitman
      yield* committed(origin, 'work', { 'README.md': 'work\n' })
      yield* committed(origin, 'main', { 'README.md': 'main\n' })
      const merging = { baseRevision: 'origin/work', mergeTarget: 'main' }

      yield* inVm(
        origin,
        checkpoints,
        (_work, worktree, session) =>
          Effect.gen(function* () {
            yield* writeSession(session, 'I settled README.md\n')
            yield* session.checkpointsRead?.(treeWith(worktree, { 'settled.txt': 'both\n' })) ?? Effect.void

            return { status: 'failed' as const, summary: 'It stopped' }
          }).pipe(Effect.provide(services), Effect.orDie),
        { overrides: merging }
      )

      expect(saved.at(-1)).toMatchObject({ ref: expect.any(String), session: { harness: 'claude' } })

      let next: PlacedSession | undefined
      let readme = ''

      yield* inVm(
        origin,
        checkpoints,
        (_work, worktree, session) =>
          Effect.gen(function* () {
            next = session
            readme = yield* fs.readFileString(`${worktree}/README.md`)

            return { status: 'failed' as const, summary: 'It stopped' }
          }).pipe(Effect.orDie),
        { attempt: 2, overrides: merging }
      )

      expect(readme).toContain('<<<<<<< ')
      expect(next).toMatchObject({ workspaceRestored: false, notes: [expect.stringContaining('it conflicts')] })
      expect(next).not.toHaveProperty('transcript')
    }).pipe(Effect.scoped, Effect.provide(services))
  )

  it.live('do not keep a Step that began from one from carrying on in the Environment it was parked in', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const { checkpoints } = yield* kitman
      const places = yield* directories
      const discarded: string[] = []
      let begun: { readonly revision: string; readonly tree: string } | undefined
      let carriedOn: PlacedSession | undefined
      let found = ''

      const executing = (runAgent: AgentStepRun, attempt: number, parked?: ParkedStep) =>
        agentStepExecutor({
          ...places,
          sandbox: 'vm',
          checkpoints,
          checkpointEvery: '1 hour',
          parkedStep: () => Effect.succeed(parked),
          heartbeat: () => Effect.succeed(parked === undefined ? { settled: false } : submitted),
          runAgent
        })(claudeWork(origin, attempt))

      yield* executing(
        (_work, worktree, session) =>
          Effect.gen(function* () {
            yield* session.checkpointsRead?.(treeWith(worktree, { 'inside.txt': 'work\n' })) ?? Effect.void

            return { status: 'failed' as const, summary: 'It stopped' }
          }),
        1
      )

      yield* executing(
        (_work, worktree, session) =>
          Effect.gen(function* () {
            begun = { revision: session.revision ?? '', tree: yield* checkoutTree(worktree) }

            return { status: 'failed' as const, summary: 'It is parked instead' }
          }).pipe(Effect.provide(services), Effect.orDie),
        2
      )

      yield* executing(
        (_work, worktree, session) =>
          Effect.gen(function* () {
            carriedOn = session
            found = yield* fs.readFileString(`${worktree}/inside.txt`)

            return { status: 'finished' as const }
          }).pipe(Effect.orDie),
        2,
        {
          environment: 'environment-1',
          isWorking: false,
          sessionId: 'session-1',
          ...(begun === undefined ? undefined : { checkout: begun }),
          home: '/root',
          harness: '/opt/kitman/claude',
          kitman: '/opt/kitman/kitman',
          env: {},
          copySessions: home =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(`${home}/.claude/projects/-guest`, { recursive: true })
              yield* fs.writeFileString(`${home}/.claude/projects/-guest/session-1.jsonl`, 'asked\n')
            }).pipe(Effect.orDie),
          discard: reason => Effect.sync(() => void discarded.push(reason))
        }
      )

      expect(discarded).toEqual([])
      expect(carriedOn).toMatchObject({ id: 'session-1', parkedIn: { environment: 'environment-1' } })
      expect(found).toBe('work\n')
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})
