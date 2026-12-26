import { site } from '#shared/site'

/** Every guide in one file. */
export default defineEventHandler(async event => {
  setHeader(event, 'Content-Type', 'text/plain; charset=utf-8')
  const guides: string[] = []

  for (const path of await guidesInOrder()) {
    const guide = await readGuide(path)

    if (guide !== undefined) guides.push(`Source: ${site.url}/docs/${path}\n\n${markdownTwin(guide.markdown).trim()}\n`)
  }

  return guides.join('\n---\n\n')
})
