import type { Runner, RunnerRoom, RunnerRoomItem, RunnerRoomItemKind, RunnerRoomMemorySum } from '@kitman/core'
import { environmentWorkOf } from '@kitman/core/browser'
import type { RoomReason } from '@kitman/core/room-plan'

const dayMs = 86_400_000

/** Maximum number of Work Units shown in the Automatic workload table. */
export const maxShownRoomItems = 20

/** Whether the Runner runs both agents and checks in `vm`, matching the server's `runsRoomComparison`. */
export function runsAutomaticWorkload(runner: Pick<Runner, 'settings' | 'appliedSettings'>): boolean {
  if (runner.settings === undefined) return false

  const inEnvironments = environmentWorkOf({
    settings: runner.settings,
    appliedSettings: runner.appliedSettings
  })

  return inEnvironments.includes('agents') && inEnvironments.includes('checks')
}

const reasonLabels: Record<RoomReason, string> = {
  memory: 'Memory',
  processor: 'Processor',
  model_usage: 'Model usage'
}

export function roomReasonLabel(reason: RoomReason): string {
  return reasonLabels[reason]
}

const itemKindLabels: Record<RunnerRoomItemKind, string> = {
  agent: 'Agent',
  verification: 'Check',
  program: 'Program',
  measure: 'Measure',
  command: 'Command',
  after_merge: 'After merge',
  preparation: 'Preparation'
}

export function roomItemKindLabel(kind: RunnerRoomItemKind): string {
  return itemKindLabels[kind]
}

export function roomItemLabel(item: Pick<RunnerRoomItem, 'id' | 'kind' | 'step'>): string {
  const kind = roomItemKindLabel(item.kind)

  return item.step === undefined ? kind : `${kind} · ${item.step}`
}

export function roomItemSubline(item: Pick<RunnerRoomItem, 'backend' | 'repository'>): string | undefined {
  const parts: string[] = []

  if (item.repository !== undefined) parts.push(`${item.repository.owner}/${item.repository.name}`)

  if (item.backend !== 'vm') parts.push(item.backend)

  return parts.length === 0 ? undefined : parts.join(' · ')
}

/** Reasons explaining why `auto` waited on or held a Work Unit. */
export function roomItemReasons(item: Pick<RunnerRoomItem, 'waitedFor' | 'heldReason'>): readonly string[] {
  const lines: string[] = []

  if (item.waitedFor !== undefined) lines.push(`Waited for ${roomReasonLabel(item.waitedFor).toLowerCase()}`)

  if (item.heldReason !== undefined) {
    const heldLine = `Held for ${roomReasonLabel(item.heldReason).toLowerCase()}`

    if (item.heldReason === item.waitedFor) lines[0] = heldLine
    else lines.push(heldLine)
  }

  return lines
}

export function formatRoomDelta(millis: number | undefined): string {
  if (millis === undefined) return 'No paired starts yet'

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

export function formatRoomMemory(mib: number): string {
  return mib < 1024 ? `${Math.round(mib)} MiB` : `${(mib / 1024).toFixed(1)} GiB`
}

export function formatRoomMemorySum(sum: RunnerRoomMemorySum): string {
  return sum.mayUseMemoryMib === undefined
    ? formatRoomMemory(sum.memoryMib)
    : `${formatRoomMemory(sum.memoryMib)} of ${formatRoomMemory(sum.mayUseMemoryMib)}`
}

/** Summarizes how many held Work Units waited on each reason, including any hidden from the reader. */
export function roomHeldSummary(room: Pick<RunnerRoom, 'heldCount' | 'items'>): string | undefined {
  if (room.heldCount === 0) return undefined

  const counts = new Map<RoomReason, number>()
  let visibleHeld = 0

  for (const item of room.items) {
    if (item.heldReason === undefined || item.startedAt === undefined) continue
    visibleHeld += 1
    counts.set(item.heldReason, (counts.get(item.heldReason) ?? 0) + 1)
  }

  const parts: string[] = []

  for (const [reason, count] of counts) {
    parts.push(`${count} for ${roomReasonLabel(reason).toLowerCase()}`)
  }

  const unseen = room.heldCount - visibleHeld

  if (unseen > 0) parts.push(`${unseen} in work you may not see`)

  return parts.length === 0 ? undefined : parts.join(', ')
}

export function isShortRoomWindow(room: Pick<RunnerRoom, 'since'>, now: number): boolean {
  const sinceMs = Date.parse(room.since)

  return Number.isFinite(sinceMs) && now - sinceMs < dayMs
}

export function roomHiddenLine(hidden: number): string {
  return `${hidden} Work Unit${hidden === 1 ? '' : 's'} in work you may not see`
}

export function roomOtherBackendTitle(count: number): string {
  return `${count} Work Unit${count === 1 ? '' : 's'} in another backend excluded`
}
