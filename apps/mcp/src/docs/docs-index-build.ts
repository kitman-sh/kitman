import { plainGuide } from '@kitman/core/plain-guide'

/** One section of Kitman's docs: a guide's heading and the text under it, or an exported SDK type. */
export type DocSection = {
  /** What `kitman docs read` takes: a guide's path, `#` and a heading's anchor, or `sdk/<file>#<export>`. */
  readonly path: string
  readonly title: string
  /** 1 for a guide's introduction, otherwise its heading level, so a read can take the sections nested under it. */
  readonly level: number
  /** Its page on kitman.sh, or for an SDK type its declaration file in the published SDK. */
  readonly link: string
  /** Its own Markdown, up to the next heading. */
  readonly text: string
}

/** The Markdown guides in `apps/web/content/docs`, keyed by path, and the SDK sources whose exports are indexed. */
export type DocsSources = {
  readonly guides: readonly { readonly slug: string; readonly markdown: string }[]
  readonly sdk: readonly { readonly module: string; readonly file: string; readonly source: string }[]
}

/** Where kitman.sh renders apps/web/content/docs. */
export const GuidesUrl = 'https://kitman.sh/docs'

export const buildDocsIndex = (sources: DocsSources): readonly DocSection[] => [
  ...sources.guides.flatMap(guide => guideSections(guide.slug, guide.markdown)),
  ...sources.sdk.flatMap(file => sdkTypeSections(file.module, file.file, file.source))
]

/** The heading's id on its web page; `docs-search.test.ts` checks the web's renderer gives the same. */
export const headingAnchor = (heading: string) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N} _-]/gu, '')
    .replaceAll(' ', '-')

function guideSections(slug: string, markdown: string): DocSection[] {
  const { fields, body } = frontmatter(markdown)
  const lines = plainGuide(body).split('\n')
  const pageHeading = lines.find(line => line.startsWith('# '))
  const pageTitle = fields.title ?? pageHeading?.slice(2).trim() ?? slug
  const page = slug === 'index' ? GuidesUrl : `${GuidesUrl}/${slug}`
  const link = (anchor?: string) => (anchor === undefined ? page : `${page}#${anchor}`)

  const sections: { title: string; path: string; level: number; link: string; lines: string[] }[] = [
    {
      title: pageTitle,
      path: slug,
      level: 1,
      link: link(),
      lines: fields.description === undefined ? [] : [fields.description, '']
    }
  ]

  let fenced = false

  for (const line of lines) {
    if (line.startsWith('```')) fenced = !fenced
    const heading = fenced ? undefined : /^(#{2,6}) (.+)$/u.exec(line)

    if (heading === null || heading === undefined) {
      if (line !== pageHeading) sections.at(-1)?.lines.push(line)
      continue
    }

    const title = (heading[2] ?? '').trim()
    const anchor = headingAnchor(title)

    sections.push({
      title: `${pageTitle} › ${title}`,
      path: `${slug}#${anchor}`,
      level: heading[1]?.length ?? 2,
      link: link(anchor),
      lines: [line]
    })
  }

  return sections.map(({ lines: sectionLines, ...section }) => ({
    ...section,
    text: sectionLines
      .join('\n')
      .replaceAll(/\n{3,}/gu, '\n\n')
      .trim()
  }))
}

function frontmatter(markdown: string) {
  const match = /^---\n([\s\S]*?)\n---\n/u.exec(markdown)
  const none: Partial<Record<string, string>> = {}

  if (match === null) return { fields: none, body: markdown }

  const fields: Partial<Record<string, string>> = Object.fromEntries(
    (match[1] ?? '').split('\n').flatMap(line => {
      const field = /^(\w+):\s*(.*)$/u.exec(line)

      return field === null ? [] : [[field[1], field[2]?.trim()]]
    })
  )

  return { fields, body: markdown.slice(match[0].length) }
}

const topLevelStatement = /^(?:export |import |type |interface |const |let |function |class |declare |\/\*\*|\/\/)/u

const exportedName = /^export (?:declare )?(?:type|interface|const|let|function|class|enum) (\w+)/u

/** Each exported declaration of a formatted source file, with the doc comment above it. */
function sdkTypeSections(module: string, file: string, source: string): DocSection[] {
  const lines = source.split('\n')
  const sections: DocSection[] = []
  let comment: string[] = []

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''

    if (line.startsWith('/**')) {
      comment = []

      for (; index < lines.length; index += 1) {
        comment.push(lines[index] ?? '')

        if ((lines[index] ?? '').includes('*/')) break
      }

      continue
    }

    const name = exportedName.exec(line)?.[1]

    if (name === undefined) {
      if (line.trim() !== '') comment = []
      continue
    }

    const declaration = [line]

    while (index + 1 < lines.length && !topLevelStatement.test(lines[index + 1] ?? '')) {
      index += 1
      declaration.push(lines[index] ?? '')
    }

    const text = ['```ts', ...comment, ...declaration, '```'].join('\n').replace(/\n+```$/u, '\n```')
    const path = `sdk/${file}#${name}`
    const sameName = sections.findIndex(section => section.path === path)
    comment = []

    // A schema and its type share a name.
    if (sameName >= 0) {
      const section = sections[sameName]

      if (section !== undefined) sections[sameName] = { ...section, text: `${section.text}\n\n${text}` }
      continue
    }

    sections.push({
      path,
      title: `${module} › ${name}`,
      level: 2,
      link: `https://cdn.jsdelivr.net/npm/@kitman-sh/sdk/types/packages/sdk/src/${file}.d.ts`,
      text
    })
  }

  return sections
}
