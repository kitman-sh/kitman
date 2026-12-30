import {
  type HarnessWaysIn,
  type RunnerLoginHarness,
  RunnerLoginHarnesses,
  type RunnerLoginKind
} from '@kitman/core'
import { loginTextsIn } from '@kitman/core/login-redaction'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync
  // oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's FileSystem passes no O_NOFOLLOW
} from 'node:fs'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { claudeKeyVariable, optionalEnv } from './env'
import { runnerDataLayout } from './runner-storage'

const ClaudeAiOauth = Schema.StructWithRest(Schema.Struct({ accessToken: Schema.NonEmptyString }), [
  Schema.Record(Schema.String, Schema.Json)
])

/** A Claude subscription login as a Runner's file keeps it. */
export const ClaudeLogin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('setup_token'), token: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal('normal'), claudeAiOauth: ClaudeAiOauth })
])

export type ClaudeLogin = (typeof ClaudeLogin)['Type']

/** Says what is wrong with a login without quoting it. */
export class RunnerLoginInvalid extends Data.TaggedError('RunnerLoginInvalid')<{ readonly message: string }> {}

const ClaudeLoginFile = Schema.fromJsonString(ClaudeLogin)

const decodeLoginFile = Schema.decodeUnknownOption(ClaudeLoginFile)

const decodeCredentials = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Struct({ claudeAiOauth: ClaudeAiOauth }))
)

const invalid = (message: string) => Result.fail(new RunnerLoginInvalid({ message }))

/**
 * The login in what `claude setup-token` printed, or in a `.credentials.json` of Claude Code. Such a file can hold the
 * tokens of MCP servers too, which are left out.
 */
export const claudeLoginIn = (text: string): Result.Result<ClaudeLogin, RunnerLoginInvalid> => {
  const given = text.trim()

  if (given === '') return invalid('No login was given')

  if (given.startsWith('sk-ant-api'))
    return invalid('That is an API key, not a subscription login. Set it as ANTHROPIC_API_KEY for the Runner instead.')

  if (/^sk-ant-oat\d+-[\w-]+$/u.test(given)) return Result.succeed({ kind: 'setup_token', token: given })

  const credentials = decodeCredentials(given)

  return Result.isSuccess(credentials)
    ? Result.succeed({ kind: 'normal', claudeAiOauth: credentials.success.claudeAiOauth })
    : invalid(
        'That is no Claude login. Give the whole token `claude setup-token` prints, which starts with sk-ant-oat, or the .credentials.json of a Claude Code that is signed in.'
      )
}

type KeptLogin = { readonly dataDir: string; readonly runnerId: string; readonly harness: RunnerLoginHarness }

const loginsOf = ({ dataDir, runnerId }: Omit<KeptLogin, 'harness'>) =>
  `${runnerDataLayout(dataDir).logins}/${runnerId}`

/** The name Claude Code gives the file in its directory. */
const loginFileName = '.credentials.json'

const loginDirectory = (kept: KeptLogin) => `${loginsOf(kept)}/${kept.harness}`

/** Alone in a directory of its own, which an Environment mounts. */
export const runnerLoginFile = (kept: KeptLogin) => `${loginDirectory(kept)}/${loginFileName}`

/** What the login of before is called while another takes its place, out of the directory an Environment mounts. */
const replacedFile = (kept: KeptLogin) => `${loginsOf(kept)}/${kept.harness}.replaced`

/** Moves a login that Kitman 0.208.0 or earlier put beside its directory into it. */
const settled = (kept: KeptLogin) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const earlier = `${loginsOf(kept)}/${kept.harness}.json`

    if (!(yield* fs.exists(earlier))) return
    if (yield* fs.exists(runnerLoginFile(kept))) return yield* fs.remove(earlier, { force: true })

    yield* fs.makeDirectory(loginDirectory(kept), { recursive: true, mode: 0o700 })
    yield* fs
      .rename(earlier, runnerLoginFile(kept))
      .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.void))
  })

export const hasRunnerLogin = (kept: KeptLogin) =>
  Effect.andThen(
    settled(kept),
    Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(runnerLoginFile(kept)))
  )

const longestLoginFile = 1024 * 1024

/** What the login's file holds, if it is there. An agent can write it, so no link, pipe or endless file is read. */
const readLoginFile = (kept: KeptLogin) => {
  const unreadable = new RunnerLoginInvalid({
    message: `This Runner cannot read its ${kept.harness} login, so it could not keep it out of what a Step saves. Add the login again, or remove it.`
  })

  const read = () => {
    const file = openSync(runnerLoginFile(kept), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)

    try {
      const found = fstatSync(file)

      if (!found.isFile() || found.size > longestLoginFile) throw unreadable

      return readFileSync(file, 'utf8')
    } finally {
      closeSync(file)
    }
  }

  return Effect.andThen(settled(kept), Effect.try({ try: read, catch: cause => cause })).pipe(
    Effect.catch(cause =>
      Predicate.hasProperty(cause, 'code') && cause.code === 'ENOENT' ? Effect.undefined : Effect.fail(unreadable)
    ),
    Effect.map(text => ({ text, unreadable }))
  )
}

/** The secret texts of every login the Runner has; none it can read of a login it has fails, as it could not be looked for. */
export const runnerLoginTexts = (runner: Omit<KeptLogin, 'harness'>) =>
  Effect.gen(function* () {
    const texts = yield* Effect.forEach(RunnerLoginHarnesses, harness =>
      Effect.flatMap(readLoginFile({ ...runner, harness }), ({ text, unreadable }) => {
        const found = text === undefined ? [] : loginTextsIn(text)

        return found === undefined ? Effect.fail(unreadable) : Effect.succeed(found)
      })
    )

    return texts.flat()
  })

/** The login of a Runner's owner as an Environment mounts it: its `directory`, with the login in `file` there. */
export type MountedLogin = {
  readonly kind: RunnerLoginKind
  readonly directory: string
  readonly file: string
}

/** The Claude login the Runner has; undefined without one, and for one that Claude Code signed out as it was refused. */
export const runnerClaudeLogin = (runner: Omit<KeptLogin, 'harness'>) => {
  const kept = { ...runner, harness: 'claude' } as const

  return Effect.map(readLoginFile(kept), ({ text }): MountedLogin | undefined =>
    Option.match(decodeLoginFile(text), {
      onNone: () => undefined,
      onSome: ({ kind }) => ({ kind, directory: loginDirectory(kept), file: loginFileName })
    })
  )
}

/** What a personal Runner, or a shared one, which takes no subscription, can sign each Harness in with in `vm`. */
export const runnerWaysInVm = (kept: Omit<KeptLogin, 'harness'> & { readonly personal: boolean }) =>
  Effect.gen(function* () {
    const hasKey = (yield* optionalEnv(claudeKeyVariable)) !== undefined

    const hasLogin =
      kept.personal && (yield* runnerClaudeLogin(kept).pipe(Effect.orElseSucceed(() => undefined))) !== undefined

    const claude = [...(hasKey ? (['api_key'] as const) : []), ...(hasLogin ? (['subscription'] as const) : [])]

    return (claude.length === 0 ? {} : { claude }) satisfies HarnessWaysIn
  })

/** Deletes the login and what Claude Code left beside it; whether there was one. */
export const removeRunnerLogin = (kept: KeptLogin) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const had = yield* hasRunnerLogin(kept)
    yield* fs.remove(replacedFile(kept), { force: true })

    // The directory itself stays, as an Environment may have it mounted.
    const left = yield* fs
      .readDirectory(loginDirectory(kept))
      .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed([])))

    yield* Effect.forEach(
      left,
      name => fs.remove(`${loginDirectory(kept)}/${name}`, { recursive: true, force: true }),
      { discard: true }
    )

    return had
  })

/** Replaces `file` whole, in a directory that only this user can open. */
const replaceFile = (file: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = (yield* Path.Path).dirname(file)
    const next = `${file}.next`

    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
    yield* fs.chmod(directory, 0o700)
    yield* fs.remove(next, { force: true })
    yield* fs.writeFileString(next, text, { mode: 0o600, flag: 'wx' }).pipe(
      Effect.andThen(fs.rename(next, file)),
      Effect.onError(() => Effect.ignore(fs.remove(next, { force: true })))
    )
  })

/**
 * Keeps `login` in the Runner's file while `record` succeeds: when it fails or is interrupted, the file is again what
 * it was before.
 */
export const keepClaudeLogin = <A, E, R>(
  runner: Omit<KeptLogin, 'harness'>,
  login: ClaudeLogin,
  record: Effect.Effect<A, E, R>
) =>
  Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = { ...runner, harness: 'claude' } as const
      const file = runnerLoginFile(kept)
      const replaced = replacedFile(kept)

      yield* settled(kept)
      yield* fs.remove(replaced, { force: true })

      const had = yield* fs.link(file, replaced).pipe(
        Effect.as(true),
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(false))
      )

      yield* replaceFile(file, yield* Effect.orDie(Schema.encodeEffect(ClaudeLoginFile)(login)))

      return yield* restore(record).pipe(
        Effect.onError(() => Effect.ignore(had ? fs.rename(replaced, file) : fs.remove(file, { force: true }))),
        Effect.ensuring(Effect.ignore(fs.remove(replaced, { force: true })))
      )
    })
  )
