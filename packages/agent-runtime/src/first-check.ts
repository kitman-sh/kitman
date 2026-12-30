import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import { environmentShell } from './environment-shell'
import { type EngineValue, type EnvironmentImage, GiB } from './environment/engine'

/** The first check of a Runner that joins did not pass. */
export class FirstCheckFailed extends Data.TaggedError('FirstCheckFailed')<{ readonly reason: string }> {
  override get message() {
    return `The first check did not pass: ${this.reason}`
  }
}

/** The files of a small repository. A machine that joins clones it and runs its check, so it needs no forge. */
const repository = {
  'README.md': '# Kitman first check\n\nRun `sh check.sh`.\n',
  'total.sh':
    '#!/bin/sh\n# Prints the sum of its arguments.\ntotal=0\nfor each; do total=$((total + each)); done\necho "$total"\n',
  'check.sh':
    '#!/bin/sh\nfound=$(sh total.sh 19 23)\n[ "$found" = 42 ] || { echo "total.sh printed $found, not 42"; exit 1; }\necho "1 passed"\n'
}

const directory = '/tmp/kitman-first-check'

/** Commits the files, given as names and texts in turn, then clones that repository. */
const cloneRepository = `set -e
git init --quiet --initial-branch=main "${directory}/origin"
cd "${directory}/origin"
while [ $# -gt 0 ]; do printf '%s' "$2" >"$1"; shift 2; done
git add .
git -c user.name=Kitman -c user.email=kitman@localhost commit --quiet --message='First check'
git clone --quiet "${directory}/origin" "${directory}/checkout"`

const within = <A, E, R>(step: string, duration: Duration.Input, effect: Effect.Effect<A, E, R>) =>
  Effect.interruptible(effect).pipe(
    Effect.mapError(error =>
      error instanceof FirstCheckFailed
        ? error
        : new FirstCheckFailed({ reason: error instanceof Error ? error.message : String(error) })
    ),
    Effect.timeoutOrElse({
      duration,
      orElse: () => Effect.fail(new FirstCheckFailed({ reason: `${step} took too long.` }))
    })
  )

const outputTailChars = 300

/**
 * Clones a small repository and runs its check in an Environment of its own on `engine`, which it removes. Gives how
 * long the Environment took to be ready, its image's download included, and how long the check ran.
 */
export const runFirstCheck = (options: {
  readonly engine: EngineValue
  readonly runnerId: string
  readonly image: EnvironmentImage
}) => {
  const { engine, runnerId, image } = options
  const shell = environmentShell(engine)

  const succeeding = (step: string, environment: string, command: readonly [string, ...string[]], cwd?: string) =>
    within(
      step,
      '2 minutes',
      Effect.gen(function* () {
        const startedAt = yield* Clock.currentTimeMillis

        const { exitCode, output } = yield* shell.executed(environment, {
          command,
          ...(cwd === undefined ? undefined : { cwd })
        })

        if (exitCode !== 0)
          return yield* new FirstCheckFailed({
            reason: `${step} ended with exit code ${exitCode}: ${output.trim().slice(-outputTailChars)}`
          })

        return (yield* Clock.currentTimeMillis) - startedAt
      })
    )

  return Effect.gen(function* () {
    const startedAt = yield* Clock.currentTimeMillis

    return yield* Effect.acquireUseRelease(
      within(
        'making its Environment',
        // The first one downloads the Environment image.
        '30 minutes',
        engine.create({ runnerId, work: { kind: 'other' }, image, cpus: 2, memory: GiB.make(2) })
      ),
      ({ id }) =>
        Effect.gen(function* () {
          yield* within('starting its Environment', '30 minutes', engine.start(id))
          const readyMillis = (yield* Clock.currentTimeMillis) - startedAt

          yield* succeeding('cloning its repository', id, [
            'sh',
            '-c',
            cloneRepository,
            'sh',
            ...Object.entries(repository).flat()
          ])

          const checkMillis = yield* succeeding('its check', id, ['sh', 'check.sh'], `${directory}/checkout`)

          return { readyMillis, checkMillis }
        }),
      ({ id }) =>
        within('removing its Environment', '90 seconds', engine.remove(id)).pipe(
          Effect.catch(({ message }) => Effect.logWarning('first_check_environment_left', message))
        )
    )
  })
}
