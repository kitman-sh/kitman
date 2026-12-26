import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Layer from 'effect/Layer'
import type * as Scope from 'effect/Scope'
import { settleCheckout } from './checkout-git'
import { runCommand } from './command'
import { readCommitHistory } from './commit-history'

/**
 * A `main` that, after the tag `previous`, lands a squash, a merge commit, a two-commit rebase and a push straight to
 * it; and a `hotfix` branch off `previous` with one commit `main` lacks.
 */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-commit-history-' })
  const git = (...args: string[]) => runCommand('git', ['-C', dir, ...args])
  const head = Effect.map(git('rev-parse', 'HEAD'), sha => sha.trim())

  const commit = (message: string) =>
    Effect.gen(function* () {
      yield* fs.writeFileString(`${dir}/${message}.txt`, message)
      yield* git('add', '.')
      yield* git('commit', '--quiet', '-m', message)

      return yield* head
    })

  yield* git('init', '--quiet', '--initial-branch=main')
  yield* settleCheckout(dir)
  yield* git('config', 'user.name', 'Kitman')
  yield* git('config', 'user.email', 'kitman@example.test')
  const previous = yield* commit('previous')
  yield* git('tag', 'previous')

  yield* git('checkout', '--quiet', '-b', 'hotfix')
  const hotfix = yield* commit('hotfix')
  yield* git('checkout', '--quiet', 'main')

  yield* git('checkout', '--quiet', '-b', 'squashed')
  yield* commit('squashed-1')
  yield* commit('squashed-2')
  yield* git('checkout', '--quiet', 'main')
  yield* git('merge', '--quiet', '--squash', 'squashed')
  yield* git('commit', '--quiet', '-m', 'Squashed')
  const squash = yield* head

  yield* git('checkout', '--quiet', '-b', 'merged')
  const mergedFirst = yield* commit('merged-1')
  const mergedLast = yield* commit('merged-2')
  yield* git('checkout', '--quiet', 'main')
  yield* git('merge', '--quiet', '--no-ff', '-m', 'Merged', 'merged')
  const mergeCommit = yield* head

  yield* git('checkout', '--quiet', '-b', 'rebased', squash)
  yield* commit('rebased-1')
  yield* commit('rebased-2')
  yield* git('rebase', '--quiet', 'main')
  const rebaseLast = yield* head
  const rebaseFirst = (yield* git('rev-parse', 'HEAD~1')).trim()
  yield* git('checkout', '--quiet', 'main')
  yield* git('merge', '--quiet', '--ff-only', 'rebased')

  const pushed = yield* commit('pushed')

  return { dir, previous, hotfix, squash, mergedFirst, mergedLast, mergeCommit, rebaseFirst, rebaseLast, pushed }
})

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope | Layer.Success<typeof BunServices.layer>>) =>
  effect.pipe(Effect.scoped, Effect.provide(BunServices.layer))

describe('what two revisions each have that the other lacks', () => {
  it.effect(
    "lists head's first-parent line down to base: a squash, a merge commit and a rebase's commits each land on it",
    () =>
      run(
        Effect.gen(function* () {
          const repo = yield* repository

          const history = yield* readCommitHistory(repo.dir, { base: 'previous', head: 'main' })

          expect(history).toEqual({
            base: repo.previous,
            head: repo.pushed,
            mergeBase: repo.previous,
            ahead: {
              // The squash, the merge and its two commits, both rebased commits and the push.
              commits: [
                repo.pushed,
                repo.rebaseLast,
                repo.rebaseFirst,
                repo.mergeCommit,
                repo.mergedLast,
                repo.mergedFirst,
                repo.squash
              ],
              firstParent: [repo.pushed, repo.rebaseLast, repo.rebaseFirst, repo.mergeCommit, repo.squash],
              messages: ['pushed', 'rebased-2', 'rebased-1', 'Merged', 'merged-2', 'merged-1', 'Squashed']
            },
            behind: { commits: [], firstParent: [], messages: [] }
          })
        })
      )
  )

  it.effect('lists what base has that head lacks behind', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository

        const history = yield* readCommitHistory(repo.dir, { base: 'hotfix', head: 'main' })

        expect(history.mergeBase).toBe(repo.previous)
        expect(history.behind).toEqual({ commits: [repo.hotfix], firstParent: [repo.hotfix], messages: ['hotfix'] })
        expect(history.ahead.commits).toHaveLength(7)
      })
    )
  )

  it.effect('finds nothing either way between a commit and itself', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository

        const history = yield* readCommitHistory(repo.dir, { base: repo.squash, head: 'main~4' })

        expect(history).toEqual({
          base: repo.squash,
          head: repo.squash,
          mergeBase: repo.squash,
          ahead: { commits: [], firstParent: [], messages: [] },
          behind: { commits: [], firstParent: [], messages: [] }
        })
      })
    )
  )

  it.effect("reads each commit's whole message, footers too", () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        const git = (...args: string[]) => runCommand('git', ['-C', repo.dir, ...args])

        yield* git('commit', '--quiet', '--allow-empty', '-m', 'feat: drop v1', '-m', 'BREAKING CHANGE: v1 is gone')

        const history = yield* readCommitHistory(repo.dir, { base: 'main~1', head: 'main' })

        expect(history.ahead.messages).toEqual(['feat: drop v1\n\nBREAKING CHANGE: v1 is gone'])
      })
    )
  )

  it.effect('fails naming a revision that names no commit', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository

        const failure = yield* Effect.flip(readCommitHistory(repo.dir, { base: 'previous', head: 'no-such-branch' }))

        expect(failure.message).toContain('`no-such-branch` names no commit')
      })
    )
  )

  it.effect('fails naming how far apart revisions are that differ by more commits than a comparison reads', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository

        const failure = yield* Effect.flip(readCommitHistory(repo.dir, { base: 'hotfix', head: 'main' }, 7))

        expect(failure.message).toBe('`hotfix` and `main` differ by 8 commits, more than the 7 a comparison reads')
      })
    )
  )

  it.effect('fails for revisions that share no history', () =>
    run(
      Effect.gen(function* () {
        const repo = yield* repository
        const git = (...args: string[]) => runCommand('git', ['-C', repo.dir, ...args])

        yield* git('checkout', '--quiet', '--orphan', 'unrelated')
        yield* git('commit', '--quiet', '--allow-empty', '-m', 'unrelated')

        const failure = yield* Effect.flip(readCommitHistory(repo.dir, { base: 'main', head: 'unrelated' }))

        expect(failure.message).toContain('`main` and `unrelated` share no history')
      })
    )
  )
})
