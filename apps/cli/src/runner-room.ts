import type { RunnerRoom, RunnerRoomItem, RunnerRoomMemorySum } from '@kitman/core'
import { repositoryName } from './runner-sizes'

const memory = (mib: number) => (mib < 1024 ? `${Math.round(mib)} MiB` : `${(mib / 1024).toFixed(1)} GiB`)

const formatDelta = (millis: number | undefined): string => {
  if (millis === undefined) return 'n/a'

  if (millis === 0) return '0 s'
  const absSeconds = Math.abs(millis) / 1000

  const formatted =
    absSeconds >= 3600
      ? `${(absSeconds / 3600).toFixed(1)} h`
      : absSeconds >= 60
        ? `${(absSeconds / 60).toFixed(1)} min`
        : `${Math.round(absSeconds)} s`

  return millis < 0 ? `${formatted} earlier` : `${formatted} later`
}

const formatMemorySum = (sum: RunnerRoomMemorySum) =>
  sum.mayUseMemoryMib === undefined
    ? memory(sum.memoryMib)
    : `${memory(sum.memoryMib)} / ${memory(sum.mayUseMemoryMib)}`

const itemLabel = (item: RunnerRoomItem) => {
  const kind = item.kind.replaceAll('_', '-')
  const detail = item.step ?? (item.repository === undefined ? undefined : repositoryName(item.repository))

  return detail === undefined ? `${kind} (${item.id})` : `${kind} ${detail} (${item.id})`
}

/** Human-readable lines for `kitman runner room <runner> [--days <n>]`. */
export const formatRunnerRoom = (room: RunnerRoom): readonly string[] => {
  const lines: string[] = [
    `Room comparison (last ${room.days} days, since ${room.since})`,
    room.note,
    '',
    `Median: ${formatDelta(room.earlierOrLaterMedianMillis)}`,
    `Total: ${formatDelta(room.earlierOrLaterTotalMillis)}`,
    `Held by auto: ${room.heldCount}`,
    `Used more than reserved: ${room.usedMoreThanReserved}`,
    `Highest expected sum: ${formatMemorySum(room.highestExpected)}`,
    `Highest real sum: ${formatMemorySum(room.highestReal)}`
  ]

  if (room.otherBackendCount > 0)
    lines.push(
      `Other backends left out of real sum: ${room.otherBackendCount} Work Unit${room.otherBackendCount === 1 ? '' : 's'} (counted in expected sum at default size)`
    )

  if (room.hidden > 0) lines.push(`${room.hidden} item${room.hidden === 1 ? '' : 's'} in work you may not see`)

  if (room.items.length > 0) {
    lines.push('', 'Work:')

    for (const item of room.items) {
      const parts = [
        itemLabel(item),
        `auto: ${item.autoStartedAt ?? 'not started'}`,
        `set: ${item.startedAt ?? 'not started'}`,
        ...(item.differenceMillis === undefined ? [] : [`diff: ${formatDelta(item.differenceMillis)}`]),
        ...(item.waitedFor === undefined ? [] : [`waited: ${item.waitedFor}`]),
        ...(item.heldReason === undefined ? [] : [`held: ${item.heldReason}`])
      ]

      lines.push(`  ${parts.join(' | ')}`)
    }
  } else if (room.hidden === 0) {
    lines.push('', 'No recorded Work Units or unclaimed Environments in this window.')
  }

  return lines
}
