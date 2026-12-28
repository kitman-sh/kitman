import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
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
import { agentStepExecutor, services, submitted, work } from './agent-step-executor.test-support'

describe('agentStepExecutor', () => {
  describe('an applyChange Step', () => {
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
