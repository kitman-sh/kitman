import { formatBytes, maxRunFileRetentionDays } from '@kitman/core/browser'
import type { WorkspaceStorageSaved, WorkspaceStorageSettings } from '@kitman/core/browser'

export const meterLabel = (storage: Pick<WorkspaceStorageSettings, 'usedBytes' | 'quotaBytes'>) =>
  `${formatBytes(storage.usedBytes)} of ${formatBytes(storage.quotaBytes)} used`

const percentOf = (bytes: number, quotaBytes: number) =>
  quotaBytes === 0 ? 0 : Math.min(100, Math.round((bytes / quotaBytes) * 100))

export const usedPercent = (storage: Pick<WorkspaceStorageSettings, 'usedBytes' | 'quotaBytes'>) =>
  percentOf(storage.usedBytes, storage.quotaBytes)

export const meterParts = (storage: Pick<WorkspaceStorageSettings, 'byPurpose' | 'quotaBytes'>) =>
  (
    [
      ['runFile', 'Run files'],
      ['taskAsset', 'Task files'],
      ['checkpoint', 'Agent session checkpoints']
    ] as const
  ).map(([purpose, label]) => ({
    purpose,
    label,
    size: formatBytes(storage.byPurpose[purpose]),
    percent: percentOf(storage.byPurpose[purpose], storage.quotaBytes)
  }))

const days = (count: number) => `${count} ${count === 1 ? 'day' : 'days'}`

export const retentionEffect = (retention: { readonly days: number | null }) =>
  retention.days === null
    ? 'Saving keeps Run files as long as their Run.'
    : `Saving expires the files of Runs that settled more than ${days(retention.days)} ago, and frees their space.`

export const savedMessage = (saved: Pick<WorkspaceStorageSaved, 'runFileRetentionDays' | 'willExpire'>) => {
  if (saved.runFileRetentionDays === null) return 'Saved. Run files are kept as long as their Run.'

  if (saved.willExpire === 0) return 'Saved. No files expire now.'

  return `Saved. ${saved.willExpire} ${saved.willExpire === 1 ? 'file' : 'files'} will expire within the hour.`
}

/** An empty field keeps Run files as long as their Run. */
export const parseRetention = (input: string): { readonly days: number | null } | { readonly error: string } => {
  const trimmed = input.trim()

  if (trimmed === '') return { days: null }

  const parsed = Number(trimmed)

  return /^\d+$/.test(trimmed) && parsed >= 1 && parsed <= maxRunFileRetentionDays
    ? { days: parsed }
    : { error: `Enter a whole number of days from 1 to ${maxRunFileRetentionDays}, or leave it empty.` }
}
