import type { MarkdownDocument } from 'comark'

export type Version = {
  readonly version: string
  /** The day it was tagged, as `2026-12-26`. */
  readonly day: string
}

/** A release as GitHub gives it, less what the site doesn't use. */
export type PublishedRelease = Version & {
  readonly name: string
  /** Its notes, in Markdown. */
  readonly body: string
}

/** What `content/releases.json` keeps, for a build that can't reach GitHub. */
export type ReleaseSnapshot = {
  /** Every version there is, oldest first. */
  readonly versions: readonly Version[]
  /** The newest ones with notes, newest first. */
  readonly releases: readonly PublishedRelease[]
}

export type Release = Version & {
  readonly title: string
  readonly highlights: readonly string[]
  readonly notes: MarkdownDocument['nodes']
}

export type Changelog = {
  /** Every version, oldest first. */
  readonly versions: readonly Version[]
  /** The newest ones with their notes, newest first. */
  readonly releases: readonly Release[]
}

/** How many releases the page shows with their notes. GitHub has them all. */
export const releasesShown = 20

/** `Kitman 0.172.0: choose which Runners deploy` without the part the page shows beside it. */
export const releaseTitle = (name: string) => {
  const title = name.replace(/^Kitman \d+\.\d+\.\d+\S*: /u, '')

  return title.charAt(0).toUpperCase() + title.slice(1)
}

/** What a reader who only uses Kitman can pass over. It is still in the notes. */
const aside = /^(?:before you upgrade|breaking changes|known limits|groundwork|for |if you )/iu

/** The notes start each change with a bold sentence, or a bold phrase that runs on to the end of one. */
const change = /^- \*\*(?!Known )(?<bold>[^*]+)\*\*(?<rest>(?<![.!?]\*\*).*?[.!?](?=\s|$))?/gmu

/** The first change of each part of the notes, and then their second ones, until there are enough for a glance. */
export const releaseHighlights = (body: string) =>
  body
    .split(/^## /mu)
    .slice(1)
    .filter(part => !aside.test(part))
    .flatMap((part, index) =>
      Array.from(part.matchAll(change), (found, nth) => ({
        index,
        nth,
        says: `${found.groups?.bold ?? ''}${found.groups?.rest ?? ''}`
      }))
    )
    .toSorted((one, other) => one.nth - other.nth || one.index - other.index)
    .slice(0, 4)
    .toSorted((one, other) => one.index - other.index || one.nth - other.nth)
    .map(({ says }) => says)

/** The notes without what their writer left for machines: hidden comments, and the keys of Kitman's own Tasks. */
export const readableNotes = (body: string) =>
  body
    .replaceAll(/<!--[\s\S]*?-->/gu, '')
    .replaceAll(/, KIT-\d+\b/gu, '')
    .trim()

/** Every version there is: those we know of, and the releases since. */
export const mergeVersions = (known: readonly Version[], releases: readonly Version[]): readonly Version[] => {
  const names = new Set(known.map(({ version }) => version))

  const since = releases.flatMap(({ version, day }) => (names.has(version) ? [] : [{ version, day }]))

  return [...known, ...since.toReversed()].toSorted((one, other) => one.day.localeCompare(other.day))
}

const dayFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' })

const shortDayFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })

/** `26 December`. */
export const dayText = (day: string) => dayFormat.format(new Date(day))

/** `26 Dec`. */
export const shortDayText = (day: string) => shortDayFormat.format(new Date(day))

const dayLength = 24 * 60 * 60 * 1000

/** The versions of each of the last `count` days, up to the day of the newest one. */
export const versionDays = (versions: readonly Version[], count: number) => {
  const newest = versions.at(-1)

  if (newest === undefined) return []
  const last = Date.parse(newest.day)

  return Array.from({ length: count }, (_, index) => {
    const day = new Date(last - (count - 1 - index) * dayLength).toISOString().slice(0, 10)

    return { day, versions: versions.flatMap(({ version, day: tagged }) => (tagged === day ? [version] : [])) }
  })
}

/** The lowest place that is `width` days wide: where Kitman fits between the piles. Of equals, the last. */
export const lowestPlace = (heights: readonly number[], width: number) => {
  let best = { from: 0, height: Number.POSITIVE_INFINITY }

  for (let from = 0; from + width <= heights.length; from += 1) {
    const height = Math.max(...heights.slice(from, from + width))

    if (height <= best.height) best = { from, height }
  }

  return best
}

const escapes = new Map([
  ['&', '&amp;'],
  ['<', '&lt;'],
  ['>', '&gt;'],
  ['"', '&quot;']
])

const escapeXml = (text: string) => text.replaceAll(/[&<>"]/gu, character => escapes.get(character) ?? character)

/** The changelog as an Atom feed. */
export const releaseFeed = (releases: readonly Release[], url: string) => {
  const entries = releases.map(({ version, day, title, highlights }) => {
    const address = `${url}/changelog#${version}`
    const says = highlights.map(highlight => highlight.replaceAll('`', '')).join(' ')

    return [
      '  <entry>',
      `    <id>${address}</id>`,
      `    <title>${escapeXml(`${version}: ${title}`)}</title>`,
      `    <link href="${address}"/>`,
      `    <updated>${day}T00:00:00Z</updated>`,
      `    <summary>${escapeXml(says === '' ? title : says)}</summary>`,
      '  </entry>'
    ].join('\n')
  })

  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<feed xmlns="http://www.w3.org/2005/Atom">',
    `  <id>${url}/changelog</id>`,
    '  <title>Kitman changelog</title>',
    '  <author><name>Kitman</name></author>',
    `  <link href="${url}/changelog"/>`,
    `  <link rel="self" href="${url}/changelog.xml"/>`,
    `  <updated>${releases[0]?.day ?? '1970-01-01'}T00:00:00Z</updated>`,
    ...entries,
    '</feed>',
    ''
  ].join('\n')
}
