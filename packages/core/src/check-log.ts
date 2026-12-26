/** Colour, cursor and other CSI sequences, and OSC sequences such as window titles and hyperlinks. */
// oxlint-disable-next-line no-control-regex
const terminalSequences = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu

/** The padding of a column and its separator, matched once per run of spaces so long runs stay linear. */
const padding = /(?<! ) {2,}([|>]) /u

/** Where a collapsed column can end: before each ` | ` or ` > `. */
const separators = / [|>] /gu

type PaddedColumn = {
  readonly text: string
  readonly width: number
  readonly printed: string
  readonly separator: string
}

/**
 * The first column of `rest` padded before its separator, as `bun run --parallel` pads each command to the widest
 * before ` | ` and gitlab-ci-local or turbo pad a name before ` > `. Its text starts with a non-space and can hold
 * spaces and single separators, as a command with a shell pipe does; it ends at the first run of padding.
 */
const paddedColumn = (rest: string): PaddedColumn | undefined => {
  if (!/^\S/u.test(rest)) return undefined
  const found = padding.exec(rest)

  if (found === null) return undefined
  const [run, separator = ''] = found

  return {
    text: rest.slice(0, found.index),
    width: found.index + run.length - 3,
    printed: rest.slice(0, found.index + run.length),
    separator
  }
}

/** Each column's width, by the printed line up to the end of its text: the text alone can be another job's. */
type ColumnWidths = { readonly byPrefix: Map<string, number>; longest: number }

const columnWidths = (): ColumnWidths => ({ byPrefix: new Map(), longest: 0 })

type Restored = {
  readonly line: string
  readonly learned: readonly (readonly [string, number])[]
}

/**
 * A normalized line as it was printed. A padded column is kept and its width learned; a column collapsed to one space
 * whose width was learned is padded again.
 */
const restoreLine = (line: string, widths: ColumnWidths): Restored => {
  const learned = new Map<string, number>()
  const widthOf = (prefix: string) => learned.get(prefix) ?? widths.byPrefix.get(prefix)
  let restored = ''
  let rest = line

  while (true) {
    const padded = paddedColumn(rest)

    if (padded !== undefined) {
      learned.set(restored + padded.text, padded.width)
      restored += padded.printed
      rest = rest.slice(padded.printed.length)
      continue
    }

    const collapsed = /^\S/u.test(rest) ? collapsedColumn(rest, restored, widthOf, widths.longest) : undefined

    if (collapsed === undefined) return { line: restored + rest, learned: [...learned] }
    restored += `${collapsed.text.padEnd(collapsed.width)}${collapsed.separator}`
    rest = rest.slice(collapsed.text.length + collapsed.separator.length)
  }
}

/** The first column of `rest` that ends at a separator and whose width, wider than its text, is known. */
const collapsedColumn = (
  rest: string,
  restored: string,
  widthOf: (prefix: string) => number | undefined,
  longest: number
) => {
  for (const separator of rest.matchAll(separators)) {
    if (restored.length + separator.index > longest) return undefined
    const text = rest.slice(0, separator.index)
    const width = widthOf(restored + text)

    if (width !== undefined && width > text.length) return { text, width, separator: separator[0] }
  }

  return undefined
}

/** A printed line with each padded column collapsed to one space where its width is already known. */
const collapseLine = (line: string, widths: ColumnWidths) => {
  let collapsed = ''
  let printed = ''
  let rest = line

  while (true) {
    const padded = paddedColumn(rest)

    if (padded === undefined) return collapsed + rest
    const known = widths.byPrefix.get(printed + padded.text) === padded.width
    collapsed += known ? `${padded.text} ${padded.separator} ` : padded.printed
    printed += padded.printed
    rest = rest.slice(padded.printed.length)
  }
}

const learn = (widths: ColumnWidths, restored: Restored) => {
  for (const [prefix, width] of restored.learned) {
    widths.byPrefix.set(prefix, width)
    widths.longest = Math.max(widths.longest, prefix.length)
  }
}

/**
 * Normalizes a check's output a line at a time, as Kitman keeps it: without terminal colour codes, and with the padding
 * of parallel commands' and jobs' prefixes collapsed to one space once a line with the same prefix has shown its width.
 * A line is collapsed only when {@link alignCheckLogColumns} pads it back exactly as it was printed.
 */
export const makeCheckLogNormalizer = () => {
  const widths = columnWidths()

  return (line: string) => {
    const printed = line.replaceAll(terminalSequences, '')
    const collapsed = collapseLine(printed, widths)
    const restored = restoreLine(collapsed, widths)
    const kept = restored.line === printed ? collapsed : printed

    learn(widths, kept === collapsed ? restored : restoreLine(printed, widths))

    return kept
  }
}

/**
 * A normalized check log with its collapsed prefixes padded again, as they were printed. A part read from the middle of
 * a log learns its prefixes' widths from `before`, the log's start, without returning it.
 */
export const alignCheckLogColumns = (text: string, options: { readonly before?: string } = {}) => {
  const widths = columnWidths()

  for (const line of options.before?.split('\n') ?? []) learn(widths, restoreLine(line, widths))

  return text
    .split('\n')
    .map(line => {
      const restored = restoreLine(line, widths)
      learn(widths, restored)

      return restored.line
    })
    .join('\n')
}
