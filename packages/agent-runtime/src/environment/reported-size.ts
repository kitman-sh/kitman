import type { ReportedSize, SizedWork } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import type { EnvironmentSize } from './environment-sizes'

/** The name a repository's setup runs under: no `CheckName`, since a check may be called `setup`. */
export const setupCommandName = '@setup'

const sizedWork = ({ work, name }: EnvironmentSize): SizedWork | undefined => {
  if (name === setupCommandName) return { kind: 'setup' }

  if (name !== undefined) return { kind: 'check', check: name }

  return work.kind === 'check' || work.kind === 'other' || work.kind === 'spare' ? undefined : { kind: work.kind }
}

/** A size as Kitman takes it; none for work it does not size, as a whole Environment of checks. */
export const reportedSize = (size: EnvironmentSize): ReportedSize | undefined => {
  const work = sizedWork(size)

  if (work === undefined) return undefined
  const { repoBindingId, workUnitId } = size.work

  return {
    id: size.id,
    environment: size.environment,
    ...(repoBindingId === undefined ? undefined : { repoBindingId }),
    ...(workUnitId === undefined ? undefined : { workUnitId }),
    work,
    peakMemoryMib: size.peakMemoryMib,
    cpuMillis: size.cpuMillis,
    durationMillis: size.durationMillis,
    partial: size.partial,
    endedAt: toDate(size.endedAtMillis ?? size.startedAtMillis + size.durationMillis).toISOString()
  }
}
