import { redactCredentials } from '@kitman/core/redaction'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { readSessionRange, sessionFileSize } from './harness-sessions'

/** Where a Harness writes its own log under its home, one file a run, named so the latest sorts last. */
const harnessLogs = new Map([['antigravity', '.gemini/antigravity-cli/log']])

/** The end of a log that the diagnosis reads; its errors near the end are the ones that stopped the Harness. */
const logTailBytes = 256 * 1024

const loggedErrorsKept = 8

/** A glog line, as `E1129 18:12:01.123456   74 server.go:282] …`, its level, local time and the message it records. */
const glogLine = /^([IWEF])(\d{4} \d{2}:\d{2}:\d{2}\.\d+)\s+\d+ [^\]]+\] (.+)$/

/** An error a Harness's log recorded, and when, as its `MMDD hh:mm:ss.ffffff` local time. */
export interface LoggedError {
  readonly said: string
  readonly written: string
}

/** The distinct errors a glog-style log recorded, latest last, with any line naming an error ID. */
export const loggedErrorEntries = (log: string): LoggedError[] => {
  const errors = log.split('\n').flatMap(line => {
    const [, level, written, said] = glogLine.exec(line.trim()) ?? []

    return said !== undefined && written !== undefined && (level === 'E' || level === 'F' || /error ID:/i.test(said))
      ? [{ said: said.trim(), written }]
      : []
  })

  const latest = new Map(errors.map(error => [error.said, error]))

  return errors
    .toReversed()
    .filter(error => latest.get(error.said) === error)
    .slice(0, loggedErrorsKept)
    .toReversed()
}

export const loggedErrors = (log: string) => loggedErrorEntries(log).map(error => error.said)

const pieceChars = 2_000

const diagnosisChars = 8_000

/** Kitman redacts Secrets only in text it gets whole, so a piece too long is left out rather than cut. */
const whole = (said: string) => {
  const redacted = redactCredentials(said)

  return redacted.length <= pieceChars ? redacted : `[${redacted.length} characters left out]`
}

/** What the Harness said of the error that stopped it; undefined when it said nothing. */
export const harnessErrorDiagnosis = (said: {
  readonly sessionError?: string
  readonly loggedErrors: readonly string[]
}) => {
  const session = said.sessionError === undefined ? [] : [`Its session's last error: ${whole(said.sessionError)}`]
  const logged = said.loggedErrors.map(error => `- ${whole(error)}`)

  // The latest errors are kept when all of them do not fit.
  while (
    logged.length > 0 &&
    [...session, 'Its log ended with these errors:', ...logged].join('\n').length > diagnosisChars
  )
    logged.shift()

  const lines = [...session, ...(logged.length === 0 ? [] : ['Its log ended with these errors:', ...logged])]

  return lines.length === 0 ? undefined : lines.join('\n')
}

/** The errors the Harness's own log for this attempt recorded; none when it keeps no log or Kitman cannot read it. */
export const harnessLogErrors = (harness: string, home: string) =>
  Effect.gen(function* () {
    const directory = harnessLogs.get(harness)

    if (directory === undefined) return Array.of<LoggedError>()
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const logs = path.join(home, directory)

    if (!(yield* fs.exists(logs))) return []

    const latest = (yield* fs.readDirectory(logs))
      .filter(name => name.endsWith('.log'))
      .toSorted()
      .at(-1)

    if (latest === undefined) return []
    // The agent can write its home, so the log is read only as a real file inside it.
    const place = { path: path.join(logs, latest), confinedTo: home }
    const size = yield* sessionFileSize(place)
    const from = Math.max(0, size - logTailBytes)
    const text = new TextDecoder().decode(yield* readSessionRange(place, from, logTailBytes))

    return loggedErrorEntries(from === 0 ? text : text.slice(text.indexOf('\n') + 1))
  }).pipe(
    Effect.catch(error =>
      Effect.as(Effect.logWarning('runner_harness_log_unread', error.message), Array.of<LoggedError>())
    )
  )
