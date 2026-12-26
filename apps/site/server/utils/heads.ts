import type { H3Event } from 'h3'

const signs = new Map([
  ['&amp;', '&'],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&#39;', "'"],
  ['&#x27;', "'"]
])

const plain = (html: string) => html.replaceAll(/&(?:amp|lt|gt|quot|#39|#x27);/gu, sign => signs.get(sign) ?? sign)

/** What a page's HTML says it is called and about. */
export const headIn = (html: string) => {
  const title = /<title>([^<]*)<\/title>/u.exec(html)?.[1]
  const description = /<meta name="description" content="([^"]*)">/u.exec(html)?.[1]

  if (title === undefined || description === undefined) return undefined

  return { title: plain(title).replace(/ · Kitman$/u, ''), description: plain(description) }
}

/** A page's title and description, from the page itself, so they are written once. */
export const headOf = async (event: H3Event, path: string) => {
  const head = headIn(await event.$fetch<string>(path, { responseType: 'text' }))

  if (head === undefined) throw createError({ statusCode: 500, message: `${path} has no title or no description` })

  return head
}
