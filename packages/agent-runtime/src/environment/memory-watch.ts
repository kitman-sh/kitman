import * as Effect from 'effect/Effect'
import * as Stream from 'effect/Stream'
import * as SubscriptionRef from 'effect/SubscriptionRef'
import { type EnvironmentShell, environmentRoot } from '../environment-shell'
import { outOfMemory } from './engine-commands'

/** A process the kernel ended because the whole VM had no memory left. */
export type EndedForMemory = {
  /**
   * What the Environment's programs know it by, which is not what the kernel's log says: the VM has a pid namespace of
   * its own for them. Undefined for one that ran too briefly to be seen.
   */
  readonly pid: number | undefined
  /** What the kernel calls it: the start of its program's name. */
  readonly name: string
  /** Its command line, or its name when it ran too briefly for that to be seen. */
  readonly command: string
}

const endedProcesses = `ended_processes() { { kernel_log | grep 'Out of memory: Killed process' | tail -n 100; } 2>/dev/null; }`

const listEnded = `${outOfMemory}
${endedProcesses}
ended_processes || :`

/**
 * Waits until the kernel ends a process after the one of line $2, then prints the processes that are gone since shortly
 * before and each that it ended, and fails, so that what measures the Environment notes that it ran out of memory. The
 * last watch to start is the only one: a kept Environment still has that of an earlier attempt.
 */
const watch = `${outOfMemory}
${endedProcesses}
processes() { grep -as '' /proc/[0-9]*/comm /proc/[0-9]*/statm /proc/[0-9]*/cmdline | tr '\\000' ' ' | cut -c 1-1000; }
echo $$ >"$1"
now=
while [ "$(cat "$1")" = $$ ]; do
  before=$now
  now=$(processes)
  last=$(ran_out_of_memory)
  if [ -n "$last" ] && [ "$last" != "$2" ]; then
    # One that is ended still has to exit, and more may be.
    sleep 1
    { processes; echo :before; printf '%s\\n' "$now" "$before"; } | awk -F '[/:]' '
      $0 == ":before" { isBefore = 1; next }
      !isBefore { if ($4 == "cmdline") left[$3]; next }
      $3 in left { next }
      { text = substr($0, index($0, ":") + 1) }
      $4 == "comm" { name[$3] = text }
      $4 == "statm" { split(text, size, " "); pages[$3] = size[2] }
      $4 == "cmdline" && !($3 in seen) { seen[$3]; print ":gone " $3 " " pages[$3] " " name[$3] "\\t" text }'
    ended_processes
    exit 1
  fi
  sleep 1
done`

const watchFile = `${environmentRoot}/memory-watch`

/** Until a watch that could not run, or that the kernel ended too, is started again. */
const watchAgainAfter = '2 seconds'

/** For the watch to say what is known to have been ended. */
const noticedWithin = '5 seconds'

const endedLine = /Out of memory: Killed process \d+ \((.*?)\)(?:,? [a-z]|$)/u

const goneLine = /^:gone (\d+) (\d*) ([^\t]*)\t(.*)$/u

type Ended = EndedForMemory & { readonly line: string }

const endedIn = (log: string): readonly Ended[] =>
  log.split('\n').flatMap(line => {
    const name = goneLine.test(line) ? undefined : endedLine.exec(line)?.[1]

    return name === undefined ? [] : [{ line, pid: undefined, name, command: name }]
  })

type Process = { readonly pid: number; readonly name: string; readonly pages: number; readonly command: string }

const goneIn = (output: string): readonly Process[] =>
  output.split('\n').flatMap(line => {
    const [, pid, pages, name, command] = goneLine.exec(line) ?? []

    return pid === undefined || name === undefined || command === undefined
      ? []
      : [{ pid: Number(pid), pages: Number(pages), name, command: command.trim() }]
  })

/** What the watch printed: each process that was ended is the largest of its name that is gone. */
const endedOf = (output: string): readonly Ended[] => {
  const gone = new Map(goneIn(output).map(process => [process.pid, process]))

  return endedIn(output).map(ended => {
    const was = [...gone.values()]
      .filter(({ name }) => name === ended.name)
      .toSorted((one, other) => other.pages - one.pages)[0]

    if (was === undefined) return ended
    gone.delete(was.pid)

    return { ...ended, pid: was.pid, command: was.command }
  })
}

const after = (ended: readonly Ended[], line: string) => ended.slice(ended.findIndex(one => one.line === line) + 1)

/** Follows what the kernel of an Environment's VM ends for memory from now on. A container's own limit is none of it. */
export const memoryWatch = ({ own, executed }: Pick<EnvironmentShell, 'own' | 'executed'>, environment: string) =>
  Effect.gen(function* () {
    const listed = Effect.map(own(environment, listEnded), endedIn)
    const first = (yield* listed).at(-1)?.line ?? ''
    /** The last that was handed on. */
    const noticed = yield* SubscriptionRef.make(first)
    const known = new Map<string, Ended>()

    return {
      /** Hands on each process as it is ended, until it is interrupted. */
      follow: (onEnded: (ended: EndedForMemory) => Effect.Effect<void>) =>
        Effect.gen(function* () {
          const last = yield* SubscriptionRef.get(noticed)
          const { output } = yield* executed(environment, { command: ['sh', '-c', watch, 'sh', watchFile, last] })
          const ended = after(endedOf(output), last)
          const newest = ended.at(-1)

          if (newest === undefined) return yield* Effect.sleep(watchAgainAfter)

          for (const one of ended) known.set(one.line, one)
          yield* Effect.forEach(ended, onEnded, { discard: true })
          yield* SubscriptionRef.set(noticed, newest.line)
        }).pipe(
          Effect.catch(({ message }) =>
            Effect.andThen(
              Effect.logDebug('environment_memory_not_watched', { environment, reason: message }),
              Effect.sleep(watchAgainAfter)
            )
          ),
          Effect.forever
        ),
      /** All that was ended so far, once `follow` has handed it on. */
      ended: Effect.gen(function* () {
        const ended = after(yield* listed, first)
        const newest = ended.at(-1)

        if (newest !== undefined)
          yield* SubscriptionRef.changes(noticed).pipe(
            Stream.filter(line => line === newest.line),
            Stream.take(1),
            Stream.runDrain,
            Effect.timeoutOption(noticedWithin)
          )

        return ended.map((one): EndedForMemory => known.get(one.line) ?? one)
      })
    }
  })
