import { bracketsOf, endsLine, layoutTokens, restyled, startsLine, type LayoutToken } from './layout-tokens'
import { indentationOf, listTextColumn, nestingOf } from './nesting'
import { statementsOf } from './statements'

/** An extended regular expression for a line that opens or closes a conflict git marked with markers 'size' long. */
export const conflictMarker = (size: number) => '^(' + '<'.repeat(size) + '<?|' + '>'.repeat(size) + '>?)( |$)'

/** The 1-based lines of a conflict, from its opening marker to its closing one. */
export type ConflictRegion = { readonly start: number; readonly end: number }

/**
 * The conflicts in 'marked', a file as git wrote it with conflict markers 'size' long. Two renames to one path nest
 * markers one longer inside theirs; a line inside a conflict that looks like its opening marker is its content.
 */
export const conflictRegions = (marked: string, size: number): readonly ConflictRegion[] => {
  const marker = new RegExp(conflictMarker(size))
  const regions: ConflictRegion[] = []
  let open: { readonly start: number; readonly length: number; nested: number } | undefined

  marked.split('\n').forEach((line, index) => {
    const found = marker.exec(line)?.[1]

    if (found === undefined) return

    const opens = found.startsWith('<')

    if (open === undefined) {
      if (opens) open = { start: index + 1, length: found.length, nested: 0 }
    } else if (found.length > open.length) open.nested += opens ? 1 : -1
    else if (!opens && open.nested === 0) {
      regions.push({ start: open.start, end: index + 1 })
      open = undefined
    }
  })

  return regions
}

/** What each 0-based line of a conflict in 'lines' is: a marker, or a line of one of the versions between them. */
const conflictLines = (lines: readonly string[], conflicts: readonly ConflictRegion[]) => {
  const parts = new Map<number, 'marker' | 'branch' | 'base' | 'target'>()

  for (const { start, end } of conflicts) {
    const size = /^<*/.exec(lines[start - 1] ?? '')?.[0].length ?? 0
    let version: 'branch' | 'base' | 'target' = 'branch'

    for (let line = start - 1; line < end; line += 1) {
      const marker = /^(<+|\|+|=+|>+)(?: |$)/.exec(lines[line] ?? '')?.[1]

      parts.set(line, marker !== undefined && marker.length >= size ? 'marker' : version)

      if (marker?.length !== size) continue

      if (marker.startsWith('|')) version = 'base'
      else if (marker.startsWith('=')) version = 'target'
    }
  }

  return parts
}

type Hunk = {
  readonly oldStart: number
  readonly oldCount: number
  readonly newStart: number
  readonly newCount: number
}

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

const hunksOf = (diff: string) =>
  diff.split('\n').flatMap((line): Hunk[] => {
    const header = hunkHeader.exec(line)

    return header === null
      ? []
      : [
          {
            oldStart: Number(header[1]),
            oldCount: Number(header[2] ?? 1),
            newStart: Number(header[3]),
            newCount: Number(header[4] ?? 1)
          }
        ]
  })

/** The 0-based lines from 'from' up to 'to' that one side of a hunk holds; git counts an empty side from the line before. */
const linesFrom = (start: number, count: number) => {
  const from = count === 0 ? start : start - 1

  return { from, to: from + count }
}

/** How many tokens from 'removed[from]' and 'added[to]' agree up to the first end of a line in both, if they do. */
const agreeingLength = (removed: readonly LayoutToken[], from: number, added: readonly LayoutToken[], to: number) => {
  for (let at = 0; removed[from + at]?.text === added[to + at]?.text && added[to + at] !== undefined; at += 1)
    if (endsLine(removed, from + at) && endsLine(added, to + at)) return at + 1

  return 0
}

/** The most lines that start alike a line is compared with, so a long hunk of repeated lines stays cheap. */
const mostCandidates = 64

/** The 'most' of the ascending 'positions' nearest to 'to'. */
const nearest = (positions: readonly number[], to: number, most: number) => {
  if (positions.length <= most) return positions

  let [low, high] = [0, positions.length - most]

  while (low < high) {
    const middle = (low + high) >> 1

    if (to - (positions[middle] ?? 0) > (positions[middle + most] ?? 0) - to) low = middle + 1
    else high = middle
  }

  return positions.slice(low, low + most)
}

const holdsCode = (line: string) => /[\w$'"\x60]/.test(line)

const isTableRow = (line: string | undefined) => line?.trimStart().startsWith('|') === true

/** The 0-based lines of the Markdown table that holds 'length' rows from 'line'. */
const tableAround = (lines: readonly string[], line: number, length: number) => {
  let [top, bottom] = [line, line + length - 1]

  while (isTableRow(lines[top - 1])) top -= 1

  while (isTableRow(lines[bottom + 1])) bottom += 1

  return { top, bottom }
}

/** Lines of 'merged' from 'wasLine' laid out again as lines of 'resolved' from 'isLine', the tokens 'start' on. */
type Run = {
  readonly wasStart: number
  readonly start: number
  readonly length: number
  readonly was: readonly string[]
  readonly is: readonly string[]
  readonly wasLine: number
  readonly isLine: number
}

/** How much deeper 'run' is than it was; 0 too where it swapped tabs and spaces, which no edit asks for. */
const shiftOf = (run: Run) => {
  const [was, is] = [indentationOf(run.was[0]), indentationOf(run.is[0])]

  return was.startsWith(is) || is.startsWith(was) ? is.length - was.length : 0
}

/** The index of the first of 'tokens' on each line, and one past the last line. */
const lineStartsOf = (tokens: readonly LayoutToken[], lines: number) => {
  const starts: number[] = []
  let at = 0

  for (let line = 0; line <= lines; line += 1) {
    while ((tokens[at]?.line ?? Number.POSITIVE_INFINITY) < line) at += 1
    starts.push(at)
  }

  return starts
}

/**
 * The tokens of 'added' that are not in 'removed', as indexes of the resolved file from 'addedStart', an empty span
 * where code was only removed, and the merged tokens replaced, from 'replacedFrom' of the merged file. A hunk that changes code twice reads as one
 * change from the first to the last.
 */
const codeChange = (
  removed: readonly LayoutToken[],
  removedStart: number,
  added: readonly LayoutToken[],
  addedStart: number
) => {
  let prefix = 0

  while (prefix < removed.length && prefix < added.length && removed[prefix]?.text === added[prefix]?.text) prefix += 1

  if (prefix === removed.length && prefix === added.length) return undefined

  let suffix = 0

  while (
    suffix < removed.length - prefix &&
    suffix < added.length - prefix &&
    removed[removed.length - 1 - suffix]?.text === added[added.length - 1 - suffix]?.text
  )
    suffix += 1

  return {
    from: addedStart + prefix,
    to: addedStart + added.length - suffix,
    replacedFrom: removedStart + prefix,
    replaced: removed.slice(prefix, removed.length - suffix)
  }
}

type CodeChange = NonNullable<ReturnType<typeof codeChange>>

/** Where 'part' first is in 'tokens' at or after 'from', if it is. */
const indexOfTokens = (tokens: readonly LayoutToken[], part: readonly LayoutToken[], from: number) => {
  for (let at = from; at + part.length <= tokens.length; at += 1)
    if (part.every((token, offset) => tokens[at + offset]?.text === token.text)) return at

  return undefined
}

/** The changes of code in a hunk, apart where lines git merged between two conflicts kept their code. */
const codeChanges = (
  removed: readonly LayoutToken[],
  removedStart: number,
  added: readonly LayoutToken[],
  addedStart: number,
  inConflict: (token: LayoutToken) => boolean
) => {
  const changes: CodeChange[] = []
  let [from, to] = [0, 0]

  const changeUpTo = (removedEnd: number, addedEnd: number) => {
    const change = codeChange(
      removed.slice(from, removedEnd),
      removedStart + from,
      added.slice(to, addedEnd),
      addedStart + to
    )

    if (change !== undefined) changes.push(change)
  }

  const conflicting = removed.map(inConflict)
  const lastConflict = conflicting.lastIndexOf(true)

  for (let at = conflicting.indexOf(true); at < lastConflict; at += 1) {
    const start = at

    while (conflicting[at] === false) at += 1

    const between = removed.slice(start, at)

    if (!between.some(token => holdsCode(token.text))) continue

    const found = indexOfTokens(added, between, to)

    if (found === undefined) continue

    changeUpTo(start, found)
    from = at
    to = found + between.length
  }

  changeUpTo(removed.length, added.length)

  return changes
}

/**
 * Whether 'token' carries on the expression 'before' ends, such as a method call or an operator. At the start of a line
 * a '<' opens an element, and in YAML and Markdown a mark opens an item.
 */
const continuesExpression = (before: LayoutToken | undefined, token: LayoutToken | undefined, path: string) =>
  before !== undefined &&
  token !== undefined &&
  before.separator !== ';' &&
  /^(?:[.?:&|+\-*/%<>=]|=>)$/.test(token.text) &&
  (token.line === before.lastLine || (token.text !== '<' && !/\.(?:ya?ml|mdx?)$/.test(path)))

/**
 * The open brackets of 'tokens' whose contents a formatter may lay out again for 'changes': those a change is in, out to
 * a block of statements that holds other code, and the calls of an expression a change in 'continuing' continues.
 */
const affectedBrackets = (
  tokens: readonly LayoutToken[],
  changes: readonly CodeChange[],
  continuing: ReadonlySet<CodeChange>
) => {
  const { enclosing, closes, opens } = bracketsOf(tokens)
  const affected = new Set<number>()

  const holdsStatements = (opener: number) =>
    tokens[opener]?.text === '{' &&
    (tokens[opener - 1]?.text === '=>' || tokens[opener - 1]?.text === ')') &&
    endsLine(tokens, opener)

  const holdsOtherStatements = (opener: number, change: CodeChange) =>
    holdsStatements(opener) && (change.from > opener + 1 || change.to < (closes.get(opener) ?? tokens.length))

  const affectAround = (at: number, change: CodeChange) => {
    for (let opener = enclosing[at]; opener !== undefined; opener = enclosing[opener]) {
      affected.add(opener)

      if (holdsOtherStatements(opener, change)) return
    }
  }

  const isName = (at: number) => /^[\w$]+$/.test(tokens[at]?.text ?? '')

  const closesBlock = (opener: number) =>
    tokens[opener]?.text === '{' && (isName(opener - 1) || /^[)\]]$/.test(tokens[opener - 1]?.text ?? ''))

  /** The bracket of the call a chain makes before the one at 'opener', unless a statement starts between them. */
  const callBefore = (opener: number) => {
    let at = opener

    while (!(startsLine(tokens, at) && tokens[at]?.text !== '.')) {
      at -= 1

      if (!isName(at) && tokens[at]?.text !== '.') return tokens[at]?.separator === ';' ? undefined : opens.get(at)
    }

    return undefined
  }

  for (const change of changes) {
    for (let at = change.from; at < change.to; at += 1) if (closes.has(at)) affected.add(at)

    affectAround(change.from, change)

    if (change.to > change.from) affectAround(change.to - 1, change)

    if (!continuing.has(change)) continue

    const last = opens.get(change.from - 1)

    // Nothing continues a block: a mark on the line after one starts the next statement or CSS rule.
    if (last === undefined || (closesBlock(last) && startsLine(tokens, change.from))) continue

    for (let opener: number | undefined = last; opener !== undefined; opener = callBefore(opener)) affected.add(opener)
  }

  return { enclosing, opens, affected }
}

/**
 * Whether 'resolved' reformats a line git merged in 'merged': a run of lines outside its 'conflicts' whose code came back
 * laid out otherwise in one hunk of 'diff', a 'git diff -U0' of the two. Lines taken as they are from 'otherSide', the
 * side git did not put in place, are not reformatted. An edit makes the repository's own formatter wrap, join or indent
 * the lines around it, so those are excused; it never changes their quotes or arrow parentheses, and their semicolons
 * and trailing commas only beside the edit.
 */
export const reformatsMergedLines = (input: {
  readonly path: string
  readonly merged: string
  readonly conflicts: readonly ConflictRegion[]
  readonly resolved: string
  readonly diff: string
  readonly otherSide?: string
}) => {
  const merged = input.merged.split('\n')
  const resolved = input.resolved.split('\n')
  const otherSide = new Set(input.otherSide?.split('\n'))
  const inConflict = (line: number) => input.conflicts.some(region => region.start <= line && line <= region.end)
  const mergedTokens = layoutTokens(merged, input.path)
  const resolvedTokens = layoutTokens(resolved, input.path)
  const mergedStarts = lineStartsOf(mergedTokens, merged.length)
  const resolvedStarts = lineStartsOf(resolvedTokens, resolved.length)

  const hunks = hunksOf(input.diff).map(hunk => {
    const was = linesFrom(hunk.oldStart, hunk.oldCount)
    const is = linesFrom(hunk.newStart, hunk.newCount)
    const removedStart = mergedStarts[was.from] ?? 0
    const removed = mergedTokens.slice(removedStart, mergedStarts[was.to])
    const addedStart = resolvedStarts[is.from] ?? 0
    const added = resolvedTokens.slice(addedStart, resolvedStarts[is.to])

    return {
      was,
      is,
      removed,
      removedStart,
      added,
      addedStart,
      changes: codeChanges(removed, removedStart, added, addedStart, token => inConflict(token.line + 1))
    }
  })

  const changes = hunks.flatMap(hunk => hunk.changes)
  const conflictPart = conflictLines(merged, input.conflicts)

  const continuing = new Set(
    changes.filter(({ from, to, replaced, replacedFrom }) => {
      const firstReplaced = replaced.find(token => conflictPart.get(token.line) !== 'marker')

      return (
        continuesExpression(mergedTokens[replacedFrom - 1], firstReplaced, input.path) ||
        (to > from && continuesExpression(resolvedTokens[from - 1], resolvedTokens[from], input.path))
      )
    })
  )

  const { enclosing, opens, affected } = affectedBrackets(resolvedTokens, changes, continuing)

  const hunkOfLine = new Map(
    hunks.flatMap((hunk, index) =>
      Array.from({ length: hunk.is.to - hunk.is.from }, (_, line) => [hunk.is.from + line, index] as const)
    )
  )

  const linesOf = (change: CodeChange) => ({
    first: resolvedTokens[change.from]?.line ?? resolved.length,
    last: resolvedTokens[Math.max(change.from, change.to - 1)]?.lastLine ?? resolved.length
  })

  const changedLines = new Set(
    changes.flatMap(({ from, to }) => resolvedTokens.slice(from, to).flatMap(token => [token.line, token.lastLine]))
  )

  const replacedLines = new Set([
    ...conflictPart.keys(),
    ...changes.flatMap(({ replaced }) => replaced.flatMap(token => [token.line, token.lastLine]))
  ])

  const resolvedNesting = nestingOf({ path: input.path, lines: resolved, tokens: resolvedTokens })

  // The two versions of a conflict nest what follows it each in its own way.
  const mergedVersions = (['branch', 'target'] as const).map(version => {
    const skips = (line: number) => (conflictPart.get(line) ?? version) !== version
    const kept = mergedTokens.flatMap((token, at) => (skips(token.line) ? [] : [at]))
    const indexes = new Map(kept.map((at, index) => [at, index]))

    const statementAt = statementsOf(
      mergedTokens.filter(token => !skips(token.line)),
      merged
    )

    return {
      nesting: nestingOf({ path: input.path, lines: merged, tokens: mergedTokens, skips }),
      statementAt: (at: number) => statementAt(indexes.get(at) ?? -1)
    }
  })

  const resolvedStatementAt = statementsOf(resolvedTokens, resolved)

  /** Whether 'run' moved in with levels gained around it since 'aroundMerged', or out with levels lost. */
  const movedWithLevels = (run: Run, aroundMerged: readonly number[]) => {
    const levels = (resolvedNesting(run.isLine)?.length ?? 0) - aroundMerged.length

    return levels !== 0 && Math.sign(levels) === Math.sign(shiftOf(run))
  }

  /** Lines moved in or out as an edit put a condition, function or wrapper around them or took it away. */
  const nestedAgain = (run: Run) => {
    const around = resolvedNesting(run.isLine)
    const shift = shiftOf(run)

    if (shift === 0 || around === undefined) return false

    return mergedVersions.some(({ nesting }) => {
      const aroundMerged = nesting(run.wasLine)

      if (
        aroundMerged === undefined ||
        !(around.some(line => changedLines.has(line)) || aroundMerged.some(line => replacedLines.has(line)))
      )
        return false

      if (around.length !== aroundMerged.length) return movedWithLevels(run, aroundMerged)

      const [column, mergedColumn] = [
        listTextColumn(resolved[around[0] ?? -1]),
        listTextColumn(merged[aroundMerged[0] ?? -1])
      ]

      return column !== undefined && mergedColumn !== undefined && column - mergedColumn === shift
    })
  }

  /**
   * Markdown table rows padded again, as a formatter does to a table whose cells changed or whose rows git merged at
   * different widths.
   */
  const tablePaddedAgain = (run: Run) => {
    if (!run.is.every(isTableRow)) return false

    const table = tableAround(resolved, run.isLine, run.is.length)
    const mergedRows = tableAround(merged, run.wasLine, run.was.length)
    const widths = new Set(merged.slice(mergedRows.top, mergedRows.bottom + 1).map(row => row.trimEnd().length))

    return (
      widths.size > 1 ||
      changes.some(change => {
        const { first, last } = linesOf(change)

        return first <= table.bottom && last >= table.top
      })
    )
  }

  const wrappedAgain = (run: Run) => {
    const { start, length } = run

    const hasMoved = mergedVersions.some(({ nesting }) => {
      const aroundMerged = nesting(run.wasLine)

      return aroundMerged !== undefined && movedWithLevels(run, aroundMerged)
    })

    const statement = resolvedStatementAt(start)

    // An edit elsewhere can move a statement, but does not lay it out again.
    if (!hasMoved && mergedVersions.some(({ statementAt }) => statementAt(run.wasStart) === statement)) return false

    for (let at = start; at < start + length; at += 1) if (affected.has(opens.get(at) ?? at)) return true

    for (let opener = enclosing[start]; opener !== undefined; opener = enclosing[opener]) {
      const line = resolvedTokens[opener]?.line ?? -1
      const hunk = hunks[hunkOfLine.get(line) ?? -1]

      if (hunk === undefined) return false

      if (affected.has(opener) || hunk.changes.some(change => change.from <= opener)) return true
    }

    return false
  }

  /** Blank lines dropped beside one that stays, which no edit asks for; in a template literal they are data. */
  const collapsesBlankLines = ({ was, is, removedStart }: (typeof hunks)[number]) => {
    const isBlank = (line: string | undefined) => line?.trim() === ''

    return (
      is.from === is.to &&
      merged.slice(was.from, was.to).every(isBlank) &&
      (isBlank(merged[was.from - 1]) || (isBlank(merged[was.to]) && was.to < merged.length - 1)) &&
      (mergedTokens[removedStart - 1]?.lastLine ?? -1) < was.from
    )
  }

  return hunks.some(hunk => {
    if (collapsesBlankLines(hunk)) return true

    const { removed, removedStart, added, addedStart } = hunk
    const lineStarts = new Map<string, number[]>()

    added.forEach((token, at) => {
      if (!startsLine(resolvedTokens, addedStart + at)) return

      const alike = lineStarts.get(token.text)

      if (alike === undefined) lineStarts.set(token.text, [at])
      else alike.push(at)
    })

    return removed.some((token, from) => {
      if (!startsLine(mergedTokens, removedStart + from)) return false

      const expected = Math.round((from * added.length) / removed.length)

      return nearest(lineStarts.get(token.text) ?? [], expected, mostCandidates).some(to => {
        const length = agreeingLength(removed, from, added, to)
        const [last, lastAdded, first] = [removed[from + length - 1], added[to + length - 1], added[to]]

        if (last === undefined || lastAdded === undefined || first === undefined) return false

        const run: Run = {
          wasStart: removedStart + from,
          start: addedStart + to,
          length,
          was: merged.slice(token.line, last.lastLine + 1),
          is: resolved.slice(first.line, lastAdded.lastLine + 1),
          wasLine: token.line,
          isLine: first.line
        }

        if (
          run.was.join('\n') === run.is.join('\n') ||
          run.is.every(line => otherSide.has(line)) ||
          !run.was.some((line, offset) => holdsCode(line) && !inConflict(token.line + 1 + offset))
        )
          return false

        const isRestyled = removed
          .slice(from, from + length)
          .some(
            (was, offset) =>
              !inConflict(was.line + 1) &&
              restyled(mergedTokens, removedStart + from + offset, resolvedTokens, addedStart + to + offset)
          )

        return isRestyled || !(nestedAgain(run) || tablePaddedAgain(run) || wrappedAgain(run))
      })
    })
  })
}
