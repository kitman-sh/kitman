import { guidePath, plainGuide } from '@kitman/core/plain-guide'
import * as RuntimeType from '@kitman/core/runtime-type'
import { parseFrontmatter } from 'comark'
import { docsGroups } from '../../content/docs-groups'

const root = '../../content/docs/'

const files = import.meta.glob<string>('../../content/docs/**/*.md', { query: '?raw', import: 'default' })

type GuideMeta = {
  readonly title?: string
  readonly description: string
}

const metaFiles = import.meta.glob<GuideMeta>('../../content/docs/**/*.md', {
  query: '?guide-meta',
  import: 'default',
  eager: true
})

/** A guide by its path, such as `runner-operations` or `loops/build`; `loops/index.md` is the guide `loops`. */
export const guideAt = async (named: string) => {
  const path = guidePath(named)
  const load = files[`${root}${path}.md`] ?? files[`${root}${path}/index.md`]

  if (load === undefined) return undefined
  const markdown = await load()
  const { content, data } = parseFrontmatter(markdown)

  return {
    title: RuntimeType.isString(data.title) ? data.title : path,
    description: RuntimeType.isString(data.description) ? data.description : '',
    // The guides link each other under /docs, where kitman.sh has them; the app has them under /knowledge/docs.
    body: plainGuide(content.replace(/^# .*\n/mu, '')).replaceAll('](/docs', '](/knowledge/docs')
  }
}

/** Every guide of the docs' sidebar, by group. */
export const guideGroups = () =>
  docsGroups.map(group => ({
    title: group.title,
    guides: group.pages.flatMap(({ path }) => {
      const meta = metaFiles[`${root}${path}.md`] ?? metaFiles[`${root}${path}/index.md`]

      return meta === undefined ? [] : [{ path, title: meta.title ?? path, description: meta.description }]
    })
  }))
