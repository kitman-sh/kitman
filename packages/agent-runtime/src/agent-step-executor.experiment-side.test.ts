import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { runCommand } from './command'
import { agentStepExecutor, forge, services, submitted, work } from './agent-step-executor.test-support'

describe('agentStepExecutor — Experiment side attempts (KIT-837)', () => {
  it.live('discards a write checkout after completion and never requests push access or pushes to origin', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-exp-side-runner-' })
      const origin = yield* forge
      const pinnedSha = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'main'])).trim()
      const purposes: string[] = []
      let seenWorktree = ''

      const { branch: _branch, ...baseWork } = work(origin, {
        id: 'side-attempt-1',
        runId: 'run-side-1',
        checkout: 'write',
        baseRevision: pinnedSha,
        experimentSide: {
          experimentId: 'exp-1',
          arm: 'challenger',
          pairElementId: 'pair-1',
          pinnedCommitSha: pinnedSha,
          checkout: 'write',
          attemptNumber: 1,
          kitmanGrant: 'read_only_output',
          allowPush: false,
          allowChangeRequest: false,
          discardWriteCheckout: true
        }
      })

      const sideWork = baseWork

      const checkpointCalls: string[] = []

      const execute = agentStepExecutor({
        rootDir,
        checkpoints: {
          resume: () => {
            checkpointCalls.push('resume')

            return Effect.undefined
          },
          save: () => {
            checkpointCalls.push('save')

            return Effect.void
          },
          sessionUpdated: () => {
            checkpointCalls.push('sessionUpdated')

            return Effect.never
          }
        },
        forgeAccess: (_workUnit, purpose) =>
          Effect.gen(function* () {
            purposes.push(purpose)

            if (purpose === 'push' || purpose === 'agent')
              return yield* Effect.die(`Unexpected forge access for purpose "${purpose}"`)

            return yield* Effect.undefined
          }),
        heartbeat: () => Effect.succeed(submitted),
        runAgent: (_unit, worktree) =>
          Effect.gen(function* () {
            seenWorktree = worktree
            expect(yield* fs.exists(worktree)).toBe(true)
            // Write a scratch edit inside the write checkout.
            yield* fs.writeFileString(path.join(worktree, 'SCRATCH.txt'), 'side experiment edit\n')

            return { status: 'finished' as const }
          })
      })

      const outcome = yield* execute(sideWork)

      expect(outcome.status).toBe('completed')
      expect(seenWorktree.length).toBeGreaterThan(0)
      // The scratch write checkout MUST be discarded when the step completes.
      expect(yield* fs.exists(seenWorktree)).toBe(false)
      // No push or agent forge token was ever requested.
      expect(purposes).not.toContain('push')
      expect(purposes).not.toContain('agent')
      // Side attempts skip non-git session checkpoints entirely.
      expect(checkpointCalls).toEqual([])
      // Origin still only has the initial main commit and no extra branch.
      const refs = (yield* runCommand('git', ['-C', origin, 'show-ref'])).trim()
      expect(refs).toBe(`${pinnedSha} refs/heads/main`)
    }).pipe(Effect.scoped, Effect.provide(services))
  )
})
