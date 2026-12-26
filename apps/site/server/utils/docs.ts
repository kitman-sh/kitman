import { createMarkdownParser, type MarkdownDocument } from 'comark'
import type { DocsPage } from '#shared/docs'
import { codeTheme } from './code-theme'

const source = 'apps/web/content/docs'

const files = () => useStorage('assets:docs')

/** `loops/index.md` is the page `loops`. */
const pathOf = (key: string) =>
  key
    .replace(/\.md$/u, '')
    .replaceAll(':', '/')
    .replace(/(?:^|\/)index$/u, '')

/** Every guide's path. The docs' own front page is the empty one. */
export const docsPaths = async () => {
  const keys = await files().getKeys()

  return keys.flatMap(key => (key.endsWith('.md') ? [pathOf(key)] : [])).toSorted()
}

/** A guide's Markdown and where it is, or nothing when there is no such guide. */
export const readGuide = async (path: string) => {
  const keys = path === '' ? ['index'] : [path, `${path}/index`]

  for (const key of keys) {
    const markdown = await files().getItem<string>(`${key.replaceAll('/', ':')}.md`)

    if (markdown !== null) return { markdown, file: `${source}/${key}.md` }
  }

  return undefined
}

const parser = async () => {
  const [{ default: shiki }, { default: toc }, ...languages] = await Promise.all([
    import('comark/plugins/shiki'),
    import('comark/plugins/toc'),
    import('shiki/langs/typescript.mjs'),
    import('shiki/langs/shellscript.mjs'),
    import('shiki/langs/json.mjs'),
    import('shiki/langs/yaml.mjs')
  ])

  return createMarkdownParser({
    plugins: [
      toc({ depth: 2 }),
      shiki({
        registerDefaultLanguages: false,
        registerDefaultThemes: false,
        languages: languages.map(language => language.default),
        themes: { light: codeTheme }
      })
    ]
  })
}

let parsing: ReturnType<typeof parser> | undefined

const text = (value: MarkdownDocument['frontmatter'][string]) => (value === undefined ? '' : String(value))

/** A guide, parsed and highlighted. The page shows its title itself, so the first heading is left out. */
export const parseGuide = async (path: string, markdown: string, file: string): Promise<DocsPage> => {
  const parse = await (parsing ??= parser())
  const { nodes, meta, frontmatter } = await parse(markdown)

  return {
    path,
    title: text(frontmatter.title),
    description: text(frontmatter.description),
    trick: frontmatter.trick === undefined ? undefined : text(frontmatter.trick),
    steps: frontmatter.steps === true,
    file,
    headings: meta.toc.links.map(({ id, text: heading }) => ({ id, text: heading })),
    body: nodes.filter(node => !(Array.isArray(node) && node[0] === 'h1'))
  }
}
