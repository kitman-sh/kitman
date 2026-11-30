import type { ResolvedChange } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import type { runCommand } from './command'

export type Git = (...args: readonly string[]) => ReturnType<typeof runCommand>

type Commit = {
  readonly sha: string
  readonly parents: readonly string[]
  readonly committed: number
  readonly authored: number
  /** Who wrote it, and when. */
  readonly author: string
  /** `author` and the message, which a rebase or cherry-pick keeps of a commit. */
  readonly identity: string
}

const commitsOf = (git: Git, ...args: readonly string[]) =>
  Effect.map(git('log', '-z', '--format=%H%n%P%n%ct%n%at%n%an%n%ae%n%B', ...args), out =>
    out
      .split('\0')
      .filter(Boolean)
      .map((record): Commit => {
        const [sha = '', parents = '', committed, authored, name = '', email = '', ...message] = record.split('\n')
        const author = `${name}\n${email}\n${authored}`

        return {
          sha,
          parents: parents.split(' ').filter(Boolean),
          committed: Number(committed),
          authored: Number(authored),
          author,
          identity: `${author}\n${message.join('\n').trim()}`
        }
      })
  )

const messageOf = (git: Git, commit: string) => Effect.map(git('log', '-1', '--format=%B', commit), out => out.trim())

const subjectOf = (git: Git, commit: string) => Effect.map(git('log', '-1', '--format=%s', commit), out => out.trim())

const treeOf = (git: Git, revision: string) =>
  Effect.map(git('rev-parse', '--verify', `${revision}^{tree}`), out => out.trim())

/** The full name of `commit` when git has it: a ChangeRequest's own head, or a revision off every branch, may not be. */
const readCommit = <R>(git: Git, commit: string, fetchCommit: (commit: string) => Effect.Effect<void, never, R>) =>
  Effect.gen(function* () {
    const read = Effect.map(Effect.exit(git('rev-parse', '--quiet', '--verify', `${commit}^{commit}`)), exit =>
      Exit.isSuccess(exit) ? exit.value.trim() : undefined
    )

    const known = yield* read

    if (known !== undefined) return known
    yield* fetchCommit(commit)

    return yield* read
  })

const isAncestor = (git: Git, ancestor: string, of: string) =>
  Effect.map(Effect.exit(git('merge-base', '--is-ancestor', ancestor, of)), Exit.isSuccess)

/** The tree that merging two commits leaves, or undefined when they conflict. */
const mergedTree = (git: Git, ours: string, theirs: string) =>
  git('merge-tree', '--write-tree', '--no-messages', ours, theirs).pipe(
    Effect.map((out): string | undefined => out.trim()),
    Effect.catchTag('CommandFailed', failed =>
      /^exit code 1(?::|$)/u.test(failed.reason) ? Effect.undefined : Effect.fail(failed)
    )
  )

/** As `mergedTree`, over the tree of `base`. Its commits stand in for `merge-tree --merge-base`, which git 2.39 lacks. */
const mergedTreeOver = (git: Git, base: string, ours: string, theirs: string) =>
  Effect.gen(function* () {
    const commitOf = (revision: string, ...parent: readonly string[]) =>
      Effect.map(git('commit-tree', `${revision}^{tree}`, ...parent, '-m', 'side'), out => out.trim())

    const root = yield* commitOf(base)

    return yield* mergedTree(git, yield* commitOf(ours, '-p', root), yield* commitOf(theirs, '-p', root))
  })

/** What a merged ChangeRequest changed, as a span of its target's history. */
export type ChangeSpan = {
  readonly base: string
  readonly tip: string
  readonly head: string
  readonly commits: readonly string[]
}

/**
 * Whether `tip` squashes the head, though the target holds copies of other commits of the head: `uncopied` are the rest.
 * A squash brings in all of `uncopied`. The last commit of a newer head's rebase leaves some out, has some below it
 * already, or is one of them reworded, which keeps its author and author date.
 */
const isSquashOf = (
  git: Git,
  input: {
    readonly tip: Commit
    readonly targetSide: string
    readonly head: string
    readonly uncopied: readonly Commit[]
    /** The head's last commit is the only one left, and copies were committed the same second, as in a quick replay. */
    readonly mayBeReworded: boolean
  }
) =>
  Effect.gen(function* () {
    const { tip, uncopied } = input

    if (
      uncopied.some(commit => commit.author === tip.author) &&
      (tip.authored !== tip.committed || input.mayBeReworded)
    )
      return false

    if ((yield* mergedTree(git, tip.sha, input.head)) !== (yield* treeOf(git, tip.sha))) return false

    let held = input.targetSide
    let broughtIn = false

    for (const { sha, parents } of uncopied) {
      const [parent] = parents

      if (parent === undefined) return false

      if ((yield* treeOf(git, sha)) === (yield* treeOf(git, parent))) continue
      const next = yield* mergedTreeOver(git, parent, held, sha)

      if (next === (yield* treeOf(git, held))) return false
      held = next ?? held
      broughtIn = true
    }

    return broughtIn
  })

/**
 * The ChangeRequest's change as one span of the target's history, `base` to `tip`: against the target's side of a
 * merge commit, a squash commit alone, or the commits a rebase replayed, which match the head's own by author, date and
 * message in the head's order, leaving out those the head picked from the target. Refused is what cannot be told apart
 * from part of a change: a fast-forward, a run that misses some of the head's own commits, a copy committed before its
 * original, and a tip above copies of the head's commits that is not shown to be a squash, or that a head commit
 * was committed after.
 */
export const changeSpan = <R>(
  git: Git,
  change: ResolvedChange,
  fetchCommit: (commit: string) => Effect.Effect<void, never, R>
) =>
  Effect.gen(function* () {
    const tip = yield* readCommit(git, change.revision, fetchCommit)

    if (tip === undefined)
      return { refused: `Kitman cannot read the merge revision ${change.revision}, so it cannot apply it` }
    const head = change.head === undefined ? undefined : yield* readCommit(git, change.head, fetchCommit)

    if (head === undefined)
      return {
        refused: `Kitman cannot read the head ${change.head ?? 'of the ChangeRequest'}, so it cannot tell how it was merged`
      }
    const [tipCommit] = yield* commitsOf(git, '-1', tip)
    const [targetSide, ...mergedSides] = tipCommit?.parents ?? []

    if (tipCommit === undefined || targetSide === undefined)
      return { refused: `The merge revision ${tip} is a root commit, which has no change to apply` }

    // The head stays on the target's own line only by fast-forward, even when it is itself a merge of the target.
    if (head === tip || (yield* isAncestor(git, head, targetSide)))
      return {
        refused: `The ChangeRequest was merged by fast-forward as ${tip}, so nothing on its target says where its change starts`
      }

    const tipAlone: ChangeSpan = { base: targetSide, tip, head, commits: [tip] }

    if (mergedSides.length > 0) return tipAlone

    const headCommits = yield* commitsOf(git, '--reverse', '--no-merges', `${tip}..${head}`)
    const sinceHead = yield* commitsOf(git, '--first-parent', `${head}..${tip}`)
    const reachedTarget = yield* commitsOf(git, `${head}..${tip}`)

    const copiesOf = (commit: Commit) => reachedTarget.filter(target => target.identity === commit.identity)

    // A commit the head picked from the target, even one merged in, was committed there first.
    const picked = (commit: Commit | undefined) =>
      commit !== undefined && copiesOf(commit).some(copy => copy.committed < commit.committed)

    const replays: { readonly copy: Commit; readonly original: Commit }[] = []
    let next = headCommits.length - 1

    for (const copy of sinceHead) {
      while (headCommits[next]?.identity !== copy.identity && picked(headCommits[next])) next -= 1
      const original = headCommits[next]

      if (original?.identity !== copy.identity) break
      replays.push({ copy, original })
      next -= 1
    }

    if (replays.length > 0) {
      // A rebase commits its copies after the head's commits; one committed first is a clock ahead or a pick's original.
      if (replays.some(({ copy, original }) => copy.committed < original.committed))
        return {
          refused: `The merge revision ${tip} replays commits of the head ${head} that were committed before their copies on the head, as when the head's clock was ahead of the forge's or the head picked them from the target, so Kitman cannot tell which commits are the change`
        }

      if (next >= 0)
        return {
          refused: `The merge revision ${tip} replays commits of the head ${head}, but not all of the head's own commits in order, so Kitman cannot tell which commits are the change`
        }
      const replayed = replays.map(({ copy }) => copy).toReversed()

      const span: ChangeSpan = {
        base: (yield* git('rev-parse', `${replayed[0]?.sha ?? tip}^`)).trim(),
        tip,
        head,
        commits: replayed.map(commit => commit.sha)
      }

      return span
    }

    const copied = headCommits.filter(commit => copiesOf(commit).length > 0)

    if (copied.length === 0) return tipAlone

    // The forge commits the merge last; a head commit after it had a clock ahead, so `picked` says nothing of it.
    if (headCommits.some(commit => commit.committed > tipCommit.committed))
      return {
        refused: `The target holds copies of the own commits of the head ${head} below the merge revision ${tip}, and the head was committed after it, as when its clock was ahead of the forge's, so Kitman cannot tell which commits are the change`
      }

    const uncopied = headCommits.filter(commit => !copied.includes(commit))
    const copiedLater = copied.some(commit => copiesOf(commit).every(copy => copy.committed > commit.committed))

    if (
      copiedLater ||
      !(yield* isSquashOf(git, {
        tip: tipCommit,
        targetSide,
        head,
        uncopied,
        mayBeReworded:
          uncopied.length === 1 && uncopied[0] === headCommits.at(-1) && copied.some(commit => !picked(commit))
      }))
    )
      return {
        refused: `The target holds copies of the own commits of the head ${head} below the merge revision ${tip}, as when the head is older than the one merged or the target picked them before a squash, so Kitman cannot tell which commits are the change`
      }

    return tipAlone
  })

/** The change's one author, as `git cherry-pick` keeps it; none when its commits differ in theirs. */
export const authorOf = (git: Git, span: ChangeSpan) =>
  Effect.gen(function* () {
    const authors = new Set(
      yield* Effect.forEach(span.commits, commit =>
        Effect.map(git('log', '-1', '--format=%an <%ae>', commit), out => out.trim())
      )
    )

    const [author] = authors

    if (authors.size !== 1 || author === undefined) return []

    return ['--author', author, '--date', (yield* git('log', '-1', '--format=%aI', span.tip)).trim()]
  })

/** The message of the commit that applies, or reverts, the span. */
export const appliedMessage = (git: Git, span: ChangeSpan, revert: boolean) =>
  Effect.gen(function* () {
    const first = span.commits[0] ?? span.tip

    if (span.commits.length === 1)
      return revert
        ? `Revert "${yield* subjectOf(git, span.tip)}"\n\nThis reverts commit ${span.tip}.`
        : `${yield* messageOf(git, span.tip)}\n\n(cherry picked from commit ${span.tip})`

    const subjects = yield* Effect.forEach(span.commits, commit => subjectOf(git, commit))
    const listed = subjects.map(subject => `- ${subject}`).join('\n')

    return revert
      ? `Revert ${span.commits.length} commits up to ${span.tip}\n\n${listed}\n\nThis reverts commits ${first}^..${span.tip}.`
      : `Apply ${span.commits.length} commits up to ${span.tip}\n\n${listed}\n\n(cherry picked from commits ${first}^..${span.tip})`
  })

type Hunk = {
  readonly removedOnly: boolean
  /** The first line it removes, and how many, in the old file. */
  readonly from: number
  readonly count: number
  readonly removed: string[]
  readonly added: string[]
}

type FileDiff = { from: string | undefined; to: string | undefined; deleted: boolean; readonly hunks: Hunk[] }

const cEscapes = new Map([
  ['a', 7],
  ['b', 8],
  ['t', 9],
  ['n', 10],
  ['v', 11],
  ['f', 12],
  ['r', 13]
])

/**
 * A path as a diff names it, quoted as a C string when it holds unusual characters, as one character per byte so that
 * no name that is not UTF-8 changes.
 */
const pathNamed = (named: string) => {
  if (!named.startsWith('"')) return named
  const bytes: number[] = []

  for (let at = 1; at < named.length && named[at] !== '"'; at += 1) {
    const char = String.fromCodePoint(named.codePointAt(at) ?? 0)
    const octal = char === '\\' ? /^[0-7]{3}/u.exec(named.slice(at + 1))?.[0] : undefined

    if (octal !== undefined) {
      bytes.push(Number.parseInt(octal, 8))
      at += 3
    } else if (char === '\\') {
      at += 1
      const escaped = named[at] ?? ''
      bytes.push(cEscapes.get(escaped) ?? escaped.charCodeAt(0))
    } else {
      bytes.push(...new TextEncoder().encode(char))
      at += char.length - 1
    }
  }

  return String.fromCharCode(...bytes)
}

/** A path as `pathNamed` read it, as git takes it in an argument, or undefined when it is not UTF-8. */
const argumentFor = (path: string) => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(path, char => char.charCodeAt(0)))
  } catch {
    return undefined
  }
}

/** Git appends a tab to an unquoted path with a space. */
const sidePath = (named: string, prefix: 'a/' | 'b/') => {
  const path = named.startsWith('"') ? pathNamed(named) : named.replace(/\t$/u, '')

  return path.startsWith(prefix) ? path.slice(prefix.length) : undefined
}

/** The files a `git diff -U0` changed, by path on each side. */
const fileDiffs = (out: string) => {
  const files: FileDiff[] = []
  let file: FileDiff | undefined
  let hunk: Hunk | undefined

  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const both = line.slice('diff --git '.length)
      const half = both.slice(2, 2 + (both.length - 5) / 2)
      const quoted = both.slice(3, 3 + (both.length - 9) / 2)

      const same =
        both === `a/${half} b/${half}`
          ? half
          : both === `"a/${quoted}" "b/${quoted}"`
            ? pathNamed(`"${quoted}"`)
            : undefined

      file = { from: same, to: same, deleted: false, hunks: [] }
      files.push(file)
      hunk = undefined
    } else if (file === undefined) continue
    else if (hunk !== undefined && line.startsWith('-')) hunk.removed.push(line.slice(1))
    else if (hunk !== undefined && line.startsWith('+')) hunk.added.push(line.slice(1))
    else if (line.startsWith('@@ ')) {
      const [, from = '0', count = '1', to] = /^@@ -(\d+)(?:,(\d+))? \+\d+(,\d+)? @@/u.exec(line) ?? []
      hunk = { removedOnly: to === ',0', from: Number(from), count: Number(count), removed: [], added: [] }
      file.hunks.push(hunk)
    } else if (hunk !== undefined) continue
    else if (line.startsWith('deleted file mode')) file.deleted = true
    else if (line.startsWith('rename from ')) file.from = pathNamed(line.slice('rename from '.length))
    else if (line.startsWith('rename to ')) file.to = pathNamed(line.slice('rename to '.length))
    else if (line.startsWith('--- ')) file.from = sidePath(line.slice('--- '.length), 'a/')
    else if (line.startsWith('+++ ')) file.to = sidePath(line.slice('+++ '.length), 'b/')
  }

  return files
}

/** A diff that names every unusual path in ASCII, whatever `core.quotePath` says. */
const diff = (git: Git, ...args: readonly string[]) =>
  git(
    '-c',
    'core.quotePath=true',
    'diff',
    '--no-color',
    '--no-ext-diff',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '-U0',
    ...args
  )

/** The lines the change adds, by file, and its files with none; with `only`, the lines those of its commits add. */
const addedLines = (git: Git, span: ChangeSpan, only?: readonly string[]) =>
  Effect.map(
    Effect.forEach(only?.map(part => [`${part}^`, part] as const) ?? [[span.base, span.tip] as const], ([from, to]) =>
      diff(git, '--no-renames', from, to)
    ),
    outs => {
      const lines = new Map<string, ReadonlySet<string>>()

      for (const file of outs.flatMap(fileDiffs))
        if (file.to !== undefined)
          lines.set(file.to, new Set([...(lines.get(file.to) ?? []), ...file.hunks.flatMap(hunk => hunk.added)]))

      return lines
    }
  )

/** The commits that wrote the lines `ranges` of `path` hold at `revision`. */
const linesWrittenBy = (git: Git, revision: string, path: string, ranges: readonly Hunk[]) =>
  Effect.map(
    git('blame', '--porcelain', ...ranges.flatMap(hunk => ['-L', `${hunk.from},+${hunk.count}`]), revision, '--', path),
    out => new Set(out.split('\n').flatMap(line => /^([0-9a-f]{40,64}) \d+ \d+/u.exec(line)?.[1] ?? []))
  )

/**
 * Whether `commit` takes out part of the change by hand, against `parent`, which holds it: deletes a file of `added`,
 * even one since rewritten, or only removes lines that one of `changeCommits` wrote, with nothing in their place; a
 * line that only reads the same is not the change's. A rename keeps the change, and `added` follows it; an edit of its
 * lines builds on it.
 */
const removesPartOf = (
  git: Git,
  added: Map<string, ReadonlySet<string>>,
  changeCommits: ReadonlySet<string>,
  parent: string,
  commit: string
) =>
  Effect.gen(function* () {
    let removes = false

    for (const file of fileDiffs(yield* diff(git, '-M', parent, commit))) {
      const lines = file.from === undefined ? undefined : added.get(file.from)

      if (file.from === undefined || lines === undefined) continue

      if (file.deleted || file.to !== file.from) {
        added.delete(file.from)

        if (!file.deleted && file.to !== undefined) added.set(file.to, lines)
      }

      if (removes || file.deleted) {
        removes = true
        continue
      }

      const removals = file.hunks.filter(hunk => hunk.removedOnly && hunk.removed.some(line => lines.has(line)))

      if (removals.length === 0) continue
      const path = argumentFor(file.from)

      removes =
        path === undefined ||
        [...(yield* linesWrittenBy(git, parent, path, removals))].some(writer => changeCommits.has(writer))
    }

    return removes
  })

/** Whether `revision` descends from one of `commits`. */
const holdsAny = (git: Git, commits: readonly string[], revision: string) =>
  Effect.gen(function* () {
    for (const commit of commits) if (yield* isAncestor(git, commit, revision)) return true

    return false
  })

/** Whether `revision` descends from a commit that brought in each part. */
const holdsEach = (git: Git, arrivals: ReadonlyMap<string, readonly string[]>, revision: string) =>
  Effect.gen(function* () {
    for (const by of arrivals.values()) if (!(yield* holdsAny(git, by, revision))) return false

    return true
  })

type Held = {
  readonly all: boolean
  readonly some: boolean
  /** The change's added lines by file, as the branch moved them, once it judged a commit against them. */
  readonly added: Map<string, ReadonlySet<string>> | undefined
  readonly changeCommits: ReadonlySet<string>
}

const namedPicks = /\(cherry picked from commits? ([0-9a-f]{40,64})(?:\^\.\.([0-9a-f]{40,64}))?\)/gu

const namedReverts = /This reverts commits? ([0-9a-f]{40,64})(?:\^\.\.([0-9a-f]{40,64}))?/gu

/**
 * How much of the change `branch` holds, going by its history: the commits it shares with the change, the copies it
 * made of them, by identity, by name or as one commit with the `whole` patch, and the reverts of either. With `only`,
 * the change is just those of its commits.
 */
const heldBy = (
  git: Git,
  span: ChangeSpan,
  whole: string,
  branch: string,
  only?: readonly string[]
): Effect.Effect<Held, Effect.Error<ReturnType<Git>>, Effect.Services<ReturnType<Git>>> =>
  Effect.gen(function* () {
    const range = yield* commitsOf(git, '--no-merges', `${span.base}..${span.tip}`)
    const [tip] = yield* commitsOf(git, '-1', span.tip)
    const all = range.length === 0 ? [span.tip] : range.map(commit => commit.sha)
    const parts = only === undefined ? all : all.filter(part => only.includes(part))
    const missing = new Set((yield* git('rev-list', `${span.base}..${span.tip}`, `^${branch}`)).split('\n'))

    const held = new Set((yield* isAncestor(git, span.head, branch)) ? parts : parts.filter(part => !missing.has(part)))

    const effects = new Map<string, { readonly parts: readonly string[]; readonly held: boolean }>()
    const changeCommits = new Set([...parts, span.tip])

    let carried = false

    const put = (by: string, named: readonly string[], now: boolean) => {
      const changed = named.filter(part => parts.includes(part))

      if (changed.length === 0) return
      carried = true

      if (now) changeCommits.add(by)

      effects.set(by, { parts: [...(effects.get(by)?.parts ?? []), ...changed], held: now })

      for (const part of changed) {
        if (now) {
          held.add(part)
          arrivals.get(part)?.push(by)
        } else held.delete(part)
      }
    }

    const partsNamed = (sha: string, end: string | undefined) => {
      if (end !== undefined) return end === span.tip ? parts : []

      return parts.includes(sha) ? [sha] : sha === span.tip ? parts : []
    }

    const samePatch = new Set(
      held.size > 0
        ? []
        : (yield* git(
            'rev-list',
            '--cherry-mark',
            '--right-only',
            '--no-merges',
            `${whole}...${branch}`,
            `^${span.base}`
          ))
            .split('\n')
            .flatMap(line => (line.startsWith('=') ? [line.slice(1)] : []))
    )

    const headOwn = new Set((yield* git('rev-list', `${span.tip}..${span.head}`)).split('\n').filter(Boolean))

    for (const own of headOwn) changeCommits.add(own)
    const firstParents = new Set((yield* git('rev-list', '--first-parent', `${span.tip}..${branch}`)).split('\n'))
    const arrivals = new Map(parts.map(part => [part, held.has(part) ? [part] : []]))
    let present = false
    let added: Map<string, ReadonlySet<string>> | undefined
    let partlyRemoved = false

    for (const commit of yield* commitsOf(git, '--reverse', `${span.tip}..${branch}`)) {
      carried = false
      const wholeCopy = samePatch.has(commit.sha) || (span.commits.length === 1 && commit.identity === tip?.identity)

      const copied = wholeCopy ? parts : range.flatMap(part => (part.identity === commit.identity ? [part.sha] : []))

      put(commit.sha, copied, true)

      for (const [, sha = '', end] of commit.identity.matchAll(namedPicks)) {
        const named = partsNamed(sha, end)
        const effect = effects.get(sha)

        if (named.length > 0) put(commit.sha, named, true)
        else if (effect !== undefined) put(commit.sha, effect.parts, effect.held)
      }

      for (const [, sha = '', end] of commit.identity.matchAll(namedReverts)) {
        const named = partsNamed(sha, end)
        const effect = effects.get(sha)

        if (named.length > 0) put(commit.sha, named, false)
        else if (effect !== undefined) put(commit.sha, effect.parts, !effect.held)
      }

      if (held.size !== parts.length) continue

      const [parent] = commit.parents

      if (carried) {
        partlyRemoved = false
        added = undefined
      } else if (parent !== undefined && firstParents.has(commit.sha) && !headOwn.has(commit.sha)) {
        const before = present || (yield* holdsEach(git, arrivals, parent))

        if (!before && !(yield* holdsEach(git, arrivals, commit.sha))) continue
        present = true

        if (before) {
          added ??= yield* addedLines(git, span, only)

          if (yield* removesPartOf(git, added, changeCommits, parent, commit.sha)) partlyRemoved = true
          continue
        }

        let side: string | undefined

        for (const other of commit.parents.slice(1))
          if (side === undefined && (yield* holdsEach(git, arrivals, other))) side = other

        // A merge that takes in parts from more than one side is judged, part by part, against a side that holds each.
        if (side === undefined) {
          const bySide = new Map<string, string[]>()

          for (const [part, by] of arrivals) {
            let holder: string | undefined

            for (const other of commit.parents)
              if (holder === undefined && (yield* holdsAny(git, by, other))) holder = other

            if (holder !== undefined) bySide.set(holder, [...(bySide.get(holder) ?? []), part])
          }

          added = new Map()

          for (const [holder, held] of bySide) {
            const sideHeld = yield* heldBy(git, span, whole, holder, held)

            for (const own of sideHeld.changeCommits) changeCommits.add(own)
            const sideAdded = sideHeld.added ?? (yield* addedLines(git, span, held))

            if (!sideHeld.all || (yield* removesPartOf(git, sideAdded, changeCommits, holder, commit.sha)))
              partlyRemoved = true

            for (const [path, lines] of sideAdded) added.set(path, new Set([...(added.get(path) ?? []), ...lines]))
          }

          continue
        }

        const sideHeld = yield* heldBy(git, span, whole, side, only)

        for (const own of sideHeld.changeCommits) changeCommits.add(own)
        added = sideHeld.added ?? (yield* addedLines(git, span, only))

        if (!sideHeld.all || (yield* removesPartOf(git, added, changeCommits, side, commit.sha))) partlyRemoved = true
      }
    }

    return { all: held.size === parts.length && !partlyRemoved, some: held.size > 0, added, changeCommits }
  })

/**
 * Whether `branch` needs nothing of a change that git applied, or reverted, in the index with something to show for it.
 * A branch that holds the change and built on it, or moved it, needs no second copy. A branch that never held it has
 * nothing to take out, even where the inverse would put in what the change removed.
 */
export const needsNothing = (
  git: Git,
  input: {
    readonly span: ChangeSpan
    readonly whole: string
    readonly branch: string
    readonly revert: boolean
    readonly clean: boolean
  }
) =>
  Effect.gen(function* () {
    const { span, branch, clean } = input
    const held = yield* heldBy(git, span, input.whole, branch)

    if (input.revert) {
      if (held.some) return false

      if (!clean) return true
      const removed = yield* git('diff', '--cached', '--numstat', '--no-renames', '--diff-filter=a', 'HEAD')

      return removed.split('\n').every(line => line === '' || line.split('\t')[1] === '0')
    }

    if (!held.all) return false

    return (yield* mergedTreeOver(git, span.tip, branch, span.base)) === undefined
  })
