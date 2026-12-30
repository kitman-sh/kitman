// oxlint-disable-next-line effecttsgo/node-builtin-import -- rmdir atomically removes only empty directories without touching non-empty ones
import { rmdir } from 'node:fs/promises'
import { decodeJsonString, encodePrettyJsonString } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schedule from 'effect/Schedule'
import * as Semaphore from 'effect/Semaphore'
import { claudeKeyAnswer, rememberedKeyEnd } from './harness-keys'
import { tempDirectoryScoped } from './temp-directory'

export class ClaudeTrustNotRecorded extends Data.TaggedError('ClaudeTrustNotRecorded')<{
  readonly file: string
  readonly reason: string
}> {
  override get message() {
    return `${this.file}: ${this.reason}`
  }
}

class ConfigLockHeld extends Data.TaggedError('ConfigLockHeld') {}

const withEntry = (object: JsonObject, key: string, value: JsonValue): JsonObject =>
  Object.fromEntries([...Object.entries(object), [key, value]])

/** The keys Claude Code's Code Mode dialog saves when it is answered Yes. */
const codeModeCaveats = ['codeModeCaveatsAcceptedV1', 'codeModeAutoModeCaveatAcceptedV1'] as const

const isSettled = (config: JsonObject, workspace: string, apiKey: string | undefined) =>
  projectOf(config, workspace).project.hasTrustDialogAccepted === true &&
  codeModeCaveats.every(key => config[key] === true) &&
  (apiKey === undefined || claudeKeyAnswer(config, apiKey) === 'approved')

const withApproval = (config: JsonObject, apiKey: string | undefined): JsonObject => {
  if (apiKey === undefined || claudeKeyAnswer(config, apiKey) === 'approved') return config
  const answers = RuntimeType.isJsonObject(config.customApiKeyResponses) ? config.customApiKeyResponses : {}
  const approved = Array.isArray(answers.approved) ? answers.approved : []

  return withEntry(config, 'customApiKeyResponses', {
    rejected: [],
    ...answers,
    approved: [...approved, apiKey.slice(rememberedKeyEnd)]
  })
}

/** Claude Code takes this lock with proper-lockfile, whose holder refreshes it; one older than this is abandoned. */
const configLockStaleMs = 10_000

const configLockPollMs = 25

const configLockPolls = (2 * configLockStaleMs) / configLockPollMs

const recordAttempts = 3

/**
 * Claude Code asks whether to trust each new folder and waits there, reporting no status, until someone answers. Kitman
 * made the Run's workspace, so it records that trust in `~/.claude.json` first. The file also holds the login, so an
 * unreadable one is left alone and the swap is atomic. Steps launch together and Claude Code sessions save the same
 * file, so a write takes this Runner's permit and Claude Code's own `.claude.json.lock`, or a write made from a stale
 * read drops another's trust (KIT-458, KIT-466). The entry is then read back, so the launch never meets the prompt.
 * Code Mode likewise asks once whether to turn on, so the same write records its caveats as accepted (KIT-534), and
 * `apiKey`, one of the Step's own, as approved.
 */
const writePermits = new Map<string, Semaphore.Semaphore>()

export const trustClaudeWorkspace = (home: string, workspace: string, apiKey?: string) => {
  const permit = writePermits.get(home) ?? Semaphore.makeUnsafe(1)

  writePermits.set(home, permit)

  return permit.withPermits(1)(trust(home, workspace, apiKey))
}

const tempDirPrefix = '.claude.json.kitman-'

const staleTrustDirMs = 60_000

const sweptHomes = new Set<string>()

/** Best-effort sweep of stale empty `.claude.json.kitman-*` temporary directories left behind by crashed runs. */
export const sweepStaleClaudeTrustDirs = (home: string, minAgeMs = staleTrustDirMs) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const now = yield* Clock.currentTimeMillis
    const entries = yield* fs.readDirectory(home).pipe(Effect.orElseSucceed(() => []))

    for (const entry of entries) {
      if (!entry.startsWith(tempDirPrefix)) continue
      const candidate = `${home}/${entry}`
      const info = yield* fs.stat(candidate).pipe(Effect.option)

      if (Option.isNone(info) || info.value.type !== 'Directory') continue

      const mtimeMs = Option.getOrElse(
        Option.map(info.value.mtime, date => date.getTime()),
        () => 0
      )

      if (now - mtimeMs < minAgeMs) continue
      const children = yield* fs.readDirectory(candidate).pipe(Effect.orElseSucceed(() => undefined))

      // rmdir only succeeds if still empty, so a concurrent process writing inside is never touched.
      if (children !== undefined && children.length === 0)
        yield* Effect.ignore(Effect.tryPromise(() => rmdir(candidate)))
    }
  }).pipe(Effect.ignore)

const trust = (home: string, workspace: string, apiKey: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${home}/.claude.json`

    yield* fs.makeDirectory(home, { recursive: true })

    if (!sweptHomes.has(home)) {
      sweptHomes.add(home)
      yield* sweepStaleClaudeTrustDirs(home)
    }

    for (let attempt = 0; attempt < recordAttempts; attempt++) {
      if (yield* isTrusted(file, workspace, apiKey)) return

      if (attempt > 0) yield* Effect.logWarning('claude_trust_lost', { file, workspace })

      yield* Effect.scoped(Effect.andThen(holdConfigLock(file), record(home, workspace, apiKey)))
    }

    if (yield* isTrusted(file, workspace, apiKey)) return

    return yield* new ClaudeTrustNotRecorded({
      file,
      reason: `the trust of ${workspace} was overwritten after each of ${recordAttempts} writes`
    })
  })

const readConfig = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const text = yield* fs
      .readFileString(file)
      .pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed('{}')))

    const config = yield* decodeJsonString(text).pipe(Effect.orElseSucceed(() => undefined))

    return RuntimeType.isJsonObject(config) ? Option.some(config) : Option.none()
  })

const projectOf = (config: JsonObject, workspace: string) => {
  const projects = RuntimeType.isJsonObject(config.projects) ? config.projects : {}
  const project = RuntimeType.isJsonObject(projects[workspace]) ? projects[workspace] : {}

  return { projects, project }
}

const isTrusted = (file: string, workspace: string, apiKey: string | undefined) =>
  Effect.map(readConfig(file), config => Option.isSome(config) && isSettled(config.value, workspace, apiKey))

const holdConfigLock = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lock = `${file}.lock`

    const take = fs.makeDirectory(lock).pipe(
      Effect.catchReason('PlatformError', 'AlreadyExists', () =>
        Effect.gen(function* () {
          const modified = Option.flatMap(yield* Effect.option(fs.stat(lock)), info => info.mtime)

          const now = yield* Clock.currentTimeMillis

          if (Option.isSome(modified) && now - modified.value.getTime() > configLockStaleMs)
            yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)

          return yield* new ConfigLockHeld()
        })
      ),
      Effect.retry({
        while: Predicate.isTagged('ConfigLockHeld'),
        schedule: Schedule.spaced(configLockPollMs),
        times: configLockPolls
      }),
      Effect.catchTag('ConfigLockHeld', () =>
        Effect.fail(new ClaudeTrustNotRecorded({ file, reason: `${lock} stayed held` }))
      )
    )

    yield* Effect.acquireRelease(take, () => fs.remove(lock, { recursive: true }).pipe(Effect.ignore))
  })

const record = (home: string, workspace: string, apiKey: string | undefined) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = `${home}/.claude.json`
    const config = yield* readConfig(file)

    if (Option.isNone(config)) return yield* new ClaudeTrustNotRecorded({ file, reason: 'it is not a JSON object' })

    if (apiKey !== undefined && claudeKeyAnswer(config.value, apiKey) === 'rejected')
      return yield* new ClaudeTrustNotRecorded({ file, reason: "its owner refused Claude Code the Step's API key" })

    const { projects, project } = projectOf(config.value, workspace)

    if (isSettled(config.value, workspace, apiKey)) return

    const trusted = withEntry(
      withApproval(config.value, apiKey),
      'projects',
      withEntry(projects, workspace, withEntry(project, 'hasTrustDialogAccepted', true))
    )

    const json = yield* encodePrettyJsonString(
      codeModeCaveats.reduce((settled, key) => withEntry(settled, key, true), trusted)
    )

    const temporary = `${yield* tempDirectoryScoped(fs, { directory: home, prefix: tempDirPrefix })}/.claude.json`

    yield* fs.writeFileString(temporary, `${json}\n`, { mode: 0o600 })
    yield* fs.rename(temporary, file)
  })
