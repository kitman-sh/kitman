import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import { CommandFailed, runCommand } from './command'
import { copyFromCheckout } from './checkout-files'
import { tempDirectoryScoped } from './temp-directory'
import { DANGEROUS_DIRECTORIES, DANGEROUS_FILES } from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js'

/**
 * The one way this package runs git; `checkout-git.test.ts` fails for another.
 *
 * An agent, or a check, writes to a checkout while the Runner's git works in it, and git takes commands from the
 * settings of the repository it finds: hooks, filters, `core.fsmonitor`, `core.sshCommand`. So the Runner notes where a
 * checkout's own repository is as it makes it, and names it to every git from then on, whatever the checkout's `.git`
 * says by then. Nor may git look into a repository nested in the checkout, which it does by starting another git there,
 * under that repository's settings: each command here is one that never does, with the options that see to it. A command
 * that is not here is refused.
 */
const commands = {
  apply: [],
  blame: [],
  bundle: [],
  'cat-file': [],
  'check-attr': [],
  checkout: [],
  'cherry-pick': [],
  clean: [],
  clone: [],
  // Without it git ends a commit of nothing by looking for changes, in nested repositories too.
  commit: ['--allow-empty', '--no-verify'],
  'commit-tree': [],
  config: [],
  diff: ['--ignore-submodules=dirty'],
  'diff-files': ['--ignore-submodules=dirty'],
  fetch: ['--no-recurse-submodules'],
  'fmt-merge-msg': [],
  'for-each-ref': [],
  grep: [],
  'hash-object': [],
  init: [],
  log: [],
  'ls-files': [],
  'ls-remote': [],
  'ls-tree': [],
  'merge-base': [],
  // `git merge` stashes first, which looks into nested repositories; this is the merge it then does.
  'merge-recursive': [],
  'merge-tree': [],
  push: ['--no-verify', '--recurse-submodules=no'],
  'read-tree': [],
  remote: [],
  reset: [],
  'rev-list': [],
  'rev-parse': [],
  revert: [],
  'symbolic-ref': [],
  tag: [],
  'update-index': [],
  'update-ref': [],
  worktree: [],
  'write-tree': []
} as const satisfies Readonly<Record<string, readonly string[]>>

export type GitCommand = keyof typeof commands

/** The commands that reach a remote, the only ones a transport is for. */
const transfers: ReadonlySet<GitCommand> = new Set(['clone', 'fetch', 'ls-remote', 'push'])

const settings = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  // Names every unusual path in ASCII, whatever the Runner's user prefers.
  'core.quotePath=true',
  'submodule.recurse=false',
  'diff.submodule=short',
  'user.name=Kitman',
  'user.email=runner@kitman.invalid',
  // Git's own stall check for an HTTPS remote: a transfer below 1 KB/s for 60 s fails then, not at its time limit.
  // Checked against a server that answers and stops: the clone fails at lowSpeedTime.
  'http.lowSpeedLimit=1000',
  'http.lowSpeedTime=60'
].flatMap(setting => ['-c', setting])

export type GitOptions = {
  readonly env?: Readonly<Record<string, string>>
  readonly timeout?: Duration.Input
  /** Where to check files out to, for a repository with no checkout of its own. */
  readonly workTree?: string
}

export type Git = (command: GitCommand, ...args: readonly string[]) => ReturnType<typeof runCommand>

/** Git over one repository; `with` gives its commands an environment or a time limit. */
export type RepositoryGit = Git & { readonly with: (options: GitOptions) => Git }

const argumentsOf = (command: GitCommand, args: readonly string[]) =>
  Object.hasOwn(commands, command)
    ? Effect.succeed([...settings, command, ...commands[command], ...args])
    : Effect.fail(new CommandFailed({ command: 'git', reason: `the Runner does not run \`git ${command}\`` }))

const environmentOf = (command: GitCommand) => ({
  // A repository may fetch what it lacks as git reads it, one nested in a checkout from where it says.
  GIT_NO_LAZY_FETCH: '1',
  ...(transfers.has(command) ? undefined : { GIT_ALLOW_PROTOCOL: '' })
})

const repositoryGit = (
  located: Effect.Effect<
    { readonly cwd?: string; readonly env?: Readonly<Record<string, string>> },
    CommandFailed,
    never
  >
): RepositoryGit => {
  const run =
    ({ env, timeout, workTree }: GitOptions): Git =>
    (command, ...args) =>
      Effect.gen(function* () {
        const { cwd, env: repository } = yield* located

        return yield* runCommand('git', yield* argumentsOf(command, args), {
          ...(cwd === undefined ? undefined : { cwd }),
          ...(timeout === undefined ? undefined : { timeout }),
          env: {
            ...environmentOf(command),
            ...env,
            ...(workTree === undefined ? undefined : { GIT_WORK_TREE: workTree }),
            ...repository
          }
        })
      })

  return Object.assign(run({}), { with: run })
}

/** Git with no repository: to make one, or to ask a remote. */
export const gitAlone = repositoryGit(Effect.succeed({}))

/** Git over a repository of the Runner's own, such as its clone, where no agent or check may write. */
export const gitIn = (directory: string) => repositoryGit(Effect.succeed({ cwd: directory }))

/** Writes a pack of `commits` and all they reach in the Runner's `clone`, its files' names starting with `prefix`. */
export const packCommits = (clone: string, commits: readonly string[], prefix: string, timeout: Duration.Input) =>
  runCommand('git', [...settings, 'pack-objects', '--quiet', '--revs', '--delta-base-offset', prefix], {
    cwd: clone,
    env: environmentOf('rev-list'),
    bytes: [...commits, ''].join('\n'),
    timeout
  })

/** The ids of the Git LFS objects that `commit` names in the Runner's `clone`; none without Git LFS on this machine. */
export const lfsObjectsOf = (clone: string, commit: string) =>
  runCommand('git', [...settings, 'lfs', 'ls-files', '--long', commit], {
    cwd: clone,
    env: environmentOf('ls-tree')
  }).pipe(
    Effect.map(listed => listed.match(/^[a-f0-9]{64}(?= )/gmu) ?? []),
    Effect.orElseSucceed((): readonly string[] => [])
  )

type Settled = { readonly gitDir: string; readonly commonDir: string }

/** Where the repository of each checkout is, noted before anyone but the Runner could write to the checkout. */
const settled = new Map<string, Settled>()

const settledAt = (worktree: string) =>
  Effect.suspend(() => {
    const at = settled.get(worktree)

    return at === undefined
      ? Effect.fail(new CommandFailed({ command: 'git', reason: `${worktree} is no checkout this Runner made` }))
      : Effect.succeed(at)
  })

const environmentAt = ({ gitDir, commonDir }: Settled, workTree: string) => ({
  GIT_DIR: gitDir,
  GIT_COMMON_DIR: commonDir,
  GIT_WORK_TREE: workTree
})

/**
 * Notes where the repository of the checkout at `worktree` is, for `gitAt`. Call it as the checkout is made: it reads
 * what a later writer to the checkout could change.
 */
export const settleCheckout = (worktree: string) =>
  Effect.gen(function* () {
    const [gitDir = '', commonDir = ''] = (yield* gitIn(worktree)(
      'rev-parse',
      '--path-format=absolute',
      '--git-dir',
      '--git-common-dir'
    )).split('\n')

    settled.set(worktree, { gitDir, commonDir })
  })

/** Forgets the checkouts at and under `directory`, which are gone. */
export const forgetCheckouts = (directory: string) =>
  Effect.sync(() => {
    for (const worktree of settled.keys())
      if (worktree === directory || worktree.startsWith(`${directory}/`)) settled.delete(worktree)
  })

/** Git over the checkout at `worktree`, which an agent or a check may be writing to; it fails for one not settled. */
export const gitAt = (worktree: string) =>
  repositoryGit(Effect.map(settledAt(worktree), at => ({ cwd: worktree, env: environmentAt(at, worktree) })))

/** Gives `use` a git whose index is one of its own for that time: a copy of the checkout's, or an empty one. */
export const withScratchIndex = <A, E, R>(
  worktree: string,
  from: 'copy' | 'empty',
  use: (git: RepositoryGit, index: string) => Effect.Effect<A, E, R>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { gitDir } = yield* settledAt(worktree)
      const index = `${yield* fs.makeTempDirectoryScoped({ directory: gitDir, prefix: 'kitman-index-' })}/index`

      if (from === 'copy') yield* fs.copyFile(`${gitDir}/index`, index)

      const git = repositoryGit(
        Effect.map(settledAt(worktree), at => ({
          cwd: worktree,
          env: { ...environmentAt(at, worktree), GIT_INDEX_FILE: index }
        }))
      )

      return yield* use(git, index)
    })
  )

/** `git` on the bytes of its input and output, one character each: a path need not be UTF-8. */
const gitBytes = (
  at: Settled,
  workTree: string,
  index: string,
  command: GitCommand,
  args: readonly string[],
  input = ''
) =>
  Effect.flatMap(argumentsOf(command, args), given =>
    runCommand('git', given, {
      cwd: workTree,
      env: { ...environmentOf(command), ...environmentAt(at, workTree), GIT_INDEX_FILE: index },
      bytes: input
    })
  )

const nulEnded = (entries: readonly string[]) => entries.map(entry => `${entry}\0`).join('')

const nulSeparated = (output: string) => output.split('\0').filter(entry => entry !== '')

const gitlink = '160000'

const symbolicLink = '120000'

/** What a `-z --raw` diff says changed: each path's mode and id before and after, and an id for none. */
const rawChanges = (output: string) => {
  const fields = output.split('\0')

  return fields.flatMap((field, at) => {
    const [from, to, blob, id = '', status] = field.startsWith(':') ? field.slice(1).split(' ') : []
    const path = fields[at + 1]

    return at % 2 === 0 && blob !== undefined && status !== undefined && path !== undefined
      ? [{ from, to, blob, id, status, path, none: blob.replaceAll(/./gu, '0') }]
      : []
  })
}

/** srt masks these names in the working directory, and leaves an empty file as the mount point where one was absent. */
const srtMaskNames = [...DANGEROUS_FILES, ...DANGEROUS_DIRECTORIES.filter(name => name !== '.git')]

const isUnder = (path: string, names: readonly string[]) =>
  names.some(name => path === name || path.startsWith(`${name}/`))

/**
 * Stages everything in the checkout, as `git add --all` does, but what git ignores, the empty files srt left at its root
 * for its masks, and repositories nested in it: those are left out, and a submodule stays at the commit it was at.
 *
 * It holds while an agent works in the checkout. Git stages a copy of the files that changed, taken without following a
 * link, so what the agent puts in a file's place meanwhile leads neither to a file outside the checkout nor into a
 * nested repository.
 */
export const stageAll = (worktree: string, scratchIndex?: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const at = yield* settledAt(worktree)
      const index = scratchIndex ?? `${at.gitDir}/index`

      const git = (command: GitCommand, args: readonly string[]) => gitBytes(at, worktree, index, command, args)

      // Files whose times alone changed, as in a copied checkout, are not read again.
      yield* git('update-index', ['-q', '--unmerged', '--ignore-submodules', '--refresh'])

      const changed = rawChanges(yield* git('diff-files', ['-z', '--raw', '--no-abbrev']))

      const unmerged = changed.some(({ status }) => status === 'U')
        ? nulSeparated(yield* git('ls-files', ['-z', '--unmerged']))
        : []

      const untracked = nulSeparated(yield* git('ls-files', ['-z', '--others', '--exclude-standard']))
        // A repository nested in the checkout is one entry, and ends in a slash.
        .filter(path => !path.endsWith('/'))

      const moved = new Set(changed.flatMap(({ from, to, path }) => (from === gitlink && to === gitlink ? [path] : [])))

      const paths = [...new Set([...changed.map(({ path }) => path), ...untracked])].filter(path => !moved.has(path))

      const copy = yield* fs.makeTempDirectoryScoped({ directory: at.gitDir, prefix: 'kitman-work-' })
      const tracked = new Map(changed.map(({ path, none }) => [path, none] as const))

      const found = yield* copyFromCheckout(worktree, copy, paths, {
        leaves: (path, { size }) => size === 0 && !tracked.has(path) && isUnder(path, srtMaskNames)
      })

      const without = paths.flatMap(path => {
        const kind = found.get(path)
        const none = tracked.get(path)

        if (kind === 'copied' || none === undefined) return []

        // A submodule both sides of a merge moved: no one can settle it in the checkout, so the version in place stays.
        const [link] = ['2', '3'].flatMap(stage =>
          unmerged.filter(entry => entry.startsWith(`${gitlink} `) && entry.endsWith(` ${stage}\t${path}`))
        )

        return kind === 'directory' && link !== undefined
          ? [`${link.split(' ').slice(0, 2).join(' ')} 0\t${path}`]
          : [`0 ${none}\t${path}`]
      })

      if (without.length > 0)
        yield* gitBytes(at, copy, index, 'update-index', ['-z', '--index-info'], nulEnded(without))

      const copied = paths.filter(path => found.get(path) === 'copied')

      if (copied.length > 0)
        yield* gitBytes(at, copy, index, 'update-index', ['-z', '--add', '--replace', '--stdin'], nulEnded(copied))
    })
  )

/** Whether git may run in `worktree`, as in a checkout this Runner made. */
export const isCheckout = (worktree: string) => Effect.sync(() => settled.has(worktree))

/** The tree of what `stageAll` would stage, without a change to the checkout's index. */
export const checkoutTree = (worktree: string) =>
  withScratchIndex(worktree, 'copy', (scratch, index) =>
    Effect.andThen(
      stageAll(worktree, index),
      Effect.map(scratch('write-tree'), tree => tree.trim())
    )
  )

const partsOf = (path: string) => path.split('/').filter(part => part !== '' && part !== '.')

/** As many links as Linux follows for one path. */
const linksFollowed = 40

/**
 * Whether the link at `path` of a checkout may lead out of it, through the others in `links` too, which has the target
 * of each by its path. The checkout is at `root` for whoever made the links.
 */
const leadsOut = (root: string, path: string, links: ReadonlyMap<string, string>) => {
  const top = partsOf(root)
  const names = [...top, ...partsOf(path)]
  /** The names still to follow, the next one last. */
  const ahead: string[] = []
  let isBelow = false
  const isInside = () => top.every((name, at) => names[at] === name)
  const target = () => (isInside() ? links.get(names.slice(top.length).join('/')) : undefined)

  for (let followed = 0, to = target(); ; to = target()) {
    if (to !== undefined) {
      followed += 1

      if (followed > linksFollowed) return false

      if (to.startsWith('/')) names.length = 0
      else names.pop()
      ahead.push(...partsOf(to).toReversed())
      isBelow = false
    }

    const name = ahead.pop()

    if (name === undefined) return !isInside()

    // What it names before a `..` may be a link git ignores, whose parent is anywhere.
    if (name === '..' && isBelow) return true

    if (name === '..') names.pop()
    else {
      isBelow = true
      names.push(name)
    }
  }
}

/** What `git cat-file --batch` printed for `count` blobs, in order. */
const batchedBlobs = (output: string, count: number) => {
  const contents: string[] = []
  let at = 0

  while (contents.length < count) {
    const start = output.indexOf('\n', at) + 1
    const size = Number(output.slice(at, start).trim().split(' ')[2])
    contents.push(output.slice(start, start + size))
    at = start + size + 1
  }

  return contents
}

/** Git's batches of objects are read at most this many bytes at once, or one larger object alone. */
const largestBatch = 32 * 1024 ** 2

const objectTypes = ['blob', 'tree', 'commit', 'tag'] as const

export type HeldObject = { readonly id: string; readonly type: (typeof objectTypes)[number]; readonly path: string }

/**
 * The objects that `git rev-list --objects` lists for `reach` and whose bytes, one character each, `holds` is true of. The
 * others are added to `passed`, and what is in it is not read again. A path is in such characters too.
 */
export const objectsHolding = (
  worktree: string,
  reach: readonly string[],
  holds: (bytes: string) => boolean,
  passed: Set<string>
) =>
  Effect.gen(function* () {
    const at = yield* settledAt(worktree)

    const git = (command: GitCommand, args: readonly string[], input?: string) =>
      gitBytes(at, worktree, `${at.gitDir}/index`, command, args, input)

    const listed = (yield* git('rev-list', ['--objects', ...reach])).split('\n').flatMap(line => {
      const named = line.indexOf(' ')
      const id = named < 0 ? line : line.slice(0, named)

      return id === '' || passed.has(id) ? [] : [{ id, path: named < 0 ? '' : line.slice(named + 1) }]
    })

    const holding: HeldObject[] = []

    if (listed.length === 0) return holding

    const about = (yield* git(
      'cat-file',
      ['--batch-check=%(objecttype) %(objectsize)'],
      listed.map(({ id }) => `${id}\n`).join('')
    )).split('\n')

    const batches: (HeldObject & { readonly size: number })[][] = []
    let batched = largestBatch

    for (const [index, { id, path }] of listed.entries()) {
      const [named, size] = (about[index] ?? '').split(' ')
      const type = objectTypes.find(known => known === named)

      if (type === undefined)
        return yield* new CommandFailed({ command: 'git', reason: `object ${id} of the checkout cannot be read` })

      if (batched + Number(size) > largestBatch) {
        batches.push([])
        batched = 0
      }

      batched += Number(size)
      batches.at(-1)?.push({ id, path, type, size: Number(size) })
    }

    for (const batch of batches) {
      const output = yield* git('cat-file', ['--batch'], batch.map(({ id }) => `${id}\n`).join(''))

      for (const [index, bytes] of batchedBlobs(output, batch.length).entries()) {
        const object = batch[index]

        if (object === undefined) continue

        if (holds(bytes)) holding.push(object)
        else passed.add(object.id)
      }
    }

    return holding
  })

/** `tree` with what differs from `base` at `out`, and below it, as `base` has it. */
const asInBase = (
  scratch: RepositoryGit,
  git: (command: GitCommand, args: readonly string[], input?: string) => ReturnType<typeof runCommand>,
  tree: string,
  changes: ReturnType<typeof rawChanges>,
  out: ReturnType<typeof rawChanges>
) =>
  Effect.gen(function* () {
    const outPaths = new Set(out.map(({ path }) => path))

    const isAtOrBelowOut = (path: string) =>
      path.split('/').some((_name, at, names) => outPaths.has(names.slice(0, at + 1).join('/')))

    const had = changes.filter(({ blob, none, path }) => blob !== none && isAtOrBelowOut(path))

    yield* scratch('read-tree', tree)
    // What is out goes first, as it is in the way of a directory that `base` has there.
    yield* git(
      'update-index',
      ['-z', '--index-info'],
      nulEnded([
        ...out.map(({ none, path }) => `0 ${none}\t${path}`),
        ...had.map(({ from, blob, path }) => `${from} ${blob}\t${path}`)
      ])
    )

    return (yield* scratch('write-tree')).trim()
  })

/**
 * `tree` with each file that `holds` is true of the content or path of, and that `base` does not have, as `base` has its
 * path. `passed` is as in `objectsHolding`.
 */
export const treeWithout = (
  worktree: string,
  base: string,
  tree: string,
  holds: (bytes: string) => boolean,
  passed: Set<string>
) =>
  withScratchIndex(worktree, 'empty', (scratch, index) =>
    Effect.gen(function* () {
      const at = yield* settledAt(worktree)

      const git = (command: GitCommand, args: readonly string[], input?: string) =>
        gitBytes(at, worktree, index, command, args, input)

      const holding = yield* objectsHolding(worktree, [tree, '--not', `${base}^{tree}`], holds, passed)

      if (holding.length === 0) return tree

      const held = new Set(holding.map(({ id }) => id))

      const changes = rawChanges(
        yield* git('diff', ['-z', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', base, tree])
      )

      const out = changes.filter(({ id, none, path }) => id !== none && (held.has(id) || holds(path)))

      return yield* asInBase(scratch, git, tree, changes, out)
    })
  )

/**
 * `tree` with each link that leads out of the checkout, and that `base` does not have, as `base` has its path, also when
 * that is a directory. The checkout is at `root` for whoever made the links.
 */
export const withoutLinksOut = (worktree: string, root: string, base: string, tree: string) =>
  withScratchIndex(worktree, 'empty', (scratch, index) =>
    Effect.gen(function* () {
      const at = yield* settledAt(worktree)

      const git = (command: GitCommand, args: readonly string[], input?: string) =>
        gitBytes(at, worktree, index, command, args, input)

      /** What each of `links` leads to, by its path. */
      const targetsOf = (links: readonly { readonly id: string; readonly path: string }[]) =>
        Effect.map(git('cat-file', ['--batch'], links.map(({ id }) => `${id}\n`).join('')), output => {
          const targets = batchedBlobs(output, links.length)

          return new Map(links.map(({ path }, link) => [path, targets[link] ?? '']))
        })

      const linksIn = (tree: string) =>
        Effect.map(git('ls-tree', ['-r', '-z', tree]), output =>
          nulSeparated(output).flatMap(entry => {
            const named = entry.indexOf('\t')
            const [mode, , id = ''] = entry.slice(0, named).split(' ')

            return mode === symbolicLink ? [{ id, path: entry.slice(named + 1) }] : []
          })
        )

      const without = (tree: string, through: 'itself' | 'every link') =>
        Effect.gen(function* () {
          const changes = rawChanges(
            yield* git('diff', ['-z', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', base, tree])
          )

          const added = changes.filter(({ to }) => to === symbolicLink)

          if (added.length === 0) return tree

          const targets = yield* targetsOf(through === 'itself' ? added : yield* linksIn(tree))

          const out = added.filter(({ path }) =>
            leadsOut(root, path, through === 'itself' ? new Map([[path, targets.get(path) ?? '']]) : targets)
          )

          if (out.length === 0) return tree

          return yield* asInBase(scratch, git, tree, changes, out)
        })

      // A link to a path that `base` gives back leads there, not where the link that was in its place did.
      return yield* without(yield* without(tree, 'itself'), 'every link')
    })
  )

/** The tree that `base` with `patch` is; it fails for a patch that does not fit, and writes to no checkout. */
export const patchedTree = (worktree: string, base: string, patch: Uint8Array) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = `${yield* tempDirectoryScoped(fs, { prefix: 'kitman-patch-' })}/patch`
      yield* fs.writeFile(file, patch)

      return yield* withScratchIndex(worktree, 'empty', scratch =>
        Effect.gen(function* () {
          yield* scratch('read-tree', base)
          yield* scratch('apply', '--cached', '--whitespace=nowarn', '--no-ignore-whitespace', file)

          return (yield* scratch('write-tree')).trim()
        })
      )
    })
  )

/** Gives a checkout that is as its HEAD has it the files of `tree`, as changes nobody staged. */
export const takeTree = (worktree: string, tree: string) =>
  Effect.gen(function* () {
    const git = gitAt(worktree)
    yield* git('read-tree', '-u', '--reset', tree)
    yield* git('reset', '--quiet')
  })

/**
 * Gives a checkout the change in `patch`, made to its files as they are now, and leaves its index and an open merge
 * alone. The patch may be anyone's, as for `applyPatch`.
 */
export const applyPatchOver = (worktree: string, patch: Uint8Array) =>
  withScratchIndex(worktree, 'copy', (scratch, index) =>
    Effect.gen(function* () {
      yield* stageAll(worktree, index)
      const before = (yield* scratch('write-tree')).trim()
      const after = yield* patchedTree(worktree, before, patch)
      const git = scratch.with({ env: { GIT_LFS_SKIP_SMUDGE: '1' } })
      yield* git('update-index', '-q', '--ignore-submodules', '--refresh')
      yield* git('read-tree', '-m', '-u', before, after)
    })
  )

/**
 * Gives a checkout that is as its HEAD has it the change in `patch`, uncommitted. The patch may be anyone's: git applies
 * it to an index first, so one that does not fit HEAD, or names a path outside the checkout, writes nothing.
 */
export const applyPatch = (worktree: string, patch: Uint8Array) =>
  Effect.scoped(
    Effect.gen(function* () {
      const tree = yield* patchedTree(worktree, 'HEAD', patch)

      // The Git LFS objects of new pointers are not in this repository.
      const git = gitAt(worktree).with({ env: { GIT_LFS_SKIP_SMUDGE: '1' } })
      yield* git('update-index', '-q', '--ignore-submodules', '--refresh')
      yield* git('read-tree', '-m', '-u', 'HEAD', tree)
    })
  )

/**
 * Merges `revision` into the checkout's HEAD, as `git merge` does. A merge that conflicts stays open for
 * `git commit`, and `git reset --hard` ends it. Without a `message` it is the one git gives the last fetch.
 */
export const mergeInto = (
  worktree: string,
  revision: string,
  options: { readonly message?: string; readonly noFastForward?: boolean } = {}
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const git = gitAt(worktree)
    const { gitDir } = yield* settledAt(worktree)
    const ours = (yield* git('rev-parse', 'HEAD')).trim()
    const theirs = (yield* git('rev-parse', '--verify', `${revision}^{commit}`)).trim()

    const bases = (yield* git('merge-base', '--all', ours, theirs).pipe(
      Effect.catchIf(
        failed => failed.reason === 'exit code 1',
        () => Effect.fail(new CommandFailed({ command: 'git', reason: `${ours} and ${theirs} share no history` }))
      )
    ))
      .split('\n')
      .filter(base => base !== '')

    if (bases.includes(theirs)) return { status: 'up_to_date' as const, ours }

    yield* git('update-index', '-q', '--ignore-submodules', '--refresh')

    if (bases.includes(ours) && options.noFastForward !== true) {
      yield* git('read-tree', '-m', '-u', ours, theirs)
      yield* git('update-ref', '--no-deref', '-m', 'merge: Fast-forward', 'HEAD', theirs, ours)

      return { status: 'merged' as const, ours }
    }

    const message = options.message ?? (yield* git('fmt-merge-msg', '-F', `${gitDir}/FETCH_HEAD`)).trim()
    const merged = yield* Effect.exit(git('merge-recursive', ...bases, '--', 'HEAD', theirs))
    const conflicts = Exit.isFailure(merged) && (yield* git('ls-files', '--unmerged')) !== ''

    if (Exit.isFailure(merged) && !conflicts) return yield* Effect.failCause(merged.cause)

    yield* fs.writeFileString(`${gitDir}/MERGE_MSG`, `${message}\n`)
    yield* fs.writeFileString(`${gitDir}/MERGE_HEAD`, `${theirs}\n`)

    if (conflicts) return { status: 'conflicts' as const, ours }

    yield* git('commit', '--quiet', '--no-edit')

    return { status: 'merged' as const, ours }
  })
