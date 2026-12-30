import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import {
  addRepository,
  ChangeNotBroughtBack,
  checkOut,
  largestPatch,
  lfsObjectsHeld,
  packRepository,
  writeChange
} from '../check-environment'
import { applyPatchOver, checkoutTree, gitAt, isCheckout } from '../checkout-git'
import { endedBy, environmentRoot, type EnvironmentShell, lost } from '../environment-shell'
import type { Snapshot } from '../environment-snapshots'
import { tempDirectoryScoped } from '../temp-directory'
import type { EngineValue } from './engine'

/** Where the agent works; a snapshot has its checkout there too. */
export const stepCheckout = `${environmentRoot}/checkout-1` as const

const repository = `${environmentRoot}/git`

const change = `${stepCheckout}.change` as const

const state = 'checkout-state'

/** The files in which git keeps a merge, pick or revert that is still open. */
const openChangeFiles = ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']

/** The branches of the origin an agent may compare its work with, the newest first. */
const branchesMax = 100

const originPrefix = 'refs/remotes/origin/'

/**
 * Gives the checkout $1 the files of the tree $2, and the index and open merge in $3, if any. Then it notes that tree
 * in $4 for `writeChange`, as what the agent changes. Git takes the files from an index of its own for that, since one
 * with conflicts cannot say what the files are.
 */
const takeState = `set -e
cd "$1"
mkdir "$4"
cp .git/index "$4/index"
GIT_INDEX_FILE=$4/index GIT_LFS_SKIP_SMUDGE=1 git read-tree -m -u HEAD "$2"
GIT_INDEX_FILE=$4/index git ls-files -z --stage >"$4/entries"
: >"$4/before"
if [ -f "$3/index" ]; then
  rm .git/index
  git update-index -z --index-info <"$3/index"
  rm "$3/index"
fi
git update-index -q --refresh >/dev/null || :
if [ -d "$3" ]; then cp -r "$3/." .git/; fi
rm -rf "$3"`

const lines = (output: string) => output.split('\n').filter(line => line !== '')

const indexedBlobs = (entries: string) =>
  entries.split('\0').flatMap(entry => {
    const [mode, id] = entry.split(' ')

    return id === undefined || mode === '160000' ? [] : [id]
  })

/** What the agent needs of the repository at `worktree`, and the state its files are in. */
const readCheckout = (worktree: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const git = gitAt(worktree)
    const revision = (yield* git('rev-parse', 'HEAD')).trim()
    const tree = yield* checkoutTree(worktree)
    const clone = (yield* git('rev-parse', '--path-format=absolute', '--git-common-dir')).trim()
    const gitDir = (yield* git('rev-parse', '--absolute-git-dir')).trim()

    const openChange = (yield* Effect.forEach(openChangeFiles, name =>
      fs.readFileString(`${gitDir}/${name}`).pipe(
        Effect.map(content => [{ name, content }]),
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed([]))
      )
    )).flat()

    const heads = openChange.flatMap(({ name, content }) => (name.endsWith('_HEAD') ? lines(content) : []))
    const isUnmerged = (yield* git('ls-files', '--unmerged')) !== ''
    const index = isUnmerged || heads.length > 0 ? yield* git('ls-files', '-z', '--stage') : undefined

    const defaultBranch = yield* git('symbolic-ref', '--quiet', `${originPrefix}HEAD`).pipe(
      Effect.map(ref => [ref.trim()]),
      Effect.orElseSucceed(() => [])
    )

    const merged = yield* git(
      'for-each-ref',
      '--merged=HEAD',
      '--sort=-committerdate',
      `--count=${branchesMax}`,
      '--format=%(refname)',
      originPrefix
    )

    const [first = 'HEAD', ...others] = [...new Set([...defaultBranch, ...lines(merged)])].flatMap(ref =>
      ref === `${originPrefix}HEAD` ? [] : [ref.slice(originPrefix.length)]
    )

    return {
      revision,
      tree,
      openChange,
      index,
      commits: [revision, ...heads],
      objects: [tree, ...(index === undefined ? [] : indexedBlobs(index))],
      clone,
      branches: [first, ...others] as const
    }
  })

/** Brings a Step's workspace into the Environment, and what the agent made of it back, without what git ignores. */
export const stepCheckoutIn = (engine: EngineValue, shell: EnvironmentShell, environment: string, worktree: string) => {
  const { bringDirectory, own, ownOr } = shell

  const broughtRepository = (from: Snapshot | undefined) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const { revision, tree, openChange, index, commits, objects, clone, branches } = yield* readCheckout(worktree)

      const directory = yield* tempDirectoryScoped(fs, {
        directory: path.dirname(worktree),
        prefix: 'kitman-step-git-'
      })

      const lfsObjects = (yield* lfsObjectsHeld({ clone, commits, directory, branches })).filter(
        ({ name }) => from?.lfsObjects.includes(name) !== true
      )

      yield* packRepository(
        { clone, commits: [...commits, ...objects], directory, branches },
        lfsObjects,
        `${directory}/git`,
        from?.revision
      )
      // Git LFS's objects are links.
      yield* bringDirectory(environment, `${directory}/git`, from === undefined ? 'git' : 'newer', ['--dereference'])

      if (from !== undefined) yield* own(environment, addRepository, `${environmentRoot}/newer`, repository)
      yield* own(environment, checkOut, repository, stepCheckout, revision)

      const files = [...openChange, ...(index === undefined ? [] : [{ name: 'index', content: index }])]
      yield* fs.makeDirectory(`${directory}/${state}`)

      for (const { name, content } of files) yield* fs.writeFileString(`${directory}/${state}/${name}`, content)

      yield* bringDirectory(environment, `${directory}/${state}`, state)
      yield* own(environment, takeState, stepCheckout, tree, `${environmentRoot}/${state}`, change)

      return tree
    }).pipe(Effect.scoped)

  const notBroughtBack = (reason: string) => new ChangeNotBroughtBack({ reason })

  const patchTooLarge = notBroughtBack(`its patch is over ${largestPatch / 1024 ** 2} MiB`)

  const broughtBack = (tree: string) =>
    Effect.gen(function* () {
      const said = yield* ownOr(notBroughtBack)(environment, writeChange, stepCheckout, tree, repository, change).pipe(
        Effect.catchTag('ChangeNotBroughtBack', error =>
          // An Environment that is gone is the failure then.
          Effect.andThen(lost(engine.sample(environment)), Effect.fail(error))
        )
      )

      const size = Number(lines(said).at(-1))

      if (size === 0) return

      if (size > largestPatch) return yield* patchTooLarge

      const patch = yield* engine.readFile(environment, `${change}/patch`, largestPatch).pipe(
        Effect.catchTags({
          EngineUnavailable: endedBy,
          EngineRefused: endedBy,
          EnvironmentLost: endedBy,
          EgressUnavailable: endedBy,
          EnvironmentFileMissing: () => notBroughtBack('its patch is gone'),
          EnvironmentFileTooLarge: () => patchTooLarge
        })
      )

      yield* applyPatchOver(worktree, patch).pipe(
        Effect.mapError(({ message }) => notBroughtBack(`its patch does not apply: ${message}`))
      )
    })

  /** What brings back the changes the agent made to the files of `tree`; without a repository it leaves none. */
  const changedFrom = (tree: string | undefined) => ({
    tree,
    bringBack: tree === undefined ? Effect.void : broughtBack(tree)
  })

  return {
    /** `bringBack` brings the agent's changes back. The workspace may not change on this machine until then. */
    bring: (from?: Snapshot) =>
      Effect.gen(function* () {
        if (yield* isCheckout(worktree)) return changedFrom(yield* broughtRepository(from))

        yield* bringDirectory(environment, worktree, stepCheckout.slice(environmentRoot.length + 1))

        return changedFrom(undefined)
      }),
    /** For an Environment that has the checkout already, as an earlier attempt left it. */
    changedFrom
  }
}
