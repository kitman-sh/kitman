import { type AgentStepWorkUnit } from '@kitman/core'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import { type AgentStepRun } from './agent-step-executor'
import { runCommand } from './command'
import {
  agentStepExecutor,
  committed,
  forge,
  KitmanAnswer,
  repositoryConfig,
  services,
  signOffs,
  submitted,
  work
} from './agent-step-executor.test-support'

describe('agentStepExecutor', () => {
  describe('an applyChange Step', () => {
    type Merged =
      | 'merge commit'
      | 'squash'
      | 'rebase'
      | 'fast-forward'
      | 'fast-forward of a synced head'
      | 'squash of a head that picked a fix from main'
      | 'squash of a head that picked the fix main last committed'
      | 'squash of a head that picked the fix main last committed after its last commit'
      | 'rebase of a head that picked a fix from main'
      | 'rebase of a head that picked the fix main last committed'
      | 'squash after main picked its first commit'
      | 'squash after main picked its first commit and moved on'
      | 'rebase of a head that picked a fix main merged'
      | 'rebase of a head stacked on one rebased before main moved on'
      | 'rebase of a head committed ahead of the forge'
      | 'rebase of a head with only its first commit ahead of the forge'
      | 'rebase of a newer head that inserted and appended commits'
      | 'rebase of a newer head that reworded its last commit'
      | 'rebase of a newer head committed ahead of the forge that appended a commit'
      | 'rebase of a newer head committed ahead of the forge that inserted and appended commits'
      | 'rebase of a newer head committed ahead of the forge that dropped a commit and appended one'

    /** A clone of a new forge to write history in. With a `date`, git commits at that date. */
    const history = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const origin = yield* forge
      const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-replica-' })
      const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-elsewhere-' })

      const gitAt = (date: string | undefined, ...args: string[]) =>
        Effect.map(
          runCommand(
            'git',
            ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', ...args],
            date === undefined ? {} : { env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }
          ),
          out => out.trim()
        )

      const git = (...args: string[]) => gitAt(undefined, ...args)

      /** Keeps the commits' own author date, as git does. */
      const pickAt = (date: string, ...commits: string[]) =>
        runCommand(
          'git',
          ['-C', elsewhere, '-c', 'user.name=Else', '-c', 'user.email=else@example.test', 'cherry-pick', ...commits],
          { env: { GIT_COMMITTER_DATE: date } }
        )

      const commit = (file: string, content: string, message: string, date?: string) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(`${elsewhere}/${file}`, content)
          yield* git('add', '--all')
          yield* gitAt(date, 'commit', '--quiet', '-m', message)

          return yield* git('rev-parse', 'HEAD')
        })

      yield* runCommand('git', ['clone', '--quiet', origin, elsewhere])

      return { origin, rootDir, git, gitAt, pickAt, commit }
    })

    /**
     * A forge whose `main` merged a ChangeRequest from `feature` as `how`, after `main` moved on with a file of its own
     * unless it last committed a fix. `release` forked before both, and holds `releaseFeature` as FEATURE.md when given,
     * to conflict with the change. `head` is the head Kitman recorded, which a newer head's merge leaves behind.
     */
    const mergedChange = (how: Merged, releaseFeature?: string) =>
      Effect.gen(function* () {
        const { origin, rootDir, git, commit } = yield* history

        yield* git('checkout', '--quiet', '-b', 'release')

        if (releaseFeature !== undefined) yield* commit('FEATURE.md', releaseFeature, 'release has its own')

        yield* git('push', '--quiet', 'origin', 'release')
        yield* git('checkout', '--quiet', '-b', 'feature', 'main')

        const stacked = how === 'rebase of a head stacked on one rebased before main moved on'
        const dropped = how.endsWith('that dropped a commit and appended one')
        const parent = stacked ? yield* commit('PARENT.md', 'parent\n', 'parent') : undefined

        if (dropped) yield* commit('DROPPED.md', 'dropped\n', 'dropped')

        const ahead = how.includes('ahead of the forge') ? '2099-01-01T00:00:00Z' : undefined
        const mainPicksFirst = how.startsWith('squash after main picked its first commit')

        // A pick in the second of its original cannot be told from the head's pick of it.
        const first = yield* commit(
          'FEATURE.md',
          'one\n',
          'feature one',
          mainPicksFirst ? '2020-01-01T00:00:00Z' : ahead
        )

        const fixLast = how.includes('picked the fix main last committed')
        const pickedLast = how.endsWith('after its last commit')

        const pickMainFix = Effect.gen(function* () {
          yield* git('checkout', '--quiet', 'main')
          const fix = yield* commit('FIX.md', 'fixed\n', 'main fix', '2020-01-01T00:00:00Z')
          yield* git('checkout', '--quiet', 'feature')
          yield* git('cherry-pick', fix)
        })

        if (how.endsWith('of a head that picked a fix from main') || (fixLast && !pickedLast)) yield* pickMainFix

        if (how === 'rebase of a head that picked a fix main merged') {
          yield* git('checkout', '--quiet', '-b', 'fix', 'main')
          const fix = yield* commit('FIX.md', 'fixed\n', 'merged fix', '2020-01-01T00:00:00Z')
          yield* git('checkout', '--quiet', 'main')
          yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge fix', 'fix')
          yield* git('checkout', '--quiet', 'feature')
          yield* git('cherry-pick', fix)
        }

        let head = yield* commit(
          'FEATURE.md',
          'one\ntwo\n',
          'feature two',
          how.includes('committed ahead of the forge') ? ahead : undefined
        )

        if (pickedLast) {
          yield* pickMainFix
          head = yield* git('rev-parse', 'HEAD')
        }

        yield* git('push', '--quiet', 'origin', 'feature')

        let recorded = head

        if (how.endsWith('that inserted and appended commits')) {
          yield* git('reset', '--quiet', '--hard', first)
          yield* commit('MID.md', 'mid\n', 'inserted')
          yield* git('cherry-pick', recorded)
          yield* commit('THIRD.md', 'third\n', 'appended')
          head = yield* git('rev-parse', 'HEAD')
        }

        if (how.endsWith('that appended a commit')) {
          yield* commit('THIRD.md', 'third\n', 'appended')
          head = yield* git('rev-parse', 'HEAD')
        }

        if (dropped) {
          yield* git('reset', '--quiet', '--hard', 'main')
          yield* git('cherry-pick', first, recorded)
          yield* commit('THIRD.md', 'third\n', 'appended')
          head = yield* git('rev-parse', 'HEAD')
        }

        if (how === 'rebase of a newer head that reworded its last commit') {
          yield* git('commit', '--quiet', '--amend', '-m', 'feature two, reworded')
          head = yield* git('rev-parse', 'HEAD')
        }

        yield* git('checkout', '--quiet', 'main')

        if (parent !== undefined) {
          yield* commit('EARLIER.md', 'before the parent\n', 'main moves on before the parent')
          yield* git('cherry-pick', parent)
        }

        if (how !== 'fast-forward' && !fixLast) yield* commit('OTHER.md', 'only on main\n', 'main moves on')

        if (how === 'fast-forward of a synced head') {
          yield* git('checkout', '--quiet', 'feature')
          yield* git('merge', '--quiet', '--no-ff', '-m', 'Sync main', 'main')
          head = yield* git('rev-parse', 'HEAD')
          recorded = head
          yield* git('push', '--quiet', 'origin', 'feature')
          yield* git('checkout', '--quiet', 'main')
          yield* git('merge', '--quiet', '--ff-only', 'feature')
        }

        if (how === 'merge commit') yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature')

        if (mainPicksFirst) yield* git('cherry-pick', first)

        if (how.endsWith('and moved on')) yield* commit('LATER.md', 'later\n', 'main moves on after the pick')

        if (how === 'squash' || how.startsWith('squash ')) {
          // Both sides added FEATURE.md when main picked its first commit, so the squash takes the head's.
          yield* git('merge', '--quiet', '--squash', '-X', 'theirs', 'feature')
          yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        }

        if (how === 'rebase') yield* git('cherry-pick', first, head)

        // A forge's rebase drops the head's pick of a commit the target already has.
        if (
          how === 'rebase of a head that picked a fix from main' ||
          how === 'rebase of a head that picked a fix main merged' ||
          how === 'rebase of a head that picked the fix main last committed'
        )
          yield* git('cherry-pick', first, head)

        if ((stacked || how.includes('ahead of the forge')) && !how.startsWith('rebase of a newer head'))
          yield* git('cherry-pick', first, head)

        if (how.startsWith('rebase of a newer head')) yield* git('cherry-pick', `main..${head}`)

        if (how === 'fast-forward') yield* git('merge', '--quiet', '--ff-only', 'feature')

        yield* git('push', '--quiet', 'origin', 'main')

        const onMain = (file: string, content: string, message: string) =>
          Effect.andThen(commit(file, content, message), git('push', '--quiet', 'origin', 'main'))

        return {
          origin,
          rootDir,
          git,
          commit,
          revision: yield* git('rev-parse', 'HEAD'),
          head: recorded,
          first,
          onMain
        }
      })

    const applyStep = (
      origin: string,
      change: NonNullable<AgentStepWorkUnit['applyChange']>,
      onto: 'release' | 'main' = 'release'
    ) => work(origin, { id: 'attempt-2', stepKey: 'apply', baseRevision: `origin/${onto}`, applyChange: change })

    const runBranch = (origin: string) =>
      Effect.map(runCommand('git', ['-C', origin, 'rev-parse', 'refs/heads/kitman/run/run-1']), out => out.trim())

    const fileAt = (origin: string, revision: string, file: string) =>
      Effect.exit(runCommand('git', ['-C', origin, 'show', `${revision}:${file}`]))

    const noAgent: AgentStepRun = () => Effect.die('no agent should start')

    it.effect.each([['merge commit'], ['squash'], ['rebase']] as const)(
      'applies a ChangeRequest merged as a %s to another branch with no agent, as the same change',
      ([how]) =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange(how)

          const applied = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: noAgent
          })(applyStep(origin, { revision, head }))

          if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

          expect(applied.appliedChange).toEqual({ status: 'applied', revision: applied.revision, clean: true })
          expect(yield* runBranch(origin)).toBe(applied.revision)
          expect(yield* fileAt(origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('one\ntwo\n'))
          expect(Exit.isFailure(yield* fileAt(origin, applied.revision, 'OTHER.md'))).toBe(true)

          expect(yield* runCommand('git', ['-C', origin, 'rev-list', '--count', `release..${applied.revision}`])).toBe(
            '1\n'
          )
          expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%an <%ae>', applied.revision])).toBe(
            'Else <else@example.test>\n'
          )
          expect(yield* signOffs(origin, applied.revision)).toEqual([])
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.live.each([
      ['applies cleanly', undefined],
      ['an agent settles', 'release\n']
    ] as const)("signs off a change that %s when the base branch's file asks for it", ([, releaseFeature]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', releaseFeature)

        yield* committed(origin, 'main', { 'kitman.config.ts': repositoryConfig('{ signOff: true }') })

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/FEATURE.md`, 'release\none\ntwo\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(applied.appliedChange).toMatchObject({ status: 'applied', clean: releaseFeature === undefined })
        expect(yield* signOffs(origin, applied.revision)).toEqual(['Kitman <runner@kitman.invalid>'])
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('names each commit a rebase replayed in the one commit that applies them', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('rebase')

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        const message = yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%B', applied.revision])

        expect(message).toContain(`Apply 2 commits up to ${revision}`)
        expect(message).toContain('- feature one\n- feature two')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fetches a head no branch holds any more, as when the merged branch was deleted', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash')

        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/pull/1/head', head])
        yield* runCommand('git', ['-C', origin, 'branch', '--quiet', '-D', 'feature'])

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        expect(applied).toMatchObject({ status: 'completed', appliedChange: { status: 'applied', clean: true } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect("fails when Kitman refuses the fetch of the change's head, rather than call the head unreadable", () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash')

        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/pull/1/head', head])
        yield* runCommand('git', ['-C', origin, 'branch', '--quiet', '-D', 'feature'])

        let asked = 0

        const failure = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          // The checkout's own fetch is allowed; the head's is the next one.
          forgeAccess: () =>
            Effect.suspend(() =>
              ++asked === 1
                ? Effect.undefined
                : Effect.fail(new KitmanAnswer({ message: 'Not held', code: 'stale_lease', status: 409 }))
            ),
          runAgent: noAgent
        })(applyStep(origin, { revision, head })).pipe(Effect.flip)

        expect(failure).toMatchObject({ name: 'ForgeAccessRefused', code: 'stale_lease', message: 'Not held' })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fetches a merge revision no branch holds any more, as when its target was deleted', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash')

        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/kept/1', revision])
        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/heads/main', `${revision}^`])

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        expect(applied).toMatchObject({ status: 'completed', appliedChange: { status: 'applied', clean: true } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([['fast-forward'], ['fast-forward of a synced head']] as const)(
      'fails a %s, which leaves nothing that says where the change starts',
      ([how]) =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange(how)

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: noAgent
          })(applyStep(origin, { revision, head }))

          expect(result).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining('merged by fast-forward')
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['squash of a head that picked a fix from main'],
      ['squash of a head that picked the fix main last committed'],
      ['squash of a head that picked the fix main last committed after its last commit'],
      ['rebase of a head that picked a fix from main'],
      ['rebase of a head that picked a fix main merged'],
      ['rebase of a head that picked the fix main last committed']
    ] as const)('applies the %s, which main committed first, without the fix', ([how]) =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange(how)

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(applied.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(yield* fileAt(origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('one\ntwo\n'))
        expect(Exit.isFailure(yield* fileAt(origin, applied.revision, 'FIX.md'))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails a fast-forward whose recorded head is older than the merge revision', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, first } = yield* mergedChange('fast-forward')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head: first }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('merged by fast-forward')
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails a rebase whose recorded head is older than the commits it replayed, applying none of them', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, first } = yield* mergedChange('rebase')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head: first }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('cannot tell which commits are the change')
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    const notInOrder = "not all of the head's own commits in order"
    const copiedFirst = 'committed before their copies on the head'
    const copiesBelow = 'The target holds copies of the own commits of the head'

    it.effect.each([
      ['rebase of a head stacked on one rebased before main moved on', notInOrder],
      ['rebase of a head committed ahead of the forge', copiedFirst],
      ['rebase of a head with only its first commit ahead of the forge', copiedFirst],
      ['rebase of a newer head that inserted and appended commits', copiesBelow],
      ['rebase of a newer head that reworded its last commit', copiesBelow],
      ['rebase of a newer head committed ahead of the forge that appended a commit', copiesBelow],
      ['rebase of a newer head committed ahead of the forge that inserted and appended commits', copiesBelow],
      ['rebase of a newer head committed ahead of the forge that dropped a commit and appended one', copiesBelow],
      ['squash after main picked its first commit', copiesBelow],
      ['squash after main picked its first commit and moved on', copiesBelow]
    ] as const)('fails a %s, applying none of its commits rather than its tip alone', ([how, reason]) =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange(how, 'one\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: noAgent
        })(applyStep(origin, { revision, head }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining(reason)
        })
        expect(Exit.isFailure(yield* Effect.exit(runBranch(origin)))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([['merge commit'], ['squash'], ['rebase']] as const)(
      'commits nothing to a branch that already has a change merged as a %s',
      ([how]) =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange(how)

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: noAgent
          })(applyStep(origin, { revision, head }, 'main'))

          expect(result).toMatchObject({ status: 'completed', revision, appliedChange: { status: 'already' } })
          expect(yield* runBranch(origin)).toBe(revision)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect(
      'reverts the change out of a branch that has it, and finds a branch that never had it already without',
      () =>
        Effect.gen(function* () {
          const { origin, rootDir, revision, head } = yield* mergedChange('merge commit')
          const executor = agentStepExecutor({ rootDir, heartbeat: () => Effect.succeed(submitted), runAgent: noAgent })

          const reverted = yield* executor(applyStep(origin, { revision, head, revert: true }, 'main'))

          if (reverted.status !== 'completed' || reverted.revision === undefined)
            return yield* Effect.die('not reverted')

          expect(reverted.appliedChange).toEqual({ status: 'applied', revision: reverted.revision, clean: true })
          expect(Exit.isFailure(yield* fileAt(origin, reverted.revision, 'FEATURE.md'))).toBe(true)
          expect(yield* fileAt(origin, reverted.revision, 'OTHER.md')).toEqual(Exit.succeed('only on main\n'))
          expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%s', reverted.revision])).toBe(
            'Revert "Merge feature"\n'
          )

          const never = yield* executor(
            work(origin, {
              id: 'attempt-3',
              stepKey: 'apply',
              baseRevision: 'origin/release',
              branch: 'kitman/run/run-2',
              applyChange: { revision, head, revert: true }
            })
          )

          expect(never).toMatchObject({ status: 'completed', appliedChange: { status: 'already' } })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([[true], [false]] as const)(
      'has the agent settle a conflicting revert, and commits it only when it answers applied (%s)',
      ([answeredApplied]) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const { origin, rootDir, revision, head, onMain } = yield* mergedChange('squash')
          yield* onMain('FEATURE.md', 'one\ntwo\nthree\n', 'main builds on the feature')
          const main = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'main'])).trim()

          const result = yield* agentStepExecutor({
            rootDir,
            heartbeat: () => Effect.succeed({ ...submitted, outputMerged: answeredApplied }),
            runAgent: (_work, worktree, session) =>
              Effect.gen(function* () {
                expect(session.notes?.join('\n')).toContain(`Kitman's revert of ${revision}: it conflicts`)
                yield* fs.writeFileString(`${worktree}/FEATURE.md`, 'three\n')

                return { status: 'finished' as const }
              })
          })(applyStep(origin, { revision, head, revert: true }, 'main'))

          if (result.status !== 'completed' || result.revision === undefined) return yield* Effect.die('not completed')

          if (!answeredApplied) {
            expect(result.revision).toBe(main)
            expect(result).not.toHaveProperty('appliedChange')

            return
          }

          expect(result.appliedChange).toEqual({ status: 'applied', revision: result.revision, clean: false })
          expect(yield* fileAt(origin, result.revision, 'FEATURE.md')).toEqual(Exit.succeed('three\n'))
          expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%s', result.revision])).toBe(
            'Revert "Feature, squashed"\n'
          )
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('has the agent settle a conflict in its files, and commits them as it left them', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', 'release\n')
        const notes: (readonly string[] | undefined)[] = []

        const applied = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
          runAgent: (_work, worktree, session) =>
            Effect.gen(function* () {
              notes.push(session.notes)
              expect(yield* fs.readFileString(`${worktree}/FEATURE.md`)).toContain('<<<<<<< ')
              yield* fs.writeFileString(`${worktree}/FEATURE.md`, 'release\none\ntwo\n')

              return { status: 'finished' as const }
            })
        })(applyStep(origin, { revision, head }))

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(notes).toEqual([
          [
            [
              `Kitman's cherry-pick of ${revision}: it conflicts, and stays uncommitted until you answer.`,
              '- FEATURE.md: it holds conflict markers.',
              'Answer applied and Kitman commits these files as you leave them, a file you deleted as deleted; answer conflict and Kitman puts the branch back as it was.'
            ].join('\n')
          ]
        ])
        expect(applied.appliedChange).toEqual({ status: 'applied', revision: applied.revision, clean: false })
        expect(yield* fileAt(origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('release\none\ntwo\n'))
        expect(yield* runCommand('git', ['-C', origin, 'log', '-1', '--format=%s', applied.revision])).toBe(
          'Feature, squashed\n'
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('leaves the branch as it was when the agent cannot settle the conflict', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', 'release\n')
        const release = (yield* runCommand('git', ['-C', origin, 'rev-parse', 'release'])).trim()

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: (_work, worktree) =>
            fs
              .writeFileString(`${worktree}/FEATURE.md`, 'half settled\n')
              .pipe(Effect.as({ status: 'finished' as const }))
        })(applyStep(origin, { revision, head }))

        expect(result).toMatchObject({ status: 'completed', revision: release })
        expect(result).not.toHaveProperty('appliedChange')
        expect(yield* runBranch(origin)).toBe(release)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('fails the attempt and leaves the branch as it was when the agent answers applied over a marker', () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash', 'release\n')

        const result = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
          runAgent: () => Effect.succeed({ status: 'finished' as const })
        })(applyStep(origin, { revision, head }))

        expect(result).toMatchObject({
          status: 'failed',
          failureSummary: expect.stringContaining('left conflict markers in FEATURE.md')
        })
        // A failed attempt pushes nothing to the Run's branch.
        expect(Exit.isFailure(yield* Effect.exit(runBranch(origin)))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    const noon = '2026-01-01T12:00:00Z'
    const ahead = '2099-01-01T00:00:00Z'

    const pushed = (git: (...args: string[]) => ReturnType<typeof runCommand>, ...branches: string[]) =>
      Effect.andThen(git('push', '--quiet', 'origin', 'main', ...branches), git('rev-parse', 'main'))

    const applyOnto = (
      forged: { readonly origin: string; readonly rootDir: string },
      change: { readonly revision: string; readonly head: string; readonly revert?: boolean },
      onto: 'release' | 'main' = 'release'
    ) =>
      agentStepExecutor({
        rootDir: forged.rootDir,
        heartbeat: () => Effect.succeed(submitted),
        runAgent: noAgent
      })(applyStep(forged.origin, change, onto))

    it.effect.each([
      ['between its own commits, in the same second', ['one', 'fix 1', 'two'], noon],
      ['after its own commits, in the same second', ['one', 'two', 'fix 1'], noon],
      ['two fixes after its own commits', ['one', 'two', 'fix 1', 'fix 2'], '2020-01-01T00:00:00Z'],
      ['two fixes after its own commits, in the same second', ['one', 'two', 'fix 1', 'fix 2'], noon]
    ] as const)('applies a squash right above the fix its head picked %s', ([, head, fixedAt]) =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, gitAt, pickAt, commit } = forged
        const fixes = new Map<string, string>()

        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('branch', 'feature', 'main')

        for (const fix of head.filter(name => name.startsWith('fix')))
          fixes.set(fix, yield* commit(`${fix}.md`, `${fix}\n`, fix, fixedAt))

        yield* git('checkout', '--quiet', 'feature')

        for (const name of head) {
          const fix = fixes.get(name)

          if (fix === undefined) yield* commit(`${name}.md`, `${name}\n`, name, noon)
          else yield* pickAt(noon, fix)
        }

        yield* git('checkout', '--quiet', 'main')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* gitAt(noon, 'commit', '--quiet', '-m', 'squashed')

        const revision = yield* pushed(git, 'feature')
        const applied = yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die(applied)

        const changed = yield* runCommand('git', [
          '-C',
          forged.origin,
          'diff',
          '--name-only',
          'release',
          applied.revision
        ])

        expect(changed).toBe('one.md\ntwo.md\n')
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['dropped its first commit and appended one', ahead, ['two', 'three']],
      ['wrote its last two commits anew', ahead, ['one', 'two, anew', 'three, anew'], ['one', 'two', 'three']],
      ['appended two commits', ahead, ['one', 'two', 'three', 'four']],
      ['reworded its last commit', ahead, ['one', 'two, reworded']],
      ['wrote its last commit anew', ahead, ['one', 'two, anew'], ['one', 'two']],
      ['reworded its last commit in the same second', noon, ['one', 'two, reworded']]
    ] as const)(
      'fails a rebase of a newer head that %s, rather than apply part of it',
      ([, committedAt, newer, recorded = ['one', 'two']]) =>
        Effect.gen(function* () {
          const forged = yield* history
          const { git, gitAt, pickAt, commit } = forged

          yield* git('push', '--quiet', 'origin', 'main:release')
          yield* git('checkout', '--quiet', '-b', 'feature')

          const own = new Map<string, string>()

          for (const name of recorded) own.set(name, yield* commit(`${name}.md`, `${name}\n`, name, committedAt))

          const head = yield* git('rev-parse', 'HEAD')

          yield* git('checkout', '--quiet', 'main')
          yield* commit('OTHER.md', 'other\n', 'main moves on', noon)

          for (const name of newer) {
            const original = own.get(name)

            if (original !== undefined) yield* pickAt(noon, original)
            else if (name.endsWith('reworded')) {
              yield* pickAt(noon, 'feature')
              yield* gitAt(noon, 'commit', '--quiet', '--amend', '-m', name)
            } else {
              const [file = name] = name.split(',')
              yield* commit(`${file}.md`, `${file}\n`, name, noon)
            }
          }

          const revision = yield* pushed(git, 'feature')

          expect(yield* applyOnto(forged, { revision, head })).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining('cannot tell which commits are the change')
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect(
      "fails a squash after the target picked one of the head's own commits, rather than leave that one out",
      () =>
        Effect.gen(function* () {
          const forged = yield* history
          const { git, pickAt, commit } = forged

          yield* git('push', '--quiet', 'origin', 'main:release')
          yield* git('checkout', '--quiet', '-b', 'feature')
          const one = yield* commit('one.md', 'one\n', 'one', noon)
          yield* commit('two.md', 'two\n', 'two', noon)
          yield* git('checkout', '--quiet', 'main')
          yield* pickAt('2026-01-01T12:00:01Z', one)
          yield* git('merge', '--quiet', '--squash', 'feature')
          yield* git('commit', '--quiet', '-m', 'squashed')

          const revision = yield* pushed(git, 'feature')

          expect(yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining(copiesBelow)
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('applies every commit of a rebase whose messages hold control characters', () =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* commit('one.md', 'one\n', 'one\x1e with a record\x1f and a field separator')
        yield* commit('two.md', 'two\n', 'two\n\n\x1e\n\nmore')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'other\n', 'main moves on')
        yield* git('cherry-pick', 'main..feature')

        const revision = yield* pushed(git, 'feature')
        const applied = yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(yield* fileAt(forged.origin, applied.revision, 'one.md')).toEqual(Exit.succeed('one\n'))
        expect(yield* fileAt(forged.origin, applied.revision, 'two.md')).toEqual(Exit.succeed('two\n'))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['merge commit', true],
      ['squash', true],
      ['squash', false],
      ['rebase', false]
    ] as const)('applies a %s again on the branch it merged into, once reverted there (named: %s)', ([how, named]) =>
      Effect.gen(function* () {
        const forged = yield* mergedChange(how)
        const { revision, head, git } = forged

        if (named) yield* git('revert', '--no-edit', ...(how === 'merge commit' ? ['-m', '1'] : []), revision)
        else {
          yield* git('rm', '--quiet', 'FEATURE.md')
          yield* git('commit', '--quiet', '-m', 'without the feature')
        }

        yield* pushed(git)

        const applied = yield* applyOnto(forged, { revision, head }, 'main')

        if (applied.status !== 'completed' || applied.revision === undefined) return yield* Effect.die('not applied')

        expect(applied.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(yield* fileAt(forged.origin, applied.revision, 'FEATURE.md')).toEqual(Exit.succeed('one\ntwo\n'))

        yield* git('fetch', '--quiet', 'origin')
        yield* git('push', '--quiet', 'origin', `${applied.revision}:main`)

        const again = yield* applyOnto(forged, { revision, head }, 'main')

        expect(again).toMatchObject({ status: 'completed', appliedChange: { status: 'already' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      [
        'built on',
        ({ onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'uno\ntwo\nthree\n', 'main builds on it')
      ],
      [
        'moved',
        ({ git }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          Effect.andThen(git('mv', 'FEATURE.md', 'MOVED.md'), git('commit', '--quiet', '-m', 'moved'))
      ],
      [
        'reverted and reapplied',
        ({ git, onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          git('revert', '--no-edit', 'HEAD').pipe(
            Effect.andThen(git('revert', '--no-edit', 'HEAD')),
            Effect.andThen(onMain('FEATURE.md', 'uno\ntwo\n', 'main builds on it'))
          )
      ],
      [
        'took out a line of its own with the text of one of the change',
        ({ onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'one\ntwo\ntwo\n', 'main adds its own line').pipe(
            Effect.andThen(onMain('FEATURE.md', 'one\ntwo\n', 'main takes its own line out')),
            Effect.andThen(onMain('FEATURE.md', 'uno\ntwo\n', 'main builds on it'))
          )
      ]
    ] as const)('finds a change the branch since %s already there, starting no agent', ([, then]) =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* then(forged)
        const main = yield* pushed(forged.git)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
          status: 'completed',
          revision: main,
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      [
        'cut a line of it',
        ({ onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'one\n', 'main cuts a line')
      ],
      [
        'removed its file and wrote its own',
        ({ git, onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          git('rm', '--quiet', 'FEATURE.md').pipe(
            Effect.andThen(git('commit', '--quiet', '-m', 'main removes it')),
            Effect.andThen(onMain('FEATURE.md', 'its own\n', 'main writes its own'))
          )
      ],
      [
        'rewrote all of its file, removed it and wrote its own',
        ({ git, onMain }: Effect.Success<ReturnType<typeof mergedChange>>) =>
          onMain('FEATURE.md', 'uno\ndos\n', 'main rewrites it').pipe(
            Effect.andThen(git('rm', '--quiet', 'FEATURE.md')),
            Effect.andThen(git('commit', '--quiet', '-m', 'main removes it')),
            Effect.andThen(onMain('FEATURE.md', 'its own\n', 'main writes its own'))
          )
      ]
    ] as const)('has the agent settle a change after the branch %s by hand', ([, then]) =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* then(forged)
        yield* pushed(forged.git)
        let started = false

        const result = yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }, 'main'))

        expect(started).toBe(true)
        expect(result).not.toMatchObject({ appliedChange: { status: 'already' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a rebase already on a branch that picked each of its commits and built on them', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('rebase')
        const { git, revision, head } = forged

        yield* git('checkout', '--quiet', 'release')
        yield* git('commit', '--quiet', '--allow-empty', '-m', 'release moves on')
        yield* git('cherry-pick', `${revision}~2..${revision}`)
        yield* git('mv', 'FEATURE.md', 'MOVED.md')
        yield* git('commit', '--quiet', '-m', 'moved')
        yield* git('push', '--quiet', 'origin', 'release')

        expect(yield* applyOnto(forged, { revision, head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('has the agent settle a change whose place was rewritten after its revert', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* forged.git('revert', '--no-edit', 'HEAD')
        yield* forged.onMain('FEATURE.md', 'something else\n', 'main writes its own')
        let started = false

        yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }, 'main'))

        expect(started).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('applies a change again after the branch moved its file and cut a line of it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        yield* forged.git('mv', 'FEATURE.md', 'MOVED.md')
        yield* forged.git('commit', '--quiet', '-m', 'moved')
        yield* forged.onMain('MOVED.md', 'one\n', 'main cuts a line')

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'applied' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** The blank line main takes out reads the same as one the change adds. */
    const squashThenOwnBlankCut = (file: string) =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* commit(file, 'a\n\nb\n', 'main writes the file')
        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* commit(file, 'a\n\nb\n\nc\n', 'feature adds c')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* commit(file, 'a\nb\n\nc\n', 'main takes out its own blank line')
        yield* commit(file, 'a\nb\n\nc2\n', 'main builds on c')
        yield* pushed(git, 'feature')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    it.effect.each([['CODE.md'], ['my file']] as const)(
      'finds a change already there after the branch took out its own line with the text of one of it, in %s',
      ([file]) =>
        Effect.gen(function* () {
          const forged = yield* squashThenOwnBlankCut(file)

          expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
            status: 'completed',
            appliedChange: { status: 'already' }
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('has the agent settle a revert in a file whose path has a space, after the branch built on it', () =>
      Effect.gen(function* () {
        const forged = yield* squashThenOwnBlankCut('my file')
        let started = false

        yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head, revert: true }, 'main'))

        expect(started).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([['my file'], ['naïve.md']] as const)(
      'has the agent settle a change after the branch removed the file %s it wrote in',
      ([file]) =>
        Effect.gen(function* () {
          const forged = yield* squashThenOwnBlankCut(file)
          yield* forged.git('rm', '--quiet', '--', file)
          yield* forged.git('commit', '--quiet', '-m', 'main removes the file')
          yield* pushed(forged.git)
          let started = false

          yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }, 'main'))

          expect(started).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** A squash on `main` that adds the file named by `name`'s bytes, which main then replaces with another. */
    const squashThenReplaced = (name: Uint8Array) =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git } = forged
        const quoted = `$'${[...name].map(byte => `\\x${byte.toString(16).padStart(2, '0')}`).join('')}'`
        const top = yield* git('rev-parse', '--show-toplevel')

        // Through the index, which takes the name's bytes as they are: a check's sandbox lost the file the shell named.
        const commitFile = (content: string | undefined, message: string) =>
          Effect.gen(function* () {
            const write =
              content === undefined
                ? `git update-index --force-remove -- ${quoted}`
                : `git update-index --add --cacheinfo 100644 "$(printf %s "$1" | git hash-object -w --stdin)" ${quoted}`

            yield* runCommand('bash', ['-c', `cd "$0" && ${write}`, top, content ?? ''])
            yield* git('commit', '--quiet', '-m', message)
            yield* git('reset', '--hard', '--quiet')
          })

        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* commitFile('feature\n', 'feature adds the file')
        yield* git('checkout', '--quiet', 'main')
        yield* forged.commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* commitFile(undefined, 'main removes the file')
        yield* commitFile('unrelated\n', 'main writes another file there')
        yield* pushed(git, 'feature')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    const unquotedPaths = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.quotePath', GIT_CONFIG_VALUE_0: 'false' }

    /** The Runner's git inherits the process environment. */
    const setEnvironment = (values: Readonly<Record<string, string | undefined>>) => {
      const environment = process.env
      const before = Object.fromEntries(Object.keys(values).map(key => [key, environment[key]]))

      for (const [key, value] of Object.entries(values))
        if (value === undefined) delete environment[key]
        else environment[key] = value

      return before
    }

    const withPathsUnquoted = Effect.acquireRelease(
      Effect.sync(() => setEnvironment(unquotedPaths)),
      before => Effect.sync(() => setEnvironment(before))
    )

    it.effect.each([
      ['with pathspec magic', new TextEncoder().encode(':(note).md'), false, false],
      ['with pathspec magic, reverted', new TextEncoder().encode(':(note).md'), true, false],
      ['that is not UTF-8', Uint8Array.of(0x6e, 0xff, 0x2e, 0x6d, 0x64), false, false],
      ['with an emoji and a tab, unquoted', new TextEncoder().encode('\u{1F600}\tx.md'), false, true]
    ] as const)(
      'has the agent settle a change after the branch replaced the file it added, named %s',
      ([, name, revert, unquoted]) =>
        Effect.gen(function* () {
          if (unquoted) yield* withPathsUnquoted
          const forged = yield* squashThenReplaced(name)
          let started = false

          yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision: forged.revision, head: forged.head, revert }, 'main'))

          expect(started).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect(
      'finds a change already there after the branch moved its file and wrote and removed another at its path',
      () =>
        Effect.gen(function* () {
          const forged = yield* mergedChange('squash')
          yield* forged.git('mv', 'FEATURE.md', 'MOVED.md')
          yield* forged.git('commit', '--quiet', '-m', 'moved')
          yield* forged.commit('FEATURE.md', 'separate\n', 'another file at the old path')
          yield* forged.git('rm', '--quiet', 'FEATURE.md')
          yield* forged.git('commit', '--quiet', '-m', 'the other file goes')
          yield* pushed(forged.git)

          expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
            status: 'completed',
            appliedChange: { status: 'already' }
          })
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a change already there after the branch merged a side branch that removed it, keeping it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        const { git } = forged
        yield* git('checkout', '--quiet', '-b', 'side')
        yield* git('rm', '--quiet', 'FEATURE.md')
        yield* forged.commit('SIDE.md', 'side\n', 'side removes the file')
        yield* git('checkout', '--quiet', 'main')
        yield* forged.commit('FEATURE.md', 'one\ntwo\nthree\n', 'main builds on it')
        yield* git('merge', '--quiet', '--no-edit', 'side').pipe(Effect.ignore)
        yield* git('add', 'FEATURE.md')
        yield* git('commit', '--quiet', '--no-edit')
        yield* pushed(git)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head }, 'main')).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /**
     * A squash on `main` that adds FEATURE.md and a README line; main then edits that line, and `release` merges main.
     * `releaseEdits` has release edit README's top line before the merge, which then conflicts, or after it.
     */
    const releaseMergedMainAfter = (removesFile: boolean, releaseEdits?: 'before' | 'after') =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* commit('README.md', 'top\nbottom\n', 'main has a README')
        yield* git('checkout', '--quiet', '-b', 'release')
        yield* commit('RELEASE.md', 'release\n', 'release moves on')

        if (releaseEdits === 'before') yield* commit('README.md', 'top, release\nbottom\n', 'release edits the top')
        yield* git('checkout', '--quiet', '-b', 'feature', 'main')
        yield* commit('FEATURE.md', 'feature\n', 'feature adds a file')
        yield* commit('README.md', 'top\nfeature line\nbottom\n', 'feature notes it')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')

        if (removesFile) yield* git('rm', '--quiet', 'FEATURE.md')
        yield* commit('README.md', 'top\nfeature line, edited\nbottom\n', 'main edits the line')
        yield* git('checkout', '--quiet', 'release')

        if (releaseEdits === 'before') {
          yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge main', 'main').pipe(Effect.ignore)
          yield* commit('README.md', 'top, release\nfeature line, edited\nbottom\n', 'Merge main')
        } else yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge main', 'main')

        if (releaseEdits === 'after')
          yield* commit('README.md', 'top, release\nfeature line, edited\nbottom\n', 'release edits the top')

        yield* pushed(git, 'feature', 'release')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    it.effect('has the agent settle a change a branch merged in with part of it already removed', () =>
      Effect.gen(function* () {
        const forged = yield* releaseMergedMainAfter(true)
        let started = false

        yield* agentStepExecutor({
          rootDir: forged.rootDir,
          heartbeat: () => Effect.succeed(submitted),
          runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
        })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }))

        expect(started).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['and built on', undefined],
      ['over a conflict of its own and built on', 'before'],
      ['and built on, then edited next to it', 'after']
    ] as const)('finds a change already there that a branch merged in %s', ([, releaseEdits]) =>
      Effect.gen(function* () {
        const forged = yield* releaseMergedMainAfter(false, releaseEdits)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a change already there that a branch merged in one commit at a time, then built on', () =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged

        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('checkout', '--quiet', '-b', 'feature')
        const first = yield* commit('A.md', 'a\n', 'feature adds A')
        yield* commit('B.md', 'b\n', 'feature adds B')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* git('checkout', '--quiet', '-b', 'release', 'origin/release')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge A', first)
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge main', 'main')
        yield* commit('A.md', 'a, edited\n', 'release edits A')
        yield* pushed(git, 'feature', 'release')

        expect(yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /**
     * A merge-commit ChangeRequest of h1 (A.md) and h2 (B.md and a NOTES line); `release` picks h1, a branch off the
     * base picks h2, and `release` merges that branch. Before the merge, `removes` has the branch delete B.md and edit
     * the line, `edits` and `renames` have it build on B.md or move it, and `release edits` has `release` build on A.md.
     */
    const partsFromTwoSides = (then?: 'removes' | 'edits' | 'renames' | 'release edits') =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged
        yield* commit('NOTES.md', 'notes\n', 'main has notes')
        yield* git('push', '--quiet', 'origin', 'main:release')
        yield* git('checkout', '--quiet', '-b', 'feature')
        const h1 = yield* commit('A.md', 'a\n', 'feature adds A')
        yield* commit('B.md', 'b\n', 'feature adds B')
        const h2 = yield* commit('NOTES.md', 'notes\nnote b\n', 'feature notes B')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge feature', 'feature')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* git('checkout', '--quiet', '-b', 'release', 'origin/release')
        yield* git('cherry-pick', '-x', h1)
        yield* git('checkout', '--quiet', '-b', 'x', 'origin/release')
        yield* git('cherry-pick', '-x', `${h1}..${h2}`)

        if (then === 'removes') {
          yield* git('rm', '--quiet', 'B.md')
          yield* commit('NOTES.md', 'notes\nnote b, edited\n', 'x drops B')
        }

        if (then === 'edits') yield* commit('B.md', 'b, edited\n', 'x edits B')

        if (then === 'renames') {
          yield* git('mv', 'B.md', 'C.md')
          yield* git('commit', '--quiet', '-m', 'x moves B')
        }

        yield* git('checkout', '--quiet', 'release')

        if (then === 'release edits') yield* commit('A.md', 'a, edited\n', 'release edits A')
        yield* git('merge', '--quiet', '--no-ff', '-m', 'Merge x', 'x')
        yield* pushed(git, 'feature', 'release')

        return { ...forged, revision, head: yield* git('rev-parse', 'feature') }
      })

    it.effect(
      'has the agent settle a change after a merge took its parts from two sides, one of which removed some',
      () =>
        Effect.gen(function* () {
          const forged = yield* partsFromTwoSides('removes')
          let started = false

          yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed(submitted),
            runAgent: () => Effect.sync(() => ((started = true), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision: forged.revision, head: forged.head }))

          expect(started).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['', undefined],
      [', one of which built on it', 'edits'],
      [', one of which moved it', 'renames'],
      [', after the target side built on it', 'release edits']
    ] as const)('finds a change already there that a merge took in parts from two sides%s', ([, then]) =>
      Effect.gen(function* () {
        const forged = yield* partsFromTwoSides(then)

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('finds a change already there that a branch merged in over a conflict, taking the change', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash', 'its own\n')
        const { git } = forged
        yield* git('checkout', '--quiet', 'release')
        yield* git('merge', '--quiet', '--no-edit', 'main').pipe(Effect.ignore)
        yield* git('checkout', '--quiet', 'main', '--', 'FEATURE.md')
        yield* git('commit', '--quiet', '--no-edit')
        yield* git('push', '--quiet', 'origin', 'release')

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('applies a submodule again after the branch removed it, with no agent', () =>
      Effect.gen(function* () {
        const forged = yield* history
        const { git, commit } = forged
        const pointer = yield* git('rev-parse', 'HEAD')

        yield* git('checkout', '--quiet', '-b', 'feature')
        yield* git('update-index', '--add', '--cacheinfo', `160000,${pointer},sub`)
        yield* git('commit', '--quiet', '-m', 'feature adds a submodule')
        yield* git('checkout', '--quiet', 'main')
        yield* commit('OTHER.md', 'only on main\n', 'main moves on')
        yield* git('merge', '--quiet', '--squash', 'feature')
        yield* git('commit', '--quiet', '-m', 'Feature, squashed')
        const revision = yield* git('rev-parse', 'HEAD')
        yield* git('rm', '--quiet', '--cached', 'sub')
        yield* git('commit', '--quiet', '-m', 'main removes the submodule')
        yield* pushed(git, 'feature')

        const result = yield* applyOnto(forged, { revision, head: yield* git('rev-parse', 'feature') }, 'main')

        expect(result).toMatchObject({ status: 'completed', appliedChange: { status: 'applied' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    /** A squash on `main` that removed a file main added after `release` forked. */
    const removingChange = Effect.gen(function* () {
      const forged = yield* history
      const { git, commit } = forged

      yield* git('push', '--quiet', 'origin', 'main:release')
      const added = yield* commit('OLD.md', 'old\n', 'main adds a file')
      yield* git('checkout', '--quiet', '-b', 'feature')
      yield* commit('OLD.md', 'old, soon gone\n', 'say it goes')
      yield* git('rm', '--quiet', 'OLD.md')
      yield* git('commit', '--quiet', '-m', 'remove the file')
      yield* git('checkout', '--quiet', 'main')
      yield* commit('OTHER.md', 'other\n', 'main moves on')
      yield* git('merge', '--quiet', '--squash', 'feature')
      yield* git('commit', '--quiet', '-m', 'Removed, squashed')
      const revision = yield* pushed(git, 'feature')

      return { ...forged, added, revision, head: yield* git('rev-parse', 'feature') }
    })

    it.effect('finds a removal reverted where its file never was already without it', () =>
      Effect.gen(function* () {
        const forged = yield* removingChange
        const release = (yield* runCommand('git', ['-C', forged.origin, 'rev-parse', 'release'])).trim()

        const result = yield* applyOnto(forged, { revision: forged.revision, head: forged.head, revert: true })

        expect(result).toMatchObject({ status: 'completed', revision: release, appliedChange: { status: 'already' } })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([
      ['cherry-picked', ['cherry-pick']],
      ['cherry-picked with more in it', ['cherry-pick']],
      ['cherry-picked by name with more in it', ['cherry-pick', '--no-commit']],
      ['squashed with another message', ['cherry-pick', '--no-commit']],
      ['merged from the head', ['merge', '--quiet', '--no-edit']]
    ] as const)('reverts a removal the branch got %s', ([how, backport]) =>
      Effect.gen(function* () {
        const forged = yield* removingChange
        const { git, added, commit } = forged

        yield* git('checkout', '--quiet', '-b', 'backport', 'origin/release')

        if (how === 'merged from the head') yield* git(...backport, 'feature')
        else {
          yield* git('cherry-pick', added)
          yield* git(...backport, forged.revision)
        }

        if (how === 'cherry-picked by name with more in it')
          yield* commit('MORE.md', 'more\n', `backport\n\n(cherry picked from commit ${forged.revision})`)

        if (how === 'cherry-picked with more in it') {
          yield* commit('MORE.md', 'more\n', 'more')
          yield* git('reset', '--quiet', '--soft', 'HEAD^')
          yield* git('commit', '--quiet', '--amend', '--no-edit')
        }

        if (how === 'squashed with another message') yield* git('commit', '--quiet', '-m', 'backport')

        yield* commit('LATER.md', 'later\n', 'release moves on')
        yield* git('push', '--quiet', 'origin', 'backport:release')

        const reverted = yield* applyOnto(forged, { revision: forged.revision, head: forged.head, revert: true })

        if (reverted.status !== 'completed' || reverted.revision === undefined) return yield* Effect.die('not reverted')

        expect(reverted.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(yield* fileAt(forged.origin, reverted.revision, 'OLD.md')).toEqual(Exit.succeed('old\n'))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reverts the files of a change that the branch got by hand, with nothing that names it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash')
        const { origin, git, revision, head } = forged

        yield* git('checkout', '--quiet', 'release')
        yield* git('checkout', '--quiet', revision, '--', 'FEATURE.md', 'OTHER.md')
        yield* git('commit', '--quiet', '-m', 'by hand')
        yield* git('push', '--quiet', 'origin', 'release')

        const reverted = yield* applyOnto(forged, { revision, head, revert: true })

        if (reverted.status !== 'completed' || reverted.revision === undefined) return yield* Effect.die('not reverted')

        expect(Exit.isFailure(yield* fileAt(origin, reverted.revision, 'FEATURE.md'))).toBe(true)
        expect(yield* fileAt(origin, reverted.revision, 'OTHER.md')).toEqual(Exit.succeed('only on main\n'))
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reverts a change Kitman itself backported, and finds it reverted the second time', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('rebase')
        const { origin, git, revision, head } = forged

        const onRelease = (id: string, revert: boolean) =>
          Effect.gen(function* () {
            const done = yield* agentStepExecutor({
              rootDir: forged.rootDir,
              heartbeat: () => Effect.succeed(submitted),
              runAgent: noAgent
            })(
              work(origin, {
                id,
                stepKey: 'apply',
                branch: `kitman/run/${id}`,
                baseRevision: 'origin/release',
                applyChange: { revision, head, revert }
              })
            )

            if (done.status !== 'completed' || done.revision === undefined) return yield* Effect.die('not done')
            yield* git('fetch', '--quiet', 'origin')
            yield* git('push', '--quiet', 'origin', `${done.revision}:release`)

            return done
          })

        yield* onRelease('backport', false)
        const reverted = yield* onRelease('revert', true)

        expect(reverted.appliedChange).toMatchObject({ status: 'applied', clean: true })
        expect(Exit.isFailure(yield* fileAt(origin, reverted.revision ?? '', 'FEATURE.md'))).toBe(true)
        expect((yield* onRelease('again', true)).appliedChange).toEqual({ status: 'already' })
        expect((yield* onRelease('backport-again', false)).appliedChange).toMatchObject({ status: 'applied' })
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect('reverts nothing of a change the branch never had, though its own files conflict with it', () =>
      Effect.gen(function* () {
        const forged = yield* mergedChange('squash', 'release\n')

        expect(yield* applyOnto(forged, { revision: forged.revision, head: forged.head, revert: true })).toMatchObject({
          status: 'completed',
          appliedChange: { status: 'already' }
        })
        expect(yield* fileAt(forged.origin, yield* runBranch(forged.origin), 'FEATURE.md')).toEqual(
          Exit.succeed('release\n')
        )
      }).pipe(Effect.scoped, Effect.provide(services))
    )

    it.effect.each([[undefined], ['FEATURE.md conflict-marker-size=9\n']] as const)(
      "finds conflict markers of the size the branch's attributes give, whatever the change makes of them (%s)",
      ([changed]) =>
        Effect.gen(function* () {
          const forged = yield* history
          const { git, commit } = forged

          yield* commit('.gitattributes', 'FEATURE.md conflict-marker-size=3\n', 'short markers')
          yield* git('checkout', '--quiet', '-b', 'release')
          yield* commit('FEATURE.md', 'release\n', 'release has its own')
          yield* git('checkout', '--quiet', '-b', 'feature', 'main')

          if (changed !== undefined) yield* commit('.gitattributes', changed, 'long markers')

          yield* commit('FEATURE.md', 'one\n', 'feature')
          yield* git('checkout', '--quiet', 'main')
          yield* commit('OTHER.md', 'other\n', 'main moves on')
          yield* git('merge', '--quiet', '--squash', 'feature')
          yield* git('commit', '--quiet', '-m', 'Feature, squashed')
          const revision = yield* pushed(git, 'feature', 'release')
          const notes: (readonly string[] | undefined)[] = []

          const result = yield* agentStepExecutor({
            rootDir: forged.rootDir,
            heartbeat: () => Effect.succeed({ ...submitted, outputMerged: true }),
            runAgent: (_work, _worktree, session) =>
              Effect.sync(() => (notes.push(session.notes), { status: 'finished' as const }))
          })(applyStep(forged.origin, { revision, head: yield* git('rev-parse', 'feature') }))

          expect(notes[0]?.join('\n')).toContain('FEATURE.md: it holds conflict markers')
          expect(result).toMatchObject({
            status: 'failed',
            failureSummary: expect.stringContaining('left conflict markers in FEATURE.md')
          })
          expect(Exit.isFailure(yield* Effect.exit(runBranch(forged.origin)))).toBe(true)
        }).pipe(Effect.scoped, Effect.provide(services))
    )
  })
})
