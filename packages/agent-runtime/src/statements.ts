import { bracketsOf, endsLine, startsLine, type LayoutToken } from './layout-tokens'
import { indentationOf } from './nesting'

const beforeBlock = /^(?:[\w$]+|[)\]}>]|=>)$/

const beforeObject =
  /^(?:as|await|case|const|default|export|extends|import|in|let|of|return|satisfies|throw|type|typeof|var|yield)$/

const clause = /^(?:catch|else|finally|while)$/

/**
 * The code of the statement, class member, object member or CSS declaration that holds the token at an index of 'tokens',
 * without what the blocks in it hold: a formatter lays each of these out by its own code alone.
 */
export const statementsOf = (tokens: readonly LayoutToken[], lines: readonly string[]) => {
  const { enclosing, closes, opens } = bracketsOf(tokens)
  const bodies: (number | undefined)[] = []
  const starts: number[] = []
  const latest = new Map<number | undefined, number>()
  const codes = new Map<number, string>()

  const holdsLines = (opener: number) => tokens[opener]?.text === '{' && endsLine(tokens, opener)

  const isBlock = (opener: number) => {
    const before = tokens[opener - 1]?.text ?? ''

    return holdsLines(opener) && beforeBlock.test(before) && !beforeObject.test(before)
  }

  const columnOf = (at: number) => indentationOf(lines[tokens[at]?.line ?? -1]).length

  tokens.forEach((token, at) => {
    const opener = opens.get(at)
    const around = enclosing[opener ?? at]
    const body = around === undefined || holdsLines(around) ? around : bodies[around]
    const first = body === undefined ? 0 : body + 1
    const closedBefore = opens.get(at - 1)
    const startsClause = clause.test(token.text) && closedBefore !== undefined && isBlock(closedBefore)

    bodies.push(body)

    if (
      at === first ||
      startsClause ||
      (opener === undefined && around === body && startsLine(tokens, at) && columnOf(at) === columnOf(first))
    )
      latest.set(body, at)

    starts.push(latest.get(body) ?? first)

    // The brace before an 'else' is on its line.
    if (startsClause) starts[at - 1] = at
  })

  const codeFrom = (start: number) => {
    const body = bodies[start]
    const end = (body === undefined ? undefined : closes.get(body)) ?? tokens.length
    const code: string[] = []

    for (let at = start; at < end && (at === start || starts[at] !== at || bodies[at] !== body); at += 1) {
      code.push(tokens[at]?.text ?? '')

      const close = closes.get(at)

      if (close === undefined || close === at + 1 || !isBlock(at)) continue

      code.push('...')
      at = close - 1
    }

    return code.join('\n')
  }

  return (at: number) => {
    const start = starts[at]

    if (start === undefined) return undefined

    const code = codes.get(start) ?? codeFrom(start)

    codes.set(start, code)

    return code
  }
}
