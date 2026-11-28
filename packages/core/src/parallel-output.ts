import { redactCredentials, redactedOutputTail } from './redaction'

/** A command `bun run --parallel` ran that exited non-zero or was killed, as its prefixed last line says. */
export type ParallelFailure = { readonly command: string; readonly ending: string }

export type ParallelFailureOutput = ParallelFailure & { readonly lines: readonly string[] }

const maxLineLength = 1_000

// oxlint-disable-next-line no-control-regex -- terminal colours start with ESC
const ansiColours = /\u001B\[[\d;]*m/gu

/** `bun run --parallel` pads each command to the widest and ends a failed one with this line, at its first ` | `. */
const failedEnding = /^(\S(?:(?! +\| ).)*) +\| (?:Exited with code (\d+)|Signaled: (SIG[A-Z\d]+))$/u

const printed = (line: string) => line.slice(0, maxLineLength).replaceAll(ansiColours, '').trimEnd()

export const parallelFailureOfLine = (line: string): ParallelFailure | undefined => {
  const found = failedEnding.exec(printed(line))

  if (found === null || found[2] === '0') return undefined

  return {
    command: found[1] ?? '',
    ending: found[2] === undefined ? `was signaled ${found[3]}` : `exited with code ${found[2]}`
  }
}

/** What `command` printed on `line` of `bun run --parallel`'s output; `undefined` for another command's line. */
export const parallelCommandOutput = (line: string, command: string): string | undefined => {
  const text = printed(line)

  if (!text.startsWith(command)) return undefined

  return /^ +\| ?(.*)$/su.exec(text.slice(command.length))?.[1]
}

const failuresBudget = 3_300

const headerLimit = 600

const headerStart = 'Failed in parallel: '

const lastLinesWithin = (lines: readonly string[], budget: number) => {
  const kept: string[] = []
  let left = budget

  for (const line of [...lines].reverse()) {
    if (line.length + 1 > left) {
      if (left > 1) kept.unshift(line.slice(-(left - 1)))

      break
    }

    kept.unshift(line)
    left -= line.length + 1
  }

  return kept
}

/**
 * The end of a failed check's output, led by the parallel commands that failed and the last lines each printed, which
 * the end alone can miss when another command printed after them. Redacted, and at most 8000 characters.
 */
export const outputTailWithParallelFailures = (failures: readonly ParallelFailureOutput[], output: string) => {
  if (failures.length === 0) return redactedOutputTail(output)

  const named = failures.map(failure => `\`${failure.command}\` ${failure.ending}`).join('; ')
  const header = redactCredentials(`${headerStart}${named}.`).slice(0, headerLimit)
  const each = Math.floor(failuresBudget / failures.length)

  const sections = failures.map(failure => {
    const title = redactCredentials(`--- ${failure.command} ---`).slice(0, each)
    const lines = lastLinesWithin(redactCredentials(failure.lines.join('\n')).split('\n'), each - title.length - 1)

    return [title, ...lines].join('\n')
  })

  return [header, ...sections, '--- end of output ---', redactedOutputTail(output)].join('\n')
}

/** The line of a tail `outputTailWithParallelFailures` made that names the commands that failed, if it has one. */
export const parallelFailuresHeader = (outputTail: string) =>
  outputTail.startsWith(headerStart) ? outputTail.split('\n', 1)[0] : undefined
