import type { TarEntry } from '@kitman/core/tar'

/** One step of an extraction. Paths are absolute with the extraction directory as `/`. */
export type ExtractionStep =
  /** Extract the files and directories in these bytes of the tar. */
  | { readonly kind: 'files'; readonly start: number; readonly end: number }
  | { readonly kind: 'remove'; readonly path: string }
  | { readonly kind: 'symlink'; readonly path: string; readonly target: string }
  | { readonly kind: 'hardlink'; readonly path: string; readonly target: string }

export type ExtractionPlan =
  | { readonly steps: readonly ExtractionStep[] }
  | { /** The entry that links out. */ readonly escaping: string }
  | { /** The entry with no place to go. */ readonly blocked: string; readonly reason: string }

type Link = { readonly entry: string; readonly target: string; readonly climbs: boolean }

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/'

const childOf = (directory: string, name: string) => (directory === '/' ? `/${name}` : `${directory}/${name}`)

/** Where Bun.Archive writes `entry`, relative to `/`: `../` stops there. */
const landing = (entry: string) => {
  const names: string[] = []

  for (const name of entry.split('/')) {
    if (name === '..') names.pop()
    else if (name !== '' && name !== '.') names.push(name)
  }

  return names.join('/')
}

/** How many links Linux follows in one path before it gives up. */
const maxLinksFollowed = 40

type Destination =
  | { readonly kind: 'inside'; readonly path: string }
  | { readonly kind: 'outside' }
  | { readonly kind: 'endless' }

const outside: Destination = { kind: 'outside' }

/** `target` from the directory `base`, following `links` as the kernel would. */
const follow = (links: ReadonlyMap<string, Link>, base: string, target: string): Destination => {
  if (target.startsWith('/')) return outside
  const pending = target.split('/').toReversed()
  let current = base
  let followed = 0

  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (name === '' || name === '.') continue

    if (name === '..') {
      if (current === '/') return outside
      current = parentOf(current)
      continue
    }

    current = childOf(current, name)
    const link = links.get(current)

    if (link === undefined) continue

    if (link.target.startsWith('/')) return outside

    if (followed === maxLinksFollowed) return { kind: 'endless' }
    followed += 1
    current = parentOf(current)

    for (const part of link.target.split('/').toReversed()) pending.push(part)
  }

  return { kind: 'inside', path: current }
}

/**
 * How to extract `entries` with the links Bun.Archive leaves out, or the entry whose link leads out of the directory.
 *
 * A symlink with `..` in its target is made after everything else, as GNU tar does. Until then every symlink on disk
 * leads down, so no entry can be written through one to outside the directory. The directories above a link stay
 * directories, so it is made where its target was checked from.
 */
export const planExtraction = (entries: readonly TarEntry[]): ExtractionPlan => {
  const steps: ExtractionStep[] = []
  const links = new Map<string, Link>()
  /** Every directory above a link. One whose link is replaced holds the replacement. */
  const linkParents = new Set<string>()
  let filesStart = 0

  const extractUpTo = (end: number) => {
    if (filesStart < end) steps.push({ kind: 'files', start: filesStart, end })
    filesStart = end
  }

  /** `file` from `/` with the links in its parent directories followed, but not a link at `file` itself. */
  const locate = (file: string): Destination => {
    const nameStart = file.lastIndexOf('/') + 1
    const name = file.slice(nameStart)

    if (['', '.', '..'].includes(name)) return follow(links, '/', file)
    const parent = follow(links, '/', file.slice(0, nameStart))

    return parent.kind === 'inside' ? { kind: 'inside', path: childOf(parent.path, name) } : parent
  }

  const leadsOut = (path: string, { target }: Link) => follow(links, parentOf(path), target).kind === 'outside'

  const addLink = (path: string, link: Link) => {
    links.set(path, link)

    for (let directory = path; directory !== '/';) {
      directory = parentOf(directory)
      linkParents.add(directory)
    }
  }

  for (const { path: entry, type, link: target, start, end } of entries) {
    const isHardlink = type === '1'
    const isLink = isHardlink || type === '2'
    const place = locate(landing(entry))
    const original = isHardlink ? locate(target) : undefined

    if (
      place.kind === 'outside' ||
      original?.kind === 'outside' ||
      (isHardlink && follow(links, '/', target).kind === 'outside')
    )
      return { escaping: entry }

    if (place.kind === 'endless' || original?.kind === 'endless')
      return { blocked: entry, reason: 'too many levels of symbolic links' }

    const { path } = place
    const source = original?.path

    if (isLink && (path === '/' || linkParents.has(path)))
      return { blocked: entry, reason: 'a link cannot replace a directory that is not empty' }

    const linked = source === undefined ? undefined : links.get(source)
    const replaced = source === path ? undefined : links.get(path)

    if (isLink) {
      extractUpTo(start)
      filesStart = end
    }

    if (replaced !== undefined) {
      links.delete(path)

      if (!replaced.climbs) {
        if (!isLink) extractUpTo(start)
        steps.push({ kind: 'remove', path })
      }
    }

    if (!isLink) continue

    if (source !== undefined && linked === undefined) steps.push({ kind: 'hardlink', path, target: source })
    else if (source !== path) {
      // A hardlink to a symlink is that symlink under another name.
      const linkTarget = linked?.target ?? target
      const link = { entry, target: linkTarget, climbs: linkTarget.split('/').includes('..') }
      addLink(path, link)

      if (leadsOut(path, link)) return { escaping: entry }

      if (!link.climbs) steps.push({ kind: 'symlink', path, target: linkTarget })
    }
  }

  extractUpTo(entries.at(-1)?.end ?? 0)

  for (const [path, link] of links) {
    // A later entry can turn a link that stayed inside into one that leads out.
    if (leadsOut(path, link)) return { escaping: link.entry }

    if (link.climbs) steps.push({ kind: 'symlink', path, target: link.target })
  }

  return { steps }
}
