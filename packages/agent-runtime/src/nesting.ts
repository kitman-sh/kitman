import { bracketsOf, isScript, type LayoutToken } from './layout-tokens'

const blockKeyword =
  /^(?:if|elif|elsif|else|unless|for|while|until|do|def|class|module|case|when|begin|function|with|try)$/

const voidElement = /^<(?:area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)\b/

const listItem = /^(?:[-*+]|\d+[.)])\s+/

const withoutComment = (line: string) => line.replace(/\s(?:#|\/\/|\/\*).*$/, '').trim()

export const indentationOf = (line: string | undefined) => /^\s*/.exec(line ?? '')?.[0] ?? ''

/** Where the text of the list item on 'line' starts, which the lines under it are aligned with. */
export const listTextColumn = (line: string | undefined) => {
  const marker = listItem.exec(line?.trimStart() ?? '')?.[0]

  return marker === undefined ? undefined : indentationOf(line).length + marker.length
}

const startsElement = (text: string) =>
  text === '>' || (/^<(?:[\w]|>|$)/.test(text) && !voidElement.test(text) && !/<\/|\/>$/.test(text))

/**
 * The lines each line of a file is nested in by its indentation. A line counts only when it opens a level, as a block, an
 * element, a key or an unfinished expression does, so a line indented under a finished statement gains no level.
 * 'skips' names lines to read past.
 */
export const nestingOf = (input: {
  readonly path: string
  readonly lines: readonly string[]
  readonly tokens: readonly LayoutToken[]
  readonly skips?: (line: number) => boolean
}) => {
  const { path, lines, tokens } = input
  const { closes } = bracketsOf(tokens)
  const parents = new Map<number, number | undefined>()
  const opening = new Set<number>()
  const above: number[] = []

  const indentAt = (line: number) => indentationOf(lines[line]).length

  const opensLevel = (first: number, end: number, line: number, next: string) => {
    for (let at = first; at < end; at += 1) if ((closes.get(at) ?? -1) >= end) return true

    const text = withoutComment(lines[line] ?? '')

    const startsBlock =
      blockKeyword.test(tokens[first]?.text ?? '') && (!isScript(path) || closes.get(first + 1) === end - 1)

    return (
      startsBlock ||
      /(?:[=:?&|+\-*/%]|=>|:\s*>|\b(?:do|then|else|return))$/.test(text) ||
      /^(?:\.(?!\.)|[?:&|])/.test(next) ||
      listItem.test(text) ||
      startsElement(text)
    )
  }

  let previous: { readonly first: number; readonly end: number; readonly line: number } | undefined

  for (let at = 0; at < tokens.length;) {
    const line = tokens[at]?.line ?? 0
    const first = at

    while (tokens[at]?.line === line) at += 1

    // A line that starts inside a template literal has no indentation of its own.
    if (tokens[first - 1]?.lastLine === line || input.skips?.(line) === true) continue

    if (previous !== undefined && opensLevel(previous.first, previous.end, previous.line, lines[line]?.trim() ?? ''))
      opening.add(previous.line)

    while (above.length > 0 && indentAt(above.at(-1) ?? 0) >= indentAt(line)) above.pop()

    parents.set(line, above.at(-1))
    above.push(line)
    previous = { first, end: at, line }
  }

  /** The lines that open a level around 'line', innermost first, or undefined for a line that was read past. */
  return (line: number): readonly number[] | undefined => {
    if (!parents.has(line)) return undefined

    const around: number[] = []

    for (let parent = parents.get(line); parent !== undefined; parent = parents.get(parent))
      if (opening.has(parent)) around.push(parent)

    return around
  }
}
