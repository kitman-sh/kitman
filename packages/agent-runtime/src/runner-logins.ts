import { type HarnessWaysIn, type RunnerLoginHarness, RunnerLoginHarnesses, type RunnerLoginKind } from '@kitman/core'
import { loginTextsIn } from '@kitman/core/login-redaction'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { claudeKeyVariable, codexKeyVariable, opencodeKeyVariables, optionalEnv, piKeyVariables } from './env'
import { runnerDataLayout } from './runner-storage'

const ClaudeAiOauth = Schema.StructWithRest(Schema.Struct({ accessToken: Schema.NonEmptyString }), [
  Schema.Record(Schema.String, Schema.Json)
])

/** A Claude subscription login as a Runner's file keeps it, or as Claude Code itself writes a renewed one. */
export const ClaudeLogin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('setup_token'), token: Schema.NonEmptyString }),
  Schema.Struct({ kind: Schema.optionalKey(Schema.Literal('normal')), claudeAiOauth: ClaudeAiOauth })
])

export type ClaudeLogin = (typeof ClaudeLogin)['Type']

export const claudeLoginKind = (login: ClaudeLogin): RunnerLoginKind => login.kind ?? 'normal'

const CodexTokens = Schema.StructWithRest(
  Schema.Struct({ access_token: Schema.NonEmptyString, refresh_token: Schema.NonEmptyString }),
  [Schema.Record(Schema.String, Schema.Json)]
)

/** A Codex ChatGPT login as Codex writes it to `auth.json` (and renews it in place). */
export const CodexLogin = Schema.StructWithRest(
  Schema.Struct({
    auth_mode: Schema.optionalKey(Schema.Literal('chatgpt')),
    tokens: CodexTokens
  }),
  [Schema.Record(Schema.String, Schema.Json)]
)

export type CodexLogin = (typeof CodexLogin)['Type']

/** Says what is wrong with a login without quoting it. */
export class RunnerLoginInvalid extends Data.TaggedError('RunnerLoginInvalid')<{ readonly message: string }> {}

const ClaudeLoginFile = Schema.fromJsonString(ClaudeLogin)

const CodexLoginFile = Schema.fromJsonString(CodexLogin)

const decodeCredentials = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Struct({ claudeAiOauth: ClaudeAiOauth }))
)

const decodeCodexJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))

const decodeCodexLogin = Schema.decodeUnknownResult(CodexLogin)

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

/** Validates a Codex `auth.json` holding a ChatGPT login (never an API key). */
export const codexLoginIn = (text: string): Result.Result<CodexLogin, RunnerLoginInvalid> => {
  const given = text.trim()

  if (given === '') return invalid('No Codex login was written.')

  const parsed = decodeCodexJson(given)

  if (Result.isFailure(parsed)) return invalid('That is no Codex login file.')

  const record = parsed.success

  if (record.auth_mode === 'apikey' || Schema.is(Schema.NonEmptyString)(record.OPENAI_API_KEY))
    return invalid('That is an API key, not a ChatGPT login. Set it as OPENAI_API_KEY for the Runner instead.')

  const decoded = decodeCodexLogin(record)

  return Result.isSuccess(decoded)
    ? Result.succeed(decoded.success)
    : invalid('That is no Codex ChatGPT login. Run `kitman runner login add codex` again to sign in.')
}

type KeptLogin = { readonly dataDir: string; readonly runnerId: string; readonly harness: RunnerLoginHarness }

/**
 * Where each Harness's login file lives. Codex uses a separate sibling directory (`<runnerId>.codex/auth.json`) so
 * neither Harness's VM mount can ever see the other's login, and Codex can write a sibling temp file and rename it.
 */
export const runnerLoginFile = ({ dataDir, runnerId, harness }: KeptLogin) =>
  harness === 'codex'
    ? `${runnerDataLayout(dataDir).logins}/${runnerId}.codex/auth.json`
    : `${runnerDataLayout(dataDir).logins}/${runnerId}/${harness}.json`

export const hasRunnerLogin = (kept: KeptLogin) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.exists(runnerLoginFile(kept)))

/** Reads and validates the Runner's Claude login file without quoting its contents. */
export const readClaudeLogin = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file)

    return yield* Schema.decodeEffect(ClaudeLoginFile)(text)
  }).pipe(
    Effect.mapError(
      () =>
        new RunnerLoginInvalid({
          message:
            'This Runner cannot read its claude login. Add the login again with `kitman runner login add claude`, or remove it.'
        })
    )
  )

/** Reads and validates the Runner's Codex login file without quoting its contents. */
export const readCodexLogin = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(file)

    return yield* Effect.fromResult(codexLoginIn(text))
  }).pipe(
    Effect.mapError(
      () =>
        new RunnerLoginInvalid({
          message:
            'This Runner cannot read its codex login. Add the login again with `kitman runner login add codex`, or remove it.'
        })
    )
  )

/** The secret texts of every login the Runner has; none it can read of a login it has fails, as it could not be looked for. */
export const runnerLoginTexts = (runner: Omit<KeptLogin, 'harness'>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const texts = yield* Effect.forEach(RunnerLoginHarnesses, harness => {
      const unreadable = new RunnerLoginInvalid({
        message: `This Runner cannot read its ${harness} login, so it could not keep it out of what a Step saves. Add the login again, or remove it.`
      })

      return fs.readFileString(runnerLoginFile({ ...runner, harness })).pipe(
        Effect.map(loginTextsIn),
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed([])),
        Effect.mapError(() => unreadable),
        Effect.filterOrFail(Predicate.isNotUndefined, () => unreadable)
      )
    })

    return texts.flat()
  })

/** What a personal Runner, or a shared one, which takes no subscription, can sign each Harness in with in `vm`. */
export const runnerWaysInVm = (kept: Omit<KeptLogin, 'harness'> & { readonly personal: boolean }) =>
  Effect.gen(function* () {
    const hasKey = (yield* optionalEnv(claudeKeyVariable)) !== undefined
    const hasCodexKey = (yield* optionalEnv(codexKeyVariable)) !== undefined

    const hasAny = (variables: readonly string[]) =>
      Effect.map(
        Effect.filter(variables, name => Effect.map(optionalEnv(name), value => value !== undefined)),
        found => found.length > 0
      )

    const hasPiKey = yield* hasAny(piKeyVariables)
    const hasOpenCodeKey = yield* hasAny(opencodeKeyVariables)

    const hasClaudeLogin =
      kept.personal && (yield* hasRunnerLogin({ ...kept, harness: 'claude' }).pipe(Effect.orElseSucceed(() => false)))

    const hasCodexLogin =
      kept.personal && (yield* hasRunnerLogin({ ...kept, harness: 'codex' }).pipe(Effect.orElseSucceed(() => false)))

    const claude = [...(hasKey ? (['api_key'] as const) : []), ...(hasClaudeLogin ? (['subscription'] as const) : [])]

    const codex = [
      ...(hasCodexKey ? (['api_key'] as const) : []),
      ...(hasCodexLogin ? (['subscription'] as const) : [])
    ]

    const pi = hasPiKey ? (['api_key'] as const) : []
    const opencode = hasOpenCodeKey ? (['api_key'] as const) : []

    return {
      ...(claude.length === 0 ? undefined : { claude }),
      ...(codex.length === 0 ? undefined : { codex }),
      ...(pi.length === 0 ? undefined : { pi }),
      ...(opencode.length === 0 ? undefined : { opencode })
    } satisfies HarnessWaysIn
  })

/** Deletes the file; whether there was one. */
export const removeRunnerLogin = (kept: KeptLogin) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = runnerLoginFile(kept)
    const had = yield* fs.exists(file)
    yield* fs.remove(file, { force: true })

    if (kept.harness === 'codex') {
      const directory = path.dirname(file)
      const remaining = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => undefined))

      if (remaining !== undefined && remaining.length === 0)
        yield* fs.remove(directory, { recursive: true, force: true })
    }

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
 * Keeps `text` in the Runner's login file while `record` succeeds: when it fails or is interrupted, the file is again
 * what it was before.
 */
const keepLoginFile = <A, E, R>(kept: KeptLogin, text: string, record: Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask(restore =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const file = runnerLoginFile(kept)

      const before = yield* fs
        .readFileString(file)
        .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined))

      yield* replaceFile(file, text)

      return yield* restore(record).pipe(
        Effect.onError(() =>
          Effect.ignore(before === undefined ? fs.remove(file, { force: true }) : replaceFile(file, before))
        )
      )
    })
  )

/**
 * Keeps `login` in the Runner's file while `record` succeeds: when it fails or is interrupted, the file is again what
 * it was before.
 */
export const keepClaudeLogin = <A, E, R>(
  kept: Omit<KeptLogin, 'harness'>,
  login: ClaudeLogin,
  record: Effect.Effect<A, E, R>
) =>
  Effect.flatMap(Effect.orDie(Schema.encodeEffect(ClaudeLoginFile)(login)), text =>
    keepLoginFile({ ...kept, harness: 'claude' }, text, record)
  )

/**
 * Keeps `login` in the Runner's isolated Codex directory (`<runnerId>.codex/auth.json`) while `record` succeeds: when
 * it fails or is interrupted, the file is again what it was before.
 */
export const keepCodexLogin = <A, E, R>(
  kept: Omit<KeptLogin, 'harness'>,
  login: CodexLogin,
  record: Effect.Effect<A, E, R>
) =>
  Effect.flatMap(Effect.orDie(Schema.encodeEffect(CodexLoginFile)(login)), text =>
    keepLoginFile({ ...kept, harness: 'codex' }, text, record)
  )
