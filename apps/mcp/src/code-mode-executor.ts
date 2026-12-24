import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { digestSha256 } from '@kitman/core/crypto'
import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import type { KitmanOperationDescriptor } from '@kitman-sh/sdk/operations'
import * as Clock from 'effect/Clock'
import type * as Context from 'effect/Context'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import * as Scope from 'effect/Scope'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the exit handler below can run only synchronous code
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { NodeRuntime, Sidecar, type BindingDefinition, type NodeRuntimeProcess } from 'secure-exec'
import { resolveCodeModeAssets } from './code-mode-assets'
import { McpPlatformLive } from './platform'

export type CodeModeOperationArguments = JsonObject

/** Sandbox calls never fail: the host turns operation errors into `{ ok: false }` results. */
type CodeModeDispatch = (
  operationName: string,
  args: CodeModeOperationArguments
) => Effect.Effect<JsonValue, never, SecureRandom.SecureRandom>

type CodeModeExecutorInput = {
  readonly code: string
  readonly operations: readonly KitmanOperationDescriptor[]
  readonly dispatch: CodeModeDispatch
  readonly timeoutMs?: number
}

type CodeModeExecutorResult = {
  readonly value: JsonValue | undefined
  readonly output: readonly JsonValue[]
  readonly logs: readonly string[]
  readonly metadata: {
    readonly codeHash: string
    readonly durationMs: number
    readonly backend: 'secure-exec'
  }
}

export class CodeModeExecutionError extends Data.TaggedError('CodeModeExecutionError')<{ readonly message: string }> {}

export type CodeModeExecutor = {
  readonly execute: (
    input: CodeModeExecutorInput
  ) => Effect.Effect<CodeModeExecutorResult, CodeModeExecutionError, SecureRandom.SecureRandom>
}

type CreateCodeModeExecutorOptions = {
  readonly timeoutMs?: number
}

const DefaultCodeModeTimeoutMs = 60_000

// ponytail: resolved once per process, so a failed extraction is retried only by restarting.
const codeModeAssets = Effect.runSync(
  Effect.cached(
    resolveCodeModeAssets({
      embeddedFiles: typeof Bun === 'undefined' ? [] : Bun.embeddedFiles,
      resolveFrom: import.meta.url
    }).pipe(
      Effect.provide(McpPlatformLive),
      Effect.mapError(error => new CodeModeExecutionError({ message: error.message }))
    )
  )
)

/** Followed in a sidecar temp directory's name by its owner's pid, so another process can tell whether the owner runs. */
const sidecarTempPrefix = 'kitman-code-mode-sidecar-'

const ownerPid = new RegExp(`^${sidecarTempPrefix}(\\d+)-`)

/** Longer than a guest lives. A pid from another PID namespace can look dead, so the age must show it is unused too. */
const orphanedSidecarTempMs = 10 * 60 * 1000

/** Older than any guest lives, so a sidecar's temp directory this old was left by a process that was killed. */
const staleSidecarTempMs = 6 * 60 * 60 * 1000

// EPERM means it runs, as someone else's.
const running = (pid: number) => {
  try {
    process.kill(pid, 0)

    return true
  } catch (error) {
    return Predicate.hasProperty(error, 'code') && error.code === 'EPERM'
  }
}

const leftBehind = (entry: string, ageMs: number) => {
  const owner = Number(ownerPid.exec(entry)?.[1])

  return ageMs > staleSidecarTempMs || (ageMs > orphanedSidecarTempMs && Number.isInteger(owner) && !running(owner))
}

// ponytail: swept only at a process's first guest; sweep on a timer if leftovers pile up beside a long-lived server.
const sweepStaleSidecarTemp = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const now = yield* Clock.currentTimeMillis
      const root = tmpdir()
      const entries = (yield* fs.readDirectory(root)).filter(entry => entry.startsWith(sidecarTempPrefix))

      yield* Effect.forEach(
        entries,
        entry =>
          fs.stat(path.join(root, entry)).pipe(
            Effect.flatMap(info =>
              Option.exists(info.mtime, mtime => leftBehind(entry, now - mtime.getTime()))
                ? fs.remove(path.join(root, entry), { recursive: true, force: true })
                : Effect.void
            ),
            Effect.ignore
          ),
        { discard: true }
      )
    }).pipe(Effect.ignore, Effect.provide(McpPlatformLive))
  )
)

/** The temp directories of sidecars not yet disposed, removed if this process exits first, as a warm guest's is. */
const liveSidecarTemp = new Set<string>()

type LiveSidecar = { readonly sidecar: Sidecar; readonly temporary: string }

/** Active sidecar processes spawned by this process, force-killed on process exit or termination signals. */
const liveSidecars = new Set<LiveSidecar>()

const SidecarDisposeTimeoutMs = 2_000

const SidecarChildHandle = Schema.Struct({
  protocolClient: Schema.Struct({
    child: Schema.Struct({
      pid: Schema.optionalKey(Schema.Finite),
      kill: Schema.Unknown
    })
  })
})

const decodeSidecarChild = Schema.decodeUnknownOption(SidecarChildHandle)

const forceKillSidecar = (sidecar: Sidecar) => {
  const parsed = decodeSidecarChild(sidecar)

  if (Option.isNone(parsed)) return
  const { child } = parsed.value.protocolClient

  if (Predicate.isFunction(child.kill)) {
    try {
      child.kill.call(child, 'SIGKILL')
    } catch {
      // Already exited.
    }
  }

  if (child.pid !== undefined) {
    try {
      process.kill(child.pid, 'SIGKILL')
    } catch {
      // Already exited.
    }
  }
}

const cleanupLiveSidecarsSync = () => {
  for (const entry of liveSidecars) {
    forceKillSidecar(entry.sidecar)

    try {
      rmSync(entry.temporary, { recursive: true, force: true })
    } catch {
      // Best effort on exit.
    }
  }

  for (const directory of liveSidecarTemp) {
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Best effort on exit.
    }
  }

  liveSidecars.clear()
  liveSidecarTemp.clear()
}

process.once('exit', cleanupLiveSidecarsSync)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    cleanupLiveSidecarsSync()

    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
  })
}

/**
 * Spawns the sidecar with a temp directory of its own, as secure-exec gives it no environment and distroless images
 * ship no `env` binary: `Sidecar.spawn` forks synchronously, so scoping `process.env.TMPDIR` around the call cannot
 * interleave with other fibers and keeps the sidecar's shadow root and module cache isolated.
 */
const spawnSidecar = (command: string, temporary: string) => {
  // oxlint-disable-next-line effecttsgo/process-env -- Sidecar.spawn has no env option and distroless has no `env` binary
  const inherited = process.env.TMPDIR

  // oxlint-disable-next-line effecttsgo/process-env -- as above
  process.env.TMPDIR = temporary

  try {
    return Sidecar.spawn({ command })
  } finally {
    // oxlint-disable-next-line effecttsgo/process-env -- as above
    if (inherited === undefined) delete process.env.TMPDIR
    // oxlint-disable-next-line effecttsgo/process-env -- as above
    else process.env.TMPDIR = inherited
  }
}

const stopSidecar = (entry: LiveSidecar, fs: FileSystem.FileSystem) =>
  Effect.tryPromise(() => entry.sidecar.dispose()).pipe(
    Effect.timeoutOption(Duration.millis(SidecarDisposeTimeoutMs)),
    Effect.tap(finished =>
      Option.isNone(finished) ? Effect.sync(() => forceKillSidecar(entry.sidecar)) : Effect.void
    ),
    Effect.ignore,
    Effect.andThen(Effect.ignore(fs.remove(entry.temporary, { recursive: true, force: true }))),
    Effect.andThen(
      Effect.sync(() => {
        liveSidecars.delete(entry)
        liveSidecarTemp.delete(entry.temporary)
      })
    )
  )

export function createCodeModeExecutor(options: CreateCodeModeExecutorOptions = {}): CodeModeExecutor {
  return { execute: input => executeCodeMode(input, options) }
}

/** Runs one execution through the default executor that calls back into the host, as hosted MCP's `execute` does. */
export const checkCodeMode = Effect.suspend(() =>
  createCodeModeExecutor().execute({
    code: "return await kitman.call('check', {})",
    operations: [],
    dispatch: () => Effect.succeed('ok')
  })
).pipe(
  Effect.filterOrFail(
    result => result.value === 'ok',
    result =>
      new CodeModeExecutionError({ message: `Code Mode check returned ${JSON.stringify(result.value)}, not "ok"` })
  ),
  Effect.asVoid,
  Effect.provide(McpPlatformLive)
)

/**
 * Reads one line `{ nonce, body }` from stdin and runs `body` with `__return`, which writes the result on its own
 * line after the nonce. The nonce stays in this module's scope, out of reach of the code `body` runs.
 */
const guestPrelude = `
const AsyncFunction = async function () {}.constructor;
const write = process.stdout.write.bind(process.stdout);
let input = '';
let started = false;
process.stdin.setEncoding('utf8');
// Not \`process.stdin.pause()\`, which costs the guest about 0.4 s.
process.stdin.on('data', chunk => {
  if (started) return;
  input += chunk;
  const end = input.indexOf('\\n');
  if (end < 0) return;
  started = true;
  const { nonce, body } = JSON.parse(input.slice(0, end));
  const respond = value => write('\\n' + nonce + JSON.stringify(value) + '\\n');
  // What the code threw goes back to the agent, which can then fix its code, and the guest answers without exiting.
  AsyncFunction('__return', body)(respond).catch(error => {
    respond({ thrown: String(error instanceof Error ? error.name + ': ' + error.message : error).slice(0, 2000) });
  });
});
`

/** A booted guest Node process waiting for its one execution; booting it is most of an execution's cost. */
type WarmGuest = {
  readonly runtime: NodeRuntime
  /** Stops the sidecar this module spawned for `runtime`, which secure-exec leaves running on dispose, and removes its temp directory. */
  readonly disposeSidecar: Effect.Effect<void>
  readonly guest: NodeRuntimeProcess
  readonly nonce: string
  /** The text after the nonce on the guest's result line. */
  readonly result: Deferred.Deferred<string>
  /** Points the guest's `kitman-call` binding at an execution's dispatch. */
  readonly bind: (handler: BindingDefinition['handler']) => void
}

const bootGuest = Effect.gen(function* () {
  const assets = yield* codeModeAssets

  const nonce = yield* (yield* SecureRandom.SecureRandom).uuidV4()

  const result = Deferred.makeUnsafe<string>()
  let call: BindingDefinition['handler'] = () => Promise.reject(new Error('Code Mode guest has no execution'))

  yield* sweepStaleSidecarTemp

  const fs = yield* FileSystem.FileSystem
  const guestScope = yield* Scope.make()

  return yield* Effect.gen(function* () {
    const temporary = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ prefix: `${sidecarTempPrefix}${process.pid}-` }).pipe(
        Effect.tap(dir => Effect.sync(() => void liveSidecarTemp.add(dir))),
        Effect.mapError(
          error => new CodeModeExecutionError({ message: `Code Mode secure-exec could not start: ${error.message}` })
        )
      ),
      dir =>
        Effect.ignore(fs.remove(dir, { recursive: true, force: true })).pipe(
          Effect.andThen(Effect.sync(() => void liveSidecarTemp.delete(dir)))
        )
    )

    const sidecarEntry = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const spawned = spawnSidecar(assets.sidecar, temporary)
        const entry: LiveSidecar = { sidecar: spawned, temporary }

        liveSidecars.add(entry)

        return entry
      }),
      entry => stopSidecar(entry, fs)
    )

    const disposeSidecar = Scope.close(guestScope, Exit.void)

    const runtime = yield* Effect.tryPromise({
      try: () =>
        NodeRuntime.create({
          commandsDir: assets.commandsDir,
          sidecar: sidecarEntry.sidecar,
          cwd: '/root',
          env: {},
          permissions: {
            env: 'deny',
            network: 'deny',
            childProcess: {
              default: 'deny',
              rules: [{ mode: 'allow', operations: ['spawn'], patterns: ['node', 'kitman-call'] }]
            }
          },
          bindings: { 'kitman-call': { ...kitmanCallBinding, handler: input => call(input) } }
        }),
      catch: error =>
        new CodeModeExecutionError({
          message: `Code Mode secure-exec could not start: ${error instanceof Error ? error.message : 'unknown error'}`
        })
    })

    const decoder = new TextDecoder()
    let stdout = ''

    const guest = yield* Effect.tryPromise({
      try: () =>
        runtime.spawn(guestPrelude, {
          onStdout: chunk => {
            stdout += decoder.decode(chunk, { stream: true })
            const start = stdout.indexOf(`\n${nonce}`)
            const end = start < 0 ? -1 : stdout.indexOf('\n', start + 1)

            if (end >= 0) Deferred.doneUnsafe(result, Effect.succeed(stdout.slice(start + 1 + nonce.length, end)))
          }
        }),
      catch: error =>
        new CodeModeExecutionError({
          message: `Code Mode secure-exec could not start: ${error instanceof Error ? error.message : 'unknown error'}`
        })
    }).pipe(Effect.onError(() => Effect.ignore(Effect.promise(() => runtime.dispose()))))

    return {
      runtime,
      disposeSidecar,
      guest,
      nonce,
      result,
      bind: handler => {
        call = handler
      }
    } satisfies WarmGuest
  }).pipe(
    Scope.provide(guestScope),
    Effect.onExit(exit => (Exit.isFailure(exit) ? Scope.close(guestScope, exit) : Effect.void))
  )
}).pipe(Effect.provide(McpPlatformLive))

const disposeGuest = (warm: WarmGuest) =>
  Effect.sync(() => warm.guest.kill('SIGKILL')).pipe(
    Effect.andThen(
      Effect.promise(() => warm.runtime.dispose()).pipe(
        Effect.timeoutOption(Duration.millis(SidecarDisposeTimeoutMs)),
        Effect.ignore
      )
    ),
    Effect.andThen(warm.disposeSidecar),
    Effect.ignore
  )

/** An idle warm guest is disposed after this long, so a quiet process holds no VM and can exit. */
const IdleGuestMs = 30_000

// ponytail: one warm guest per process; a burst of concurrent executions boots the rest on demand.
let nextGuest: Fiber.Fiber<WarmGuest, CodeModeExecutionError> | undefined

let idleExpiry: Fiber.Fiber<void> | undefined

/** Disposes the guest `booting` once it has waited unused for IdleGuestMs. */
const expireWhenIdle = (booting: Fiber.Fiber<WarmGuest, CodeModeExecutionError>) => {
  if (idleExpiry !== undefined) Effect.runFork(Fiber.interrupt(idleExpiry))

  idleExpiry = Effect.runFork(
    Effect.sleep(IdleGuestMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          if (nextGuest !== booting) return Effect.void
          nextGuest = undefined

          return Fiber.join(booting).pipe(Effect.flatMap(disposeGuest), Effect.ignore)
        })
      )
    )
  )
}

/** Boots the warm guest before a session's first execution, which would otherwise wait on the boot. */
export const warmCodeModeGuest = Effect.sync(() => {
  if (nextGuest !== undefined) return
  nextGuest = Effect.runFork(bootGuest)
  expireWhenIdle(nextGuest)
})

/** Disposes the warm guest and waits for every guest's sidecar to be gone, as a test file's end does. */
export const disposeCodeModeGuests = Effect.suspend(() => {
  if (idleExpiry !== undefined) Effect.runFork(Fiber.interrupt(idleExpiry))

  const booting = nextGuest
  nextGuest = undefined

  return (
    booting === undefined ? Effect.void : Fiber.join(booting).pipe(Effect.flatMap(disposeGuest), Effect.ignore)
  ).pipe(
    Effect.andThen(
      Effect.sync(() => liveSidecarTemp.size).pipe(
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: live => live === 0, times: 200 })
      )
    ),
    Effect.asVoid
  )
})

/** The warm guest, booted while the last execution ran, and a fresh one booting for the next. */
const takeGuest = Effect.suspend(() => {
  const taken = nextGuest ?? Effect.runFork(bootGuest)
  const booting = Effect.runFork(bootGuest)
  nextGuest = booting
  expireWhenIdle(booting)

  return Fiber.join(taken)
})

type GuestOutcome = { readonly text: string } | { readonly exitCode: number }

/** The guest's result line, or its exit code when it ended without one. */
const outcomeOf = (warm: WarmGuest): Effect.Effect<GuestOutcome, CodeModeExecutionError> =>
  Effect.raceFirst(
    Effect.map(Deferred.await(warm.result), (text): GuestOutcome => ({ text })),
    Effect.tryPromise({
      try: () => warm.guest.wait(),
      catch: error =>
        new CodeModeExecutionError({
          message: `Code Mode secure-exec failed: ${error instanceof Error ? error.message : 'unknown error'}`
        })
    }).pipe(
      Effect.flatMap((exitCode): Effect.Effect<GuestOutcome> =>
        exitCode === 0
          ? // A guest that exits cleanly without returning, as `process.exit(0)` does, returned nothing.
            Deferred.await(warm.result).pipe(
              Effect.timeoutOrElse({ duration: Duration.millis(100), orElse: () => Effect.succeed('{}') }),
              Effect.map(text => ({ text }))
            )
          : Effect.succeed({ exitCode })
      )
    )
  )

const executeCodeMode = Effect.fnUntraced(function* (
  input: CodeModeExecutorInput,
  options: CreateCodeModeExecutorOptions
) {
  const startedAt = yield* Clock.currentTimeMillis
  const codeHash = digestSha256(input.code, 'hex')
  const context = yield* Effect.context<SecureRandom.SecureRandom>()
  const timeoutMs = input.timeoutMs ?? options.timeoutMs ?? DefaultCodeModeTimeoutMs

  return yield* Effect.acquireUseRelease(
    takeGuest,
    warm =>
      Effect.gen(function* () {
        warm.bind(createHostBinding(input.dispatch, context).handler)
        warm.guest.writeStdin(
          `${encodeJsonStringSync({ nonce: warm.nonce, body: sandboxSource({ code: input.code, operations: input.operations }) })}\n`
        )

        const outcome = yield* outcomeOf(warm).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMs),
            orElse: () =>
              Effect.fail(
                new CodeModeExecutionError({ message: `Code Mode secure-exec failed: timed out after ${timeoutMs}ms` })
              )
          })
        )

        if ('exitCode' in outcome)
          return yield* new CodeModeExecutionError({
            message: `Code Mode secure-exec failed with exit code ${outcome.exitCode}`
          })

        const returned = yield* decodeJsonString(outcome.text).pipe(
          Effect.map(json => (RuntimeType.isJsonObject(json) ? json : {})),
          Effect.mapError(
            () => new CodeModeExecutionError({ message: 'Code Mode secure-exec returned an unreadable result' })
          )
        )

        if (RuntimeType.isString(returned.thrown))
          return yield* new CodeModeExecutionError({ message: `Code Mode code threw ${returned.thrown}` })

        const finishedAt = yield* Clock.currentTimeMillis

        return {
          value: returned.value,
          output: Array.isArray(returned.output) ? returned.output : [],
          logs: Array.isArray(returned.logs) ? returned.logs.filter(RuntimeType.isString) : [],
          metadata: { codeHash, durationMs: finishedAt - startedAt, backend: 'secure-exec' }
        } satisfies CodeModeExecutorResult
      }),
    warm => Effect.forkDetach(disposeGuest(warm)).pipe(Effect.asVoid)
  )
})

const codeModeCallInputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['operationName', 'args'],
  properties: {
    operationName: { type: 'string', minLength: 1 },
    args: { type: 'object' }
  }
} as const

const kitmanCallBinding = {
  description: 'Dispatch one authenticated Kitman Code Mode operation.',
  inputSchema: codeModeCallInputSchema
}

function createHostBinding(
  dispatch: CodeModeDispatch,
  context: Context.Context<SecureRandom.SecureRandom>
): BindingDefinition {
  return {
    ...kitmanCallBinding,
    handler: input =>
      Effect.runPromiseWith(context)(
        Effect.gen(function* () {
          const body = yield* Effect.try({
            try: () => RuntimeType.toJsonObject(input),
            catch: () => new CodeModeExecutionError({ message: 'Invalid Kitman Code Mode call' })
          })

          const operationName = body.operationName
          const args = body.args

          if (!RuntimeType.isString(operationName) || operationName.length === 0 || !RuntimeType.isJsonObject(args))
            return yield* new CodeModeExecutionError({ message: 'Invalid Kitman Code Mode call' })

          return yield* dispatch(operationName, args)
        })
      )
  }
}

function sandboxSource(input: { readonly code: string; readonly operations: readonly KitmanOperationDescriptor[] }) {
  const catalog = input.operations.map(compactOperationDescriptor)

  return `
const operations = Object.freeze(${JSON.stringify(catalog)});
Object.defineProperty(globalThis, 'ops', {
  value: operations,
  writable: false,
  enumerable: false,
  configurable: false
});
const AsyncFunction = async function () {}.constructor;

async function callHost(operationName, args = {}) {
  const value = await callBinding('kitman-call', { operationName, args });
  if (value && value.__kitmanPaused) {
    __kitmanPausedValue = value;
    throw new Error('__KITMAN_PAUSED__');
  }
  if (value && value.__kitmanAbort) {
    __kitmanAbortValue = value.result;
    throw new Error('__KITMAN_ABORT__');
  }
  return value;
}

const envelopeReads = new Set(['ok', 'data', 'error', 'then', 'toJSON']);

function guardEnvelope(value) {
  if (value === null || typeof value !== 'object' || typeof value.ok !== 'boolean') return value;
  return new Proxy(value, {
    get(target, name, receiver) {
      if (typeof name === 'symbol' || envelopeReads.has(name) || name in target) return Reflect.get(target, name, receiver);
      throw new TypeError('operation results are { ok, data } or { ok, error }; read result.data.' + name);
    }
  });
}

async function callOperation(operationName, args = {}) {
  return guardEnvelope(await callHost(operationName, args));
}

function createKitmanProxy() {
  const root = {
    call: callOperation,
    search: searchOperationPage,
    searchOperations,
    describe: { operation: describeOperation },
    docs: { search: searchDocs, read: readDoc }
  };
  for (const operation of operations) addOperation(root, operation);
  return Object.freeze(root);
}

function searchOperations(input = {}) {
  return searchOperationMatches(input).map(withOperationName);
}

function searchOperationPage(input = {}) {
  const limit = positiveInteger(input.limit, 12);
  const offset = nonNegativeInteger(input.offset, 0);
  const matched = searchOperationMatches(input);
  const items = matched.slice(offset, offset + limit).map(withOperationName);
  const nextOffset = offset + items.length;
  return { items, total: matched.length, hasMore: nextOffset < matched.length, nextOffset: nextOffset < matched.length ? nextOffset : null };
}

function searchOperationMatches(input = {}) {
  const namespace = typeof input.namespace === 'string' && input.namespace.length > 0 ? input.namespace : undefined;
  const tokens = searchTokens(typeof input.query === 'string' ? input.query : '');
  return (tokens.length === 0 ? [...operations] : operations
    .map((operation, index) => ({ operation, index, score: searchScore(operation, tokens) }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ operation }) => operation))
    .filter((operation) => namespace === undefined || operation.namespacePath.join('.').startsWith(namespace));
}

function withOperationName(operation) {
  return { ...operation, operationName: operation.name };
}

async function describeOperation(input = {}) {
  return callHost('__kitman_describe_operation', input);
}

async function searchDocs(input = {}) {
  return callHost('__kitman_docs_search', input);
}

async function readDoc(input = {}) {
  return callHost('__kitman_docs_read', input);
}

function positiveInteger(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeInteger(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function searchScore(operation, tokens) {
  const text = searchableOperationText(operation);
  const nameText = normalizeSearchText([
    operation.name,
    operation?.sdk?.method,
    Array.isArray(operation.namespacePath) ? operation.namespacePath.join('.') : ''
  ].join(' '));
  let score = 0;

  for (const token of tokens) {
    if (!textMatchesToken(text, token)) continue;
    score += textMatchesToken(nameText, token) ? 3 : 1;
  }

  if (tokens.every((token) => textMatchesToken(text, token))) score += tokens.length;

  return score;
}

// At the start of a word, so "move" does not match "remove" nor "set" match "asset".
function textMatchesToken(text, token) {
  const words = ' ' + text;
  return tokenVariants(token).some((variant) => words.includes(' ' + variant));
}

function tokenVariants(token) {
  const variants = new Set([token]);
  if (token.endsWith('ies') && token.length > 3) variants.add(token.slice(0, -3) + 'y');
  if (token.endsWith('y') && token.length > 1) variants.add(token.slice(0, -1) + 'ies');
  if (token.endsWith('s') && token.length > 1) variants.add(token.slice(0, -1));
  if (!token.endsWith('s')) variants.add(token + 's');
  return [...variants];
}

function searchableOperationText(operation) {
  return normalizeSearchText([
    operation.name,
    operation.summary,
    Array.isArray(operation.tags) ? operation.tags.join(' ') : '',
    Array.isArray(operation.namespacePath) ? operation.namespacePath.join('.') : '',
    operation?.sdk?.method,
    Array.isArray(operation.examples) ? operation.examples.join(' ') : '',
    JSON.stringify(operation.inputSchema),
    JSON.stringify(operation.outputSchema),
    operation.inputTypeScript,
    operation.outputTypeScript
  ].join(' '));
}

// Words that say nothing about an operation, so an operation can match every word that does.
const searchStopWords = new Set(['a', 'an', 'the', 'in', 'into', 'to', 'of', 'on', 'for', 'from', 'with', 'my', 'its', 'and', 'or']);

function searchTokens(query) {
  return normalizeSearchText(query).split(' ').filter((token) => token.length > 0 && !searchStopWords.has(token));
}

function normalizeSearchText(value) {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim()
    .toLowerCase();
}

function addOperation(root, operation) {
  let current = root;
  const path = operation.namespacePath;
  for (const segment of path.slice(0, -1)) {
    if (typeof current[segment] !== 'object' || current[segment] === null) current[segment] = {};
    current = current[segment];
  }
  const leaf = path[path.length - 1];
  if (leaf) current[leaf] = (args = {}) => callOperation(operation.name, args);
}

function createUserFunction(code) {
  try {
    const evaluated = Function('"use strict"; return (' + code + ');')();
    return typeof evaluated === 'function' ? evaluated : async () => evaluated;
  } catch (expressionError) {
    return AsyncFunction('__kitmanContext', '"use strict"; const { operations, kitman, emit, console } = __kitmanContext;\\n' + code);
  }
}

const __kitmanOutput = [];
const __kitmanLogs = [];
let __kitmanPausedValue;
let __kitmanAbortValue;
function emit(value) { __kitmanOutput.push(value); }
const console = Object.freeze({
  log: (...values) => { __kitmanLogs.push(values.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' ')); },
  warn: (...values) => { __kitmanLogs.push(values.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' ')); },
  error: (...values) => { __kitmanLogs.push(values.map((value) => typeof value === 'string' ? value : JSON.stringify(value)).join(' ')); }
});
Object.defineProperty(globalThis, 'emit', { value: emit, writable: false, enumerable: false, configurable: false });
Object.defineProperty(globalThis, 'console', { value: console, writable: false, enumerable: false, configurable: false });
let __kitmanValue;
try {
  __kitmanValue = await createUserFunction(${JSON.stringify(input.code)})({ operations, ops: operations, kitman: createKitmanProxy(), emit, console });
} catch (error) {
  if (__kitmanPausedValue) __kitmanValue = __kitmanPausedValue;
  else if (__kitmanAbortValue) __kitmanValue = __kitmanAbortValue;
  else throw error;
}
if (__kitmanPausedValue) __kitmanValue = __kitmanPausedValue;
if (__kitmanAbortValue) __kitmanValue = __kitmanAbortValue;
__return({ value: __kitmanValue, output: __kitmanOutput, logs: __kitmanLogs });
`
}

function compactOperationDescriptor(operation: KitmanOperationDescriptor) {
  return {
    name: operation.name,
    summary: operation.summary,
    readOnly: operation.readOnly,
    idempotent: operation.idempotent,
    destructive: operation.destructive,
    approvalPolicy: operation.approvalPolicy,
    tags: operation.tags,
    examples: operation.examples,
    namespacePath: operation.namespacePath,
    path: operation.namespacePath.join('.'),
    inputTypeScript: operation.inputTypeScript,
    sdk: operation.sdk
  }
}
