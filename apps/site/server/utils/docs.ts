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
