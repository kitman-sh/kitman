import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'
import {
  applyOnto,
  applyStep,
  fileAt,
  history,
  mergedChange,
  noAgent,
  pushed,
  runBranch
} from './agent-step-executor.apply-change.test-support'
import {
  afterRetries,
  agentStepExecutor,
  committed,
  forgeRefusing,
  KitmanAnswer,
  repositoryConfig,
  services,
  signOffs,
  submitted,
  work
} from './agent-step-executor.test-support'

describe('agentStepExecutor', () => {
  describe('an applyChange Step', () => {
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

    it.effect("fails when the forge refuses Kitman the change's head, rather than call the head unreadable", () =>
      Effect.gen(function* () {
        const { origin, rootDir, revision, head } = yield* mergedChange('squash')

        yield* runCommand('git', ['-C', origin, 'update-ref', 'refs/pull/1/head', head])
        yield* runCommand('git', ['-C', origin, 'branch', '--quiet', '-D', 'feature'])

        const { layer } = yield* forgeRefusing(`file://${origin}`, Number.POSITIVE_INFINITY, args =>
          args.includes(head)
        )

        const applying = yield* agentStepExecutor({
          rootDir,
          heartbeat: () => Effect.succeed(submitted),
          forgeAccess: () => Effect.succeed({ username: 'oauth2', password: 'secret-token' }),
          runAgent: noAgent
        })(applyStep(origin, { revision, head })).pipe(Effect.flip, Effect.provide(layer), Effect.forkChild)

        expect((yield* afterRetries(applying)).message).toContain("github.com refused Kitman's access to kitman/demo")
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
  })
})
