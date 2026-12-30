import { type AgentStepWorkUnit } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { type AgentStepRun } from './agent-step-executor'
import { runCommand } from './command'
import { agentStepExecutor, forge, submitted, work } from './agent-step-executor.test-support'

export type Merged =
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
export const history = Effect.gen(function* () {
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
export const mergedChange = (how: Merged, releaseFeature?: string) =>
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
    const first = yield* commit('FEATURE.md', 'one\n', 'feature one', mainPicksFirst ? '2020-01-01T00:00:00Z' : ahead)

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

export const applyStep = (
  origin: string,
  change: NonNullable<AgentStepWorkUnit['applyChange']>,
  onto: 'release' | 'main' = 'release'
) => work(origin, { id: 'attempt-2', stepKey: 'apply', baseRevision: `origin/${onto}`, applyChange: change })

export const runBranch = (origin: string) =>
  Effect.map(runCommand('git', ['-C', origin, 'rev-parse', 'refs/heads/kitman/run/run-1']), out => out.trim())

export const fileAt = (origin: string, revision: string, file: string) =>
  Effect.exit(runCommand('git', ['-C', origin, 'show', `${revision}:${file}`]))

export const noAgent: AgentStepRun = () => Effect.die('no agent should start')

export const pushed = (git: (...args: string[]) => ReturnType<typeof runCommand>, ...branches: string[]) =>
  Effect.andThen(git('push', '--quiet', 'origin', 'main', ...branches), git('rev-parse', 'main'))

export const applyOnto = (
  forged: { readonly origin: string; readonly rootDir: string },
  change: { readonly revision: string; readonly head: string; readonly revert?: boolean },
  onto: 'release' | 'main' = 'release'
) =>
  agentStepExecutor({
    rootDir: forged.rootDir,
    heartbeat: () => Effect.succeed(submitted),
    runAgent: noAgent
  })(applyStep(forged.origin, change, onto))
