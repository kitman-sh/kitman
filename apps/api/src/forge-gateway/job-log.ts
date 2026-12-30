import { stripVTControlCharacters } from 'node:util'
import { redactedOutputTail } from '@kitman/core'

/** What GitHub Actions prints as a job's step fails; what follows is its own cleanup. */
const failedStep = /##\[error\]Process completed with exit code \d+\.?/gu

/** The time GitHub Actions puts before each line. */
const lineTimes = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z ?/gmu

/**
 * The redacted end of a failed job's log, at most `maxChars` of it: up to where its last failed step ended, without
 * colours and the forge's own line times, which would take the place of what the job printed.
 */
export const jobLogTail = (log: string, maxChars?: number) => {
  const failed = [...log.matchAll(failedStep)].at(-1)
  const printed = failed === undefined ? log : log.slice(0, failed.index + failed[0].length)

  return redactedOutputTail(stripVTControlCharacters(printed).replaceAll(lineTimes, ''), maxChars)
}
