import { isRunFileRefusalReason, runFileRefusalWords } from '@kitman/core'
import { expiredReason, prunedReason } from './workspace-storage'

/** What a file's record says about why it is not available. */
export type UnkeptFile = {
  readonly status: string
  readonly reason: string | null
  readonly removedBy: string | null
  readonly refusedLimit: number | null
  readonly refusedActual: number | null
}

/** Why Kitman holds no available copy of a file, or nothing when the file says no more; `noun` names it mid-sentence. */
export const runFileNotKept = (file: UnkeptFile, noun: string) => {
  const subject = `${noun.charAt(0).toUpperCase()}${noun.slice(1)}`

  switch (file.status) {
    case 'removing':
    case 'expired':
    case 'removed':
      return file.reason === prunedReason
        ? `Kitman expired ${noun} to make room for newer Run Files once Workspace storage was full.`
        : file.removedBy === null && file.reason === expiredReason
          ? `${subject} expired with the Workspace's retention for Run Files.`
          : `${subject} was removed.`
    case 'uploading':
      return `Kitman did not keep ${noun}: its upload never finished.`
    case 'rejected':
      return file.reason === 'discarded'
        ? `Kitman did not keep ${noun}: its Run settled before the upload finished.`
        : `Kitman did not keep ${noun}: the upload did not match what the Runner declared.`
    case 'refused':
      return file.reason !== null && isRunFileRefusalReason(file.reason)
        ? `Kitman did not keep ${noun}: ${runFileRefusalWords({
            reason: file.reason,
            ...(file.refusedLimit === null ? undefined : { limit: file.refusedLimit }),
            ...(file.refusedActual === null ? undefined : { actual: file.refusedActual })
          })}.`
        : undefined
    default:
      return undefined
  }
}
