import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { joinedPath, readJsonFile, userConfigPath, writePrivateJsonFile } from './config'
import { managedKitmanPath } from './managed-install'

const JoinedMachine = Schema.Struct({
  /** Joining wrote the user's Kitman config, which was not there. */
  wroteConfig: Schema.Boolean,
  /** The control planes a Pairing Code signed the owner in to, who was not signed in there. */
  signedInTo: Schema.Array(Schema.String),
  /** The directories it had to make in the user's home, each before those inside it. */
  madeDirectories: Schema.Array(Schema.String)
})

export type JoinedMachine = (typeof JoinedMachine)['Type']

/** What joining made on this machine beside the Runner's own files; undefined for one that joined before this was kept. */
export const joinedMachine = Effect.gen(function* () {
  const read = yield* readJsonFile(yield* joinedPath).pipe(Effect.catchTag('SchemaError', () => Effect.undefined))

  return Option.getOrUndefined(Schema.decodeUnknownOption(JoinedMachine)(read))
})

/** The directories of the user that joining puts something in, each before those inside it. */
const sharedDirectories = Effect.gen(function* () {
  const path = yield* Path.Path
  const home = yield* Config.String('HOME')
  const units = path.join(home, '.config', 'systemd', 'user')
  const library = path.join(home, 'Library')
  const local = path.join(home, '.local')

  return [
    path.join(home, '.config'),
    path.dirname(units),
    units,
    path.join(units, 'default.target.wants'),
    path.dirname(path.dirname(yield* joinedPath)),
    local,
    path.dirname(yield* managedKitmanPath),
    path.join(local, 'share'),
    path.join(home, '.cache'),
    library,
    path.join(library, 'LaunchAgents'),
    path.join(library, 'Logs'),
    path.join(library, 'Application Support')
  ]
})

/**
 * Notes what this machine lacks, just before joining stores the first credential on it, so that removing its last Runner
 * can tell what joining made from what was the user's. `signsInTo` is the control plane it is about to sign them in to.
 */
export const rememberMachine = (signsInTo?: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lacks = (file: string) => Effect.map(fs.exists(file), exists => !exists)
    const before = yield* joinedMachine
    const signedInTo = [...(before?.signedInTo ?? []), ...(signsInTo === undefined ? [] : [signsInTo])]

    const now =
      before ??
      ({
        wroteConfig: yield* lacks(yield* userConfigPath),
        madeDirectories: yield* Effect.filter(yield* sharedDirectories, lacks)
      } satisfies Omit<JoinedMachine, 'signedInTo'>)

    yield* writePrivateJsonFile(yield* joinedPath, { ...now, signedInTo: [...new Set(signedInTo)] })
  })

/** The person signed in to `apiUrl` themselves, so removing the last Runner leaves that. */
export const keepSignIn = (apiUrl: string) =>
  Effect.gen(function* () {
    const joined = yield* joinedMachine

    if (joined?.signedInTo.includes(apiUrl) !== true) return

    yield* writePrivateJsonFile(yield* joinedPath, {
      ...joined,
      signedInTo: joined.signedInTo.filter(url => url !== apiUrl)
    })
  })
