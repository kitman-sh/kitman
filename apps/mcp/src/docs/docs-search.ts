import { guidePath } from '@kitman/core/plain-guide'
import type { DocSection } from './docs-index-build'
import { docsIndex } from './docs-index.generated'

export { docsIndex, type DocSection }

export type DocsSearchHit = {
  readonly title: string
  readonly path: string
  readonly link: string
  readonly excerpt: string
  readonly score: number
}

export type DocsSearchResult = { readonly items: readonly DocsSearchHit[]; readonly total: number }

export type DocsReadResult =
  | { readonly title: string; readonly path: string; readonly link: string; readonly text: string }
  | { readonly error: { readonly code: 'doc_not_found'; readonly message: string; readonly suggestions: string[] } }

declare global {
  /** Replaced with the release version when the release packs the CLI. */
  var KITMAN_CLI_VERSION: string | undefined
}

export const DefaultDocsSearchLimit = 8

const MaxDocsSearchLimit = 50

const ExcerptLength = 220

const TitleWeight = 3

const ExactNameWeight = 3

// Words that say nothing about a section, so a section can match every word that does.
const stopWords = new Set([
  'a',
  'an',
  'the',
  'in',
  'into',
  'to',
  'of',
  'on',
  'for',
  'from',
  'with',
  'my',
  'its',
  'and',
  'or',
  'how',
  'do',
  'i',
  'is',
  'it',
  'what',
  'can'
])

const words = (text: string) =>
  text
    .replaceAll(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(word => word.length > 0)

/** Folds plurals and verb endings, so "agents" finds "agent" and "overriding" finds "override". */
const stem = (word: string) => {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`

  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3)

  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2)

  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -1).replace(/e$/u, '')

  const singular = word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word

  return singular.replace(/e$/u, '')
}

const terms = (text: string) => words(text).map(stem)

type IndexedSection = {
  readonly section: DocSection
  readonly frequencies: ReadonlyMap<string, number>
  readonly length: number
}

const indexSections = (sections: readonly DocSection[]) => {
  const indexed: IndexedSection[] = sections.map(section => {
    const frequencies = new Map<string, number>()
    const add = (term: string, weight: number) => frequencies.set(term, (frequencies.get(term) ?? 0) + weight)

    for (const term of terms(section.title)) add(term, TitleWeight)
    const textTerms = terms(section.text)

    for (const term of textTerms) add(term, 1)

    return { section, frequencies, length: textTerms.length }
  })

  const documentFrequency = new Map<string, number>()

  for (const { frequencies } of indexed)
    for (const term of frequencies.keys()) documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1)

  const averageLength = indexed.reduce((sum, { length }) => sum + length, 0) / Math.max(indexed.length, 1)

  return { indexed, documentFrequency, averageLength }
}

let shippedIndex: ReturnType<typeof indexSections> | undefined

const shipped = () => (shippedIndex ??= indexSections(docsIndex))

/**
 * Ranks the docs sections for `query` by BM25, title words counting thrice, favouring sections that match every word,
 * the SDK export a query word names and the section it is the title of, plural or not.
 */
export function searchDocs(input: { readonly query: string; readonly limit?: number | undefined }): DocsSearchResult {
  const index = shipped()
  const queryTerms = [...new Set(words(input.query).filter(word => !stopWords.has(word)))].map(stem)
  const whole = input.query.trim().toLowerCase()
  const named = new Set(whole.match(/[a-z0-9_]+/gu))
  const limit = Math.min(Math.max(Math.floor(input.limit ?? DefaultDocsSearchLimit), 1), MaxDocsSearchLimit)

  const scored = index.indexed.flatMap(({ section, frequencies, length }) => {
    let score = 0
    let matched = 0

    for (const term of queryTerms) {
      const frequency = frequencies.get(term) ?? 0

      if (frequency === 0) continue
      matched += 1
      const sections = index.documentFrequency.get(term) ?? 0
      const idf = Math.log(1 + (index.indexed.length - sections + 0.5) / (sections + 0.5))
      score += (idf * frequency * 2.2) / (frequency + 1.2 * (0.25 + (0.75 * length) / index.averageLength))
    }

    const asked =
      named.has(exportName(section).toLowerCase()) || terms(section.title).join(' ') === terms(whole).join(' ')

    const weight = asked ? ExactNameWeight : 1

    return matched === 0 ? [] : [{ section, score: score * weight * (matched / queryTerms.length) }]
  })

  const ranked = scored.toSorted((left, right) => right.score - left.score)

  return {
    items: ranked.slice(0, limit).map(({ section, score }) => ({
      title: section.title,
      path: section.path,
      link: pinnedLink(section.link),
      excerpt: excerpt(section, queryTerms),
      score: Math.round(score * 100) / 100
    })),
    total: ranked.length
  }
}

/** A section's whole text with the sections nested under it; a guide's slug reads the whole guide. */
export function readDoc(input: { readonly path: string }): DocsReadResult {
  const sections = docsIndex
  const path = guidePath(pathOfLink(input.path.trim()))

  const exact = sections.findIndex(section => section.path === path)

  const start = exact >= 0 ? exact : sections.findIndex(section => section.path.toLowerCase() === path.toLowerCase())

  const section = sections[start]

  if (section === undefined)
    return {
      error: {
        code: 'doc_not_found',
        message: `No docs section at ${input.path}. Search with kitman docs search, or kitman.docs.search in Code Mode.`,
        suggestions: searchDocs({ query: path, limit: 5 }).items.map(hit => hit.path)
      }
    }

  const page = pageOf(section.path)
  const nested: DocSection[] = []

  for (const next of sections.slice(start + 1)) {
    if (pageOf(next.path) !== page || next.level <= section.level) break
    nested.push(next)
  }

  return {
    title: section.title,
    path: section.path,
    link: pinnedLink(section.link),
    text: [section, ...nested].map(part => part.text).join('\n\n')
  }
}

/** A guide's web link, absolute or not, as its path; anything else as it is. */
const pathOfLink = (link: string) => {
  const page = /^(?:https:\/\/[^/]+)?\/?(?:knowledge\/)?docs(?:\/(.*))?$/u.exec(link)

  return page === null ? link : page[1] || 'index'
}

const UnpinnedSdkLink = 'https://cdn.jsdelivr.net/npm/@kitman-sh/sdk/'

/** An SDK declaration's link at the SDK version released with this CLI, once the release stamps one. */
export const pinnedLink = (link: string, version = globalThis.KITMAN_CLI_VERSION) =>
  version === undefined || !link.startsWith(UnpinnedSdkLink)
    ? link
    : link.replace(UnpinnedSdkLink, `https://cdn.jsdelivr.net/npm/@kitman-sh/sdk@${version}/`)

const pageOf = (path: string) => path.split('#')[0]

const exportName = (section: DocSection) => (section.path.startsWith('sdk/') ? (section.path.split('#')[1] ?? '') : '')

/** A guide's section without its heading, which is the hit's title, and without its Markdown. */
const proseOf = (text: string) =>
  text
    .replace(/^#+ .*$/mu, '')
    .replaceAll(/^\s*(?:```.*|#+ |>(?: \[!\w+\]$)?|[-*] |\|[\s|:-]+\|$)/gmu, '')
    .replaceAll(/^\|\s*(.*?)\s*\|$/gmu, (_, cells: string) => `${cells.replaceAll('|', '·')}.`)
    .replaceAll(/^\*\*(.+)\*\*$/gmu, '$1:')
    .replaceAll(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replaceAll(/\*\*|`/gu, '')

/** The window of a section's text holding the most of the query's words. */
function excerpt(section: DocSection, queryTerms: readonly string[]) {
  const plain = (section.path.startsWith('sdk/') ? section.text : proseOf(section.text)).replaceAll(/\s+/gu, ' ').trim()

  const lower = plain.toLowerCase()

  const hits = queryTerms.flatMap(term =>
    [...lower.matchAll(new RegExp(`\\b${term}`, 'gu'))].map(match => ({ term, at: match.index }))
  )

  const termsFrom = (from: number) =>
    new Set(hits.flatMap(hit => (hit.at >= from && hit.at < from + ExcerptLength - 20 ? [hit.term] : []))).size

  const starts = [0, ...hits.map(hit => Math.max(0, plain.lastIndexOf(' ', Math.max(0, hit.at - 40)) + 1))]
  const from = starts.reduce((best, candidate) => (termsFrom(candidate) > termsFrom(best) ? candidate : best), 0)
  const more = from + ExcerptLength < plain.length
  const window = plain.slice(from, from + ExcerptLength)

  return `${from > 0 ? '…' : ''}${more ? window.slice(0, window.lastIndexOf(' ')) : window}${more ? '…' : ''}`
}
