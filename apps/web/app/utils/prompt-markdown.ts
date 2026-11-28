/**
 * The Markdown an agent writes in a Question's prompt, read into plain nodes that a component renders as elements.
 * Nothing is ever inserted as HTML, so an agent's text cannot add markup or script to the page.
 */
export type Inline =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'strong' | 'em'; readonly children: readonly Inline[] }
  | { readonly kind: 'link'; readonly href: string; readonly children: readonly Inline[] }
  | { readonly kind: 'break' }

export type Block =
  | { readonly kind: 'heading'; readonly children: readonly Inline[] }
  | { readonly kind: 'paragraph' | 'quote'; readonly children: readonly Inline[] }
  | { readonly kind: 'list'; readonly ordered: boolean; readonly items: readonly (readonly Inline[])[] }
  | { readonly kind: 'code'; readonly text: string }

const safeHref = (href: string) => (/^(https?:\/\/|\/(?!\/))/i.test(href) ? href : undefined)

const inlinePattern =
  /`([^`\n]+)`|\*\*(.+?)\*\*|__(.+?)__|\*([^*\s][^*]*?)\*|(?<![\w])_([^_\s][^_]*?)_(?![\w])|\[([^\]\n]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g

/** `insideLink` reads a link's label, where a bare URL stays text so links never nest. */
export const inlineMarkdown = (text: string, insideLink = false): readonly Inline[] => {
  const nodes: Inline[] = []
  let at = 0

  const pushText = (chunk: string) => {
    chunk.split('\n').forEach((line, index) => {
      if (index > 0) nodes.push({ kind: 'break' })

      if (line !== '') nodes.push({ kind: 'text', text: line })
    })
  }

  for (const match of text.matchAll(inlinePattern)) {
    const [whole, code, strong, strongUnderscore, em, emUnderscore, label, href, bare] = match

    pushText(text.slice(at, match.index))
    at = match.index + whole.length

    if (code !== undefined) nodes.push({ kind: 'code', text: code })
    else if (strong !== undefined || strongUnderscore !== undefined)
      nodes.push({ kind: 'strong', children: inlineMarkdown(strong ?? strongUnderscore ?? '', insideLink) })
    else if (em !== undefined || emUnderscore !== undefined)
      nodes.push({ kind: 'em', children: inlineMarkdown(em ?? emUnderscore ?? '', insideLink) })
    else if (label !== undefined && href !== undefined) {
      const safe = safeHref(href)

      nodes.push(
        safe === undefined || insideLink
          ? { kind: 'text', text: label }
          : { kind: 'link', href: safe, children: inlineMarkdown(label, true) }
      )
    } else if (bare !== undefined)
      nodes.push(
        insideLink
          ? { kind: 'text', text: bare }
          : { kind: 'link', href: bare, children: [{ kind: 'text', text: bare }] }
      )
  }

  pushText(text.slice(at))

  return nodes
}

const bullet = /^\s*[-*+]\s+(.*)$/

const numbered = /^\s*\d+[.)]\s+(.*)$/

export const promptMarkdown = (text: string): readonly Block[] => {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const blocks: Block[] = []
  let index = 0

  while (index < lines.length) {
    const line = lines[index] ?? ''

    if (line.trim() === '') {
      index += 1
      continue
    }

    if (/^\s*```/.test(line)) {
      const body: string[] = []
      index += 1

      while (index < lines.length && !/^\s*```/.test(lines[index] ?? '')) body.push(lines[index++] ?? '')

      index += 1
      blocks.push({ kind: 'code', text: body.join('\n') })
      continue
    }

    const heading = /^\s*#{1,6}\s+(.*)$/.exec(line)

    if (heading) {
      blocks.push({ kind: 'heading', children: inlineMarkdown(heading[1] ?? '') })
      index += 1
      continue
    }

    const listPattern = bullet.test(line) ? bullet : numbered.test(line) ? numbered : undefined

    if (listPattern !== undefined) {
      const items: string[] = []

      while (
        index < lines.length &&
        (lines[index] ?? '').trim() !== '' &&
        !/^\s*(>|```|#{1,6}\s)/.test(lines[index] ?? '')
      ) {
        const item = listPattern.exec(lines[index] ?? '')

        if (item) items.push(item[1] ?? '')
        else if (items.length > 0) items[items.length - 1] += `\n${(lines[index] ?? '').trim()}`

        index += 1
      }

      blocks.push({ kind: 'list', ordered: listPattern === numbered, items: items.map(item => inlineMarkdown(item)) })
      continue
    }

    const quote = /^\s*>\s?/.test(line)
    const body: string[] = []

    while (
      index < lines.length &&
      (lines[index] ?? '').trim() !== '' &&
      /^\s*>\s?/.test(lines[index] ?? '') === quote &&
      (body.length === 0 || !/^\s*(```|#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(lines[index] ?? ''))
    )
      body.push((lines[index++] ?? '').replace(/^\s*>\s?/, '').trim())

    blocks.push({ kind: quote ? 'quote' : 'paragraph', children: inlineMarkdown(body.join('\n')) })
  }

  return blocks
}
