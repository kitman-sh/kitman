import { defineComarkPlugin, type MarkdownExitPlugin } from 'comark'

type MarkdownExit = Parameters<MarkdownExitPlugin>[0]

type InlineRule = Parameters<MarkdownExit['inline']['ruler']['at']>[1]

type InlineState = Parameters<InlineRule>[0]

type Token = InlineState['tokens'][number]

type CoreRule = Parameters<MarkdownExit['core']['ruler']['push']>[1]

type CoreState = Parameters<CoreRule>[0]

const newlines = (text: string) => text.split('\n').length - 1

const renderedNewlines = (tokens: readonly Token[]) =>
  tokens.reduce(
    (count, token) =>
      count +
      (token.type === 'softbreak' || token.type === 'hardbreak'
        ? 1
        : token.type === 'text' || token.type === 'code_inline'
          ? newlines(token.content)
          : 0),
    0
  )

/**
 * Gives a code span back the source line ends its rule turned into spaces, which still render as spaces. A line end
 * the span's padding drops before its text goes in front of the span.
 */
const keepCodeLineEnds = (state: InlineState, code: Token, start: number) => {
  const marker = code.markup.length
  const inner = state.src.slice(start + marker, state.pos - marker)
  const spaced = inner.replace(/\n/g, ' ')
  const padded = /^ (.+) $/.test(spaced) && spaced.trim() !== ''

  code.content = padded ? inner.slice(1, -1) : inner

  if (!padded || inner[0] !== '\n') return

  const lineEnd = new state.Token('text', '', 0)

  lineEnd.content = '\n'
  state.tokens.splice(state.tokens.indexOf(code), 0, lineEnd)
}

const keptCode = new WeakSet<Token>()

/**
 * Runs the inline rules after itself so the page renders a line end exactly where the source has one: it gives back
 * the line ends a rule's syntax swallows, such as one in a link's destination, and turns a newline an entity decodes
 * to into the space it renders as.
 */
const keepingLineEnds = (rules: () => readonly InlineRule[]): InlineRule =>
  function self(state, silent) {
    if (silent) return false

    const start = state.pos
    const tokensBefore = state.tokens.length
    const pendingBefore = newlines(state.pending)

    for (const rule of rules()) {
      if (rule === self || !rule(state, false)) continue

      for (const token of state.tokens.slice(tokensBefore)) {
        // A link label's code span was kept by the call that read the label.
        if (token.type === 'code_inline' && !keptCode.has(token)) {
          keptCode.add(token)
          keepCodeLineEnds(state, token, start)
        }

        if (token.type === 'text_special' && token.info === 'entity') token.content = token.content.replace(/\n/g, ' ')
      }

      const swallowed =
        newlines(state.src.slice(start, state.pos)) -
        renderedNewlines(state.tokens.slice(tokensBefore)) -
        (newlines(state.pending) - pendingBefore)

      if (swallowed > 0) state.pending += '\n'.repeat(swallowed)

      return true
    }

    return false
  }

const lineAttribute = 'data-line'

const taskMarker = /^\[[ x]\]\s+/i

const markerLineEnds = new WeakMap<Token, number>()

/** Notes the line ends a task marker holds, in every inline the task-list rule rewrites, before it drops them. */
const noteTaskMarkerLineEnds = (state: CoreState) => {
  let openItems = 0

  for (const token of state.tokens) {
    if (token.type === 'list_item_open') openItems++

    if (token.type === 'list_item_close') openItems--

    const marker = token.type === 'inline' && openItems > 0 ? taskMarker.exec(token.content) : null

    if (marker !== null && newlines(marker[0]) > 0) markerLineEnds.set(token, newlines(marker[0]))
  }
}

/** Puts a task marker's line ends back after its checkbox, so the item's text renders on its own line. */
const keepTaskMarkerLineEnds = (state: CoreState) => {
  for (const token of state.tokens) {
    const lineEnds = markerLineEnds.get(token)
    const text = token.children?.find(child => child.type === 'text')

    if (lineEnds === undefined || text === undefined) continue

    text.content = text.content.replace(/^(TASK_CHECKBOX_(?:UN)?CHECKED)? /, `$1${'\n'.repeat(lineEnds)}`)
  }
}

const containers = new Set(['blockquote_open', 'bullet_list_open', 'ordered_list_open', 'list_item_open'])

/**
 * Stamps each rendered block with the 1-based Markdown line its text starts on. A container takes its first block's
 * line, as its element shows a tight item's or a quote's text once the paragraph is unwrapped.
 */
const stampBlockLines = (state: CoreState) => {
  // A code block's element takes no attributes, so a wrapper carries the line of its first code line.
  state.tokens = state.tokens.flatMap(token => {
    if (!token.map || (token.type !== 'fence' && token.type !== 'code_block')) return [token]

    const open = new state.Token('mdc_inline_span_open', 'div', 1)

    open.attrSet(lineAttribute, String(token.map[0] + (token.type === 'fence' ? 2 : 1)))

    return [open, token, new state.Token('mdc_inline_span_close', 'div', -1)]
  })

  for (let index = state.tokens.length - 1; index >= 0; index--) {
    const token = state.tokens[index]

    if (token === undefined || token.nesting !== 1 || !token.map) continue

    const first = containers.has(token.type) ? state.tokens[index + 1]?.attrGet(lineAttribute) : null

    token.attrSet(lineAttribute, first ?? token.attrGet(lineAttribute) ?? String(token.map[0] + 1))
  }
}

const stampLines: MarkdownExitPlugin = md => {
  const { ruler } = md.inline

  ruler.before(
    'text',
    'kitman_line_ends',
    keepingLineEnds(() => ruler.getRules(''))
  )

  md.core.ruler.after('block', 'kitman_task_marker_lines', noteTaskMarkerLineEnds)
  md.core.ruler.after('inline', 'kitman_task_marker_line_ends', keepTaskMarkerLineEnds)
  md.core.ruler.push('kitman_source_lines', stampBlockLines)
}

/** Has the rendered plan say on each block which Markdown line it starts on, for `selectionLine`. */
export const sourceLines = defineComarkPlugin(() => ({ name: 'kitman-source-lines', markdownItPlugins: [stampLines] }))
