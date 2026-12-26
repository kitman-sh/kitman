/**
 * A token of source text without the layout around it. 'style' is how it is written where formatters disagree: a
 * string's quotes, an arrow parameter's parentheses or a Markdown list's marker. 'separator' is the semicolon or trailing comma dropped after it.
 */
export type LayoutToken = {
  readonly text: string
  readonly line: number
  readonly lastLine: number
  readonly style: string
  readonly separator: string
}

export const isScript = (path: string) => /\.(?:[cm]?[jt]sx?|vue|svelte)$/.test(path)

const quoted = String.raw`'(?:\\.|[^'\\\n])*'?|"(?:\\.|[^"\\\n])*"?`

const word = String.raw`[\w$]+|=>|\.\.\.|\S`

// A slash starts a regular expression only where a value may start; elsewhere it divides.
const regularExpression = String.raw`\/(?<=(?:^|[=(,:;!&|?{}[]|=>|\breturn)[ \t]*\/)(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*`

const scriptLexeme = new RegExp(String.raw`\/\/.*|\/\*[^]*?\*\/|${regularExpression}|${quoted}|${word}`, 'gm')

const lexeme = new RegExp(String.raw`\/\/.*|\/\*.*?(?:\*\/|$)|${quoted}|\x60(?:\\.|[^\x60\\])*\x60?|${word}`, 'g')

/** Where the template literal that opens at 'start' ends, past the ones nested in its substitutions, if it does. */
const templateEnd = (text: string, start: number): number | undefined => {
  let substitution = false
  let depth = 0

  for (let at = start + 1; at < text.length;) {
    if (!substitution) {
      if (text[at] === '\x60') return at + 1

      substitution = text.startsWith('${', at)
      at += substitution || text[at] === '\\' ? 2 : 1
      continue
    }

    const [token, end] = scriptTokenAt(text, at) ?? ['', text.length]

    if (token === '\x60') return undefined

    if (token === '{') depth += 1
    else if (token === '}' && depth > 0) depth -= 1
    else if (token === '}') substitution = false

    at = end
  }

  return undefined
}

/** The first token at or after 'from' and where it ends. */
const scriptTokenAt = (text: string, from: number): readonly [string, number] | undefined => {
  scriptLexeme.lastIndex = from
  const match = scriptLexeme.exec(text)

  if (match === null) return undefined

  const end = (match[0] === '\x60' ? templateEnd(text, match.index) : undefined) ?? match.index + match[0].length

  return [text.slice(match.index, end), end]
}

/** A Markdown table's delimiter row is as long as its widest cell, so its dashes are padding. */
const withoutPadding = (line: string) => (/^\s*\|[\s:|-]*-[\s:|-]*$/.test(line) ? line.replace(/-+/g, '-') : line)

const listMarker = /^\s*([*+-])(?= )/

const tokenOf = (text: string, line: number, lastLine: number): LayoutToken => {
  const token = { line, lastLine, style: '', separator: '' }

  if (/^\/[/*]/.test(text)) return { ...token, text: text.replace(/\s+/g, ' ') }

  if (text.length > 1 && /^['"]/.test(text) && text.endsWith(text.charAt(0)))
    return { ...token, text: 'string:' + text.slice(1, -1).replace(/\\(['"])/g, '$1'), style: text.charAt(0) }

  return { ...token, text }
}

const tokensOf = (lines: readonly string[], path: string) => {
  if (!isScript(path))
    return lines.flatMap((text, line) => {
      const [marker, ...tokens] = [...withoutPadding(text).matchAll(lexeme)].map(match => tokenOf(match[0], line, line))

      if (marker === undefined) return []

      return [
        path.endsWith('.md') && listMarker.test(text) ? { ...marker, text: '-', style: marker.text } : marker,
        ...tokens
      ]
    })

  const text = lines.join('\n')
  const tokens: LayoutToken[] = []
  let [line, at] = [0, 0]

  const lineOf = (end: number) => {
    for (let next = text.indexOf('\n', at); next !== -1 && next < end; next = text.indexOf('\n', at)) {
      line += 1
      at = next + 1
    }

    return line
  }

  for (let found = scriptTokenAt(text, 0); found !== undefined; found = scriptTokenAt(text, found[1])) {
    const [token, end] = found
    const start = lineOf(end - token.length)
    const last = lineOf(end)

    if (token.startsWith('/*'))
      tokens.push(
        ...token.split('\n').map((part, offset) => tokenOf('/*' + part.trim(), start + offset, start + offset))
      )
    else tokens.push(tokenOf(token, start, last))
  }

  return tokens
}

const isName = (token: LayoutToken | undefined) => token !== undefined && /^[\w$]+$/.test(token.text)

export const opensBracket = (text: string | undefined) => text === '(' || text === '[' || text === '{'

export const closesBracket = (text: string | undefined) => text === ')' || text === ']' || text === '}'

/** The tokens of 'lines' less those a formatter adds or drops at will, so two layouts of one code read alike. */
export const layoutTokens = (lines: readonly string[], path: string): readonly LayoutToken[] => {
  const tokens = tokensOf(lines, path)
  const kept: LayoutToken[] = []

  const separate = (separator: LayoutToken) => {
    const last = kept.at(-1)

    if (last !== undefined && last.lastLine === separator.line)
      kept[kept.length - 1] = { ...last, separator: separator.text }
  }

  for (let at = 0; at < tokens.length; at += 1) {
    const [token, parameter, close, arrow] = tokens.slice(at, at + 4)

    if (token === undefined) continue

    if (token.text === ';' || (token.text === ',' && closesBracket(parameter?.text))) separate(token)
    else if (
      token.text === '(' &&
      parameter !== undefined &&
      isName(parameter) &&
      close?.text === ')' &&
      arrow?.text === '=>'
    ) {
      kept.push({ ...parameter, style: '(' })
      at += 2
    } else kept.push(token)
  }

  return kept
}

export const startsLine = (tokens: readonly LayoutToken[], at: number) =>
  at === 0 || tokens[at - 1]?.lastLine !== tokens[at]?.line

/** Whether nothing follows the token at 'at' on the line it ends on. */
export const endsLine = (tokens: readonly LayoutToken[], at: number) => tokens[at + 1]?.line !== tokens[at]?.lastLine

/**
 * Whether the token at 'from' of 'was' and the one at 'to' of 'is', two readings of one token, differ in quotes, arrow
 * parentheses, or what separates two lines. An edit beside the token moves its separator, as a member added after the
 * last one of a union does, so the separator counts only where the same token follows both.
 */
export const restyled = (was: readonly LayoutToken[], from: number, is: readonly LayoutToken[], to: number) =>
  was[from]?.style !== is[to]?.style ||
  (endsLine(was, from) &&
    endsLine(is, to) &&
    was[from + 1]?.text === is[to + 1]?.text &&
    was[from]?.separator !== is[to]?.separator)

/** Each token's innermost enclosing open bracket, and where each bracket's other end is, by token index. */
export const bracketsOf = (tokens: readonly LayoutToken[]) => {
  const enclosing: (number | undefined)[] = []
  const closes = new Map<number, number>()
  const opens = new Map<number, number>()
  const open: number[] = []

  tokens.forEach((token, at) => {
    enclosing.push(open.at(-1))

    if (opensBracket(token.text)) open.push(at)
    else if (closesBracket(token.text)) {
      const opener = open.pop()

      if (opener !== undefined) {
        closes.set(opener, at)
        opens.set(at, opener)
      }
    }
  })

  for (const opener of open) closes.set(opener, tokens.length)

  return { enclosing, closes, opens }
}
