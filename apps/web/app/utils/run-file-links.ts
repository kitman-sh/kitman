import type { RunFileText, RunFileUrls } from '@kitman/core'

type IssueUrls = (ids: readonly string[], use: 'view' | 'download') => Promise<RunFileUrls['urls']>

/** Part of a text file's content as Kitman reads it, decompressed: `length` bytes from `offset`. */
export type ReadRunFileText = (
  id: string,
  range: { readonly offset: number; readonly length: number }
) => Promise<RunFileText>

type Link = RunFileUrls['urls'][number]

/** A link this close to its expiry is renewed before use, so a page never loads from one that lapses mid-request. */
const renewWithin = 30_000

export type RunFileLinks = ReturnType<typeof runFileLinks>

/**
 * Presigned GETs of a Run's files, asking `urls` again for one that is expiring or that storage refused, and reads of a
 * text file's content through Kitman, which decompresses a stored one.
 */
export const runFileLinks = (
  issue: IssueUrls,
  now: () => number = Date.now,
  readText: ReadRunFileText = () => Promise.reject(new Error('Kitman reads no text here.')),
  contentUrl?: (id: string) => string
) => {
  const held = new Map<string, Promise<Link>>()

  const issued = async (ids: readonly string[], use: 'view' | 'download') => {
    const links = await issue(ids, use)

    return (id: string) => {
      const link = links.find(candidate => candidate.id === id)

      if (link === undefined) throw new Error('Kitman issued no link for this file.')

      return link
    }
  }

  const keep = (id: string, link: Promise<Link>) => {
    held.set(id, link)
    link.catch(() => held.get(id) === link && held.delete(id))

    return link
  }

  const isFresh = async (link: Promise<Link>) => {
    const value = await link.catch(() => undefined)

    return value !== undefined && Date.parse(value.expiresAt) - now() > renewWithin
  }

  return {
    /** Issues the links of every file not yet held in one request. */
    prefetch: async (ids: readonly string[]) => {
      const missing = [...new Set(ids)].filter(id => !held.has(id))

      if (missing.length) {
        const batch = issued(missing, 'view')

        for (const id of missing)
          void keep(
            id,
            batch.then(of => of(id))
          )
      }

      await Promise.allSettled(ids.flatMap(id => held.get(id) ?? []))
    },
    view: async (id: string, options: { readonly renew?: boolean } = {}) => {
      const current = held.get(id)

      const link =
        current !== undefined && !options.renew && (await isFresh(current))
          ? current
          : keep(
              id,
              issued([id], 'view').then(of => of(id))
            )

      return (await link).url
    },
    download: async (id: string) => (await issued([id], 'download'))(id).url,
    text: readText,
    ...(contentUrl === undefined ? undefined : { content: contentUrl })
  }
}
