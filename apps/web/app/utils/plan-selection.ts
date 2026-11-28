/** A selection of a rendered plan: its text and where it starts and ends in the document's text. */
export type PlanSelection = { readonly quote: string; readonly start: number; readonly end: number }

/** The selection `range` makes inside `root`, trimmed of the space around it; none outside root or of only space. */
export const selectionIn = (root: Node, range: Range): PlanSelection | undefined => {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return undefined

  const before = document.createRange()

  before.setStart(root, 0)
  before.setEnd(range.startContainer, range.startOffset)

  const selected = range.toString()
  const quote = selected.trim()

  if (quote === '') return undefined

  const start = before.toString().length + (selected.length - selected.trimStart().length)

  return { quote, start, end: start + quote.length }
}

/** The range over `start`..`end` of root's text, to mark a comment's quote on the page. */
export const rangeOf = (root: Node, start: number, end: number): Range | undefined => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  let at = 0
  let started = false

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0

    if (!started && start <= at + length) {
      range.setStart(node, start - at)
      started = true
    }

    if (started && end <= at + length) {
      range.setEnd(node, end - at)

      return range
    }

    at += length
  }

  return undefined
}

/** The text node holding root's `offset`th character, and where in it. */
const characterAt = (root: Node, offset: number) => {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  let at = 0

  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0

    if (offset < at + length) return { node, offset: offset - at }

    at += length
  }

  return undefined
}

/**
 * The 1-based Markdown line root's `offset`th character is on: the line its block starts on, as `sourceLines`
 * stamps it, plus the line ends the block renders before it.
 */
export const selectionLine = (root: Node, offset: number): number | undefined => {
  const character = characterAt(root, offset)
  const block = character?.node.parentElement?.closest<HTMLElement>('[data-line]')

  if (character === undefined || block === null || block === undefined || !root.contains(block)) return undefined

  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT)
  let line = Number(block.dataset.line)

  for (let node = walker.nextNode(); node !== null && node !== character.node; node = walker.nextNode())
    line += node.nodeName === 'BR' ? 1 : node.nodeType === Node.TEXT_NODE ? newlines(node.textContent ?? '') : 0

  return line + newlines((character.node.textContent ?? '').slice(0, character.offset))
}

const newlines = (text: string) => text.split('\n').length - 1
