import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { runCommand } from '@kitman/agent-runtime/command'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { inject } from 'vitest'

type Origin = { readonly url: string; readonly feature: string }

type Made<E, R> = {
  /** Names it for the file that makes it and the one that starts from it. */
  readonly name: string
  /** Where the Runner under test has its snapshots. */
  readonly store: string
  /** The files of its repository's base branch. */
  readonly project: Readonly<Record<string, string>>
  /** Runs the repository's first Verification, which has the snapshot built. */
  readonly first: (origin: Origin) => Effect.Effect<unknown, E, R>
}

const placeOf = (name: string) => `${inject('sharedImages')}/snapshots/${name}`

const copy = (from: string, to: string) => runCommand('cp', ['--archive', '--reflink=auto', from, to])

/**
 * Has the snapshot of a repository's base branch built, and leaves both where `snapshotFrom` finds them. To save a VM and
 * to start from what was saved each take GitHub's runners so long that a test file does one of them.
 */
export const makeSnapshot = Effect.fnUntraced(function* <E, R>({ name, store, project, first }: Made<E, R>) {
  const fs = yield* FileSystem.FileSystem
  const origin = yield* checkedOrigin({ main: project, feature: {} })
  yield* first(origin)

  yield* Effect.map(fs.readDirectory(store, { recursive: true }), names =>
    names.some(file => file.endsWith('/about.json'))
  ).pipe(Effect.repeat({ until: built => built, schedule: Schedule.spaced('1 second') }), Effect.timeout('8 minutes'))

  // Whole or not at all.
  const made = `${placeOf(name)}-${SecureRandom.uuidV4Unsafe()}`
  yield* fs.makeDirectory(made, { recursive: true })
  yield* copy(`${store}/.`, `${made}/store`)
  yield* copy(origin.url, `${made}/origin`)
  yield* fs.writeFileString(`${made}/feature`, origin.feature)
  yield* Effect.ignore(fs.rename(made, placeOf(name)))

  return { url: origin.url, feature: origin.feature }
})

/** Gives the Runner under test the snapshot an earlier command of the same job made, or has it make one. */
export const snapshotFrom = Effect.fnUntraced(function* <E, R>(made: Made<E, R>) {
  const fs = yield* FileSystem.FileSystem
  const place = placeOf(made.name)

  if (!(yield* fs.exists(place))) return yield* makeSnapshot(made)
  yield* copy(`${place}/store/.`, made.store)

  return { url: `${place}/origin`, feature: yield* fs.readFileString(`${place}/feature`) }
})
