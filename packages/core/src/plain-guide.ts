/** Guides that are gone, by the path they had, with the guide that says it now. */
export const movedGuides: ReadonlyMap<string, string> = new Map([['getting-started', 'start/first-fetch']])

/** Where a guide, or a section of one, is now: old pull requests and saved commands still name guides that moved. */
export const guidePath = (path: string) => movedGuides.get(path.split('#', 1)[0] ?? path) ?? path

const wayTitles = new Map([
  ['web', 'On the web'],
  ['terminal', 'In a terminal'],
  ['agent', 'With your agent']
])

/**
 * A guide's Markdown without the blocks only the web renders: each way of doing a thing follows the others under its
 * own label, and any other block leaves what is in it.
 */
export const plainGuide = (markdown: string) => {
  let fenced = false

  const lines = markdown.split('\n').flatMap(line => {
    if (line.startsWith('```')) {
      fenced = !fenced

      return [line]
    }

    if (fenced) return [line]
    const way = wayTitles.get(/^#([a-z]+)$/u.exec(line)?.[1] ?? '')

    if (way !== undefined) return [`**${way}**`, '']

    return /^::(?:[a-z][a-z-]*)?$/u.test(line) || /^<!--.*-->$/u.test(line) ? [''] : [line]
  })

  return lines.join('\n').replaceAll(/\n{3,}/gu, '\n\n')
}
