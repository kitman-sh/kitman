import { createMarkdownParser, type MarkdownDocument } from 'comark'
import type { DocsPage } from '#shared/docs'
import { codeTheme } from './code-theme'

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
