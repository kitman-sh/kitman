import type { RunnerRepository, RunnerSizes, SizedWork, WorkSize } from '@kitman/core'

const memory = (mib: number) => (mib < 1024 ? `${Math.round(mib)} MiB` : `${(mib / 1024).toFixed(1)} GiB`)

const cores = (used: number) => String(Number(used.toFixed(2)))

const duration = (millis: number) => {
  const seconds = Math.round(millis / 1000)

  const parts = [
    [Math.floor(seconds / 3600), 'h'],
    [Math.floor(seconds / 60) % 60, 'min'],
    [seconds % 60, 's']
  ] as const

  return parts.flatMap(([count, unit]) => (count === 0 ? [] : [`${count} ${unit}`])).join(' ') || '0 s'
}

const shown = ({ memoryMib, cores: used, durationMillis }: WorkSize) =>
  `${memory(memoryMib)}, ${cores(used)} cores, ${duration(durationMillis)}`

export const repositoryName = ({ owner, name, pathPrefix }: RunnerRepository) =>
  [owner, name, ...(pathPrefix === undefined ? [] : [pathPrefix])].join('/')

export const workKindName = (kind: SizedWork['kind']) => kind.replaceAll('_', '-')

/** One row per kind of work, or check, of a repository. */
export const sizeRows = ({ items }: RunnerSizes) =>
  items.map(item => ({
    repository: item.repository === undefined ? 'none' : repositoryName(item.repository),
    work: item.work.kind === 'check' ? `check ${item.work.check}` : workKindName(item.work.kind),
    sizes: item.sizes,
    expected: shown(item.expected),
    highest: shown(item.highest)
  }))
