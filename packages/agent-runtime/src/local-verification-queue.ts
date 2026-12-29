import type { ProjectPlatform } from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import type * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Option from 'effect/Option'
import type * as Path from 'effect/Path'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Semaphore from 'effect/Semaphore'
import type * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a socket handed to a container, and paths resolved in a request handler
import { chmodSync, realpathSync } from 'node:fs'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bun's fetch skips a proxy for a loopback host srt lists in NO_PROXY
import { request as httpRequest } from 'node:http'
import { changedFilesInCheckout, selectChangedChecks } from './changed-checks'
import type { StartCheckPostgres } from './check-postgres'
import { gitAt } from './checkout-git'
import { readLocalChecks } from './repository-profile'
import type { VerificationBudget, VerificationSystemdOptions } from './resource-budget'
import type { ComputePermits } from './runner-replica'
import type { WorkProcesses } from './step-processes'
import { runLocalChecks, type HostDocker, type VerificationSandbox } from './verification-executor'

/** Runner-provided environment variable pointing Step-invoked `kitman verify` at the Runner's local queue. */
export const verifyQueueUrlVariable = 'KITMAN_VERIFY_QUEUE_URL'

/** The StepAttempt's bearer token for the local verification queue, revoked when the attempt ends. */
export const verifyQueueTokenVariable = 'KITMAN_VERIFY_QUEUE_TOKEN'

/** A Unix socket serving the queue, for an agent in a container, which cannot reach the Runner's loopback. */
export const verifyQueueSocketVariable = 'KITMAN_VERIFY_QUEUE_SOCKET'

/** Set to `1` for an agent in srt, which reaches the Runner's loopback only through srt's `HTTP_PROXY`. */
export const verifyQueueProxiedVariable = 'KITMAN_VERIFY_QUEUE_PROXIED'

/** What one StepAttempt's token may do: verify its own workspace, and see only the jobs it submitted. */
export type VerificationQueueGrant = {
  readonly attemptId: string
  readonly workspace: string
  /** The platform its project needs, read at the base branch: the agent can edit what its workspace says. */
  readonly projectPlatform?: ProjectPlatform
  /** The hosts the attempt's Workspace and Team block, which its checks' sandbox refuses too. */
  readonly blockedHosts: readonly string[]
} & (
  | { readonly sandboxed: false }
  | {
      /** The attempt's agent ran in a sandbox, so its checks run in the Runner's check sandbox. */
      readonly sandboxed: true
      /** The hosts its Run may reach, and so its checks: the agent can edit what its workspace says. */
      readonly hosts: readonly string[]
    }
)

/** Default bounded wait window (8 minutes) so agent shells never hit a 10-minute timeout and kill checks mid-flight. */
export const defaultVerifyWaitTimeoutMs = 480_000

const maxBufferedOutputChars = 512 * 1024

/** Maximum accepted size for a `POST /jobs` JSON body (256 KiB). */
export const maxSubmitBodyBytes = 256 * 1024

const defaultMaxRetainedJobs = 100

export const LocalVerificationJobStatus = Schema.Literals(['queued', 'running', 'passed', 'failed', 'canceled'])

export type LocalVerificationJobStatus = typeof LocalVerificationJobStatus.Type

export const LocalVerificationCheckResult = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  status: Schema.Literals(['passed', 'failed', 'skipped']),
  exitCode: Schema.optionalKey(Schema.Finite),
  durationMs: Schema.Finite,
  outputTail: Schema.String,
  source: Schema.optionalKey(Schema.String),
  failedTests: Schema.optionalKey(Schema.Array(Schema.String)),
  /** How many tests its reports skipped. */
  skippedTestCount: Schema.optionalKey(Schema.Finite),
  /** The first `maxListedSkippedTests` of them, as `file > suite > name`. */
  skippedTests: Schema.optionalKey(Schema.Array(Schema.String))
})

export type LocalVerificationCheckResult = typeof LocalVerificationCheckResult.Type

export const LocalVerificationSubmitInput = Schema.Struct({
  checkout: Schema.String.check(Schema.isMinLength(1)),
  pathPrefix: Schema.optionalKey(Schema.String),
  names: Schema.optionalKey(Schema.Array(Schema.String)),
  changed: Schema.optionalKey(Schema.Boolean),
  sandbox: Schema.optionalKey(Schema.Boolean),
  secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  attemptId: Schema.optionalKey(Schema.String)
})

export type LocalVerificationSubmitInput = typeof LocalVerificationSubmitInput.Type

/** A submission as the queue takes it, with the platform and hosts its grant gives; no request can name them. */
export type LocalVerificationSubmission = LocalVerificationSubmitInput &
  Pick<VerificationQueueGrant, 'projectPlatform'> & { readonly hosts?: readonly string[] }

export const LocalVerificationJobSnapshot = Schema.Struct({
  jobId: Schema.String,
  status: LocalVerificationJobStatus,
  checkout: Schema.String,
  changed: Schema.Boolean,
  createdAt: Schema.Finite,
  startedAt: Schema.optionalKey(Schema.Finite),
  finishedAt: Schema.optionalKey(Schema.Finite),
  queuePosition: Schema.optionalKey(Schema.Finite),
  pausedReason: Schema.optionalKey(Schema.String),
  currentCheck: Schema.optionalKey(Schema.String),
  skipped: Schema.Array(Schema.String),
  /** Those of `skipped` left out as `gate` checks; the others match no changed file. */
  gates: Schema.optionalKey(Schema.Array(Schema.String)),
  results: Schema.Array(LocalVerificationCheckResult),
  output: Schema.String,
  outputOffset: Schema.Finite,
  error: Schema.optionalKey(Schema.String)
})

export type LocalVerificationJobSnapshot = typeof LocalVerificationJobSnapshot.Type

const ErrorBody = Schema.Struct({ error: Schema.String })

export class LocalVerificationQueueError extends Data.TaggedError('LocalVerificationQueueError')<{
  readonly message: string
  readonly status?: number
}> {}

export type LocalVerificationRunOutcome = {
  readonly results: readonly LocalVerificationCheckResult[]
  readonly skipped: readonly string[]
  readonly gates?: readonly string[] | undefined
}

export type LocalVerificationRunRequest = {
  readonly input: LocalVerificationSubmission
  readonly blockedHosts: readonly string[]
  readonly onCheck: (name: string, command: string) => Effect.Effect<void>
  readonly onOutput: (text: string) => Effect.Effect<void>
}

export type LocalVerificationQueue = {
  readonly submit: (
    input: LocalVerificationSubmission,
    owner?: string,
    blockedHosts?: readonly string[]
  ) => Effect.Effect<LocalVerificationJobSnapshot>
  readonly ownerOf: (jobId: string) => string | undefined
  readonly cancelOwnedBy: (owner: string) => Effect.Effect<void>
  readonly status: (jobId: string, offset?: number) => Effect.Effect<LocalVerificationJobSnapshot | undefined>
  readonly wait: (
    jobId: string,
    options?: { readonly timeoutMs?: number; readonly offset?: number }
  ) => Effect.Effect<LocalVerificationJobSnapshot | undefined>
  readonly cancel: (jobId: string) => Effect.Effect<LocalVerificationJobSnapshot | undefined>
  /** The StepAttempts whose jobs hold a compute permit now, once per permit; one in a slot its Step holds has none. */
  readonly stepsHoldingPermits: () => readonly string[]
}

export const maxListedSkippedTests = 50

/** A check that exited 0 having run none of the tests its reports name, only skipped them, did not pass. */
export const localCheckStatus = (evidence: {
  readonly status: 'passed' | 'failed'
  readonly tests: { readonly passed: number; readonly failed: number; readonly skipped: number }
}): LocalVerificationCheckResult['status'] =>
  evidence.status === 'passed' && evidence.tests.skipped > 0 && evidence.tests.passed + evidence.tests.failed === 0
    ? 'skipped'
    : evidence.status

const isTerminal = (status: LocalVerificationJobStatus) =>
  status === 'passed' || status === 'failed' || status === 'canceled'

type JobRecord = {
  readonly jobId: string
  readonly owner: string | undefined
  readonly checkout: string
  readonly changed: boolean
  readonly createdAt: number
  status: LocalVerificationJobStatus
  startedAt?: number | undefined
  finishedAt?: number | undefined
  currentCheck?: string | undefined
  skipped: readonly string[]
  gates: readonly string[]
  results: readonly LocalVerificationCheckResult[]
  output: string
  outputBaseOffset: number
  error?: string | undefined
  readonly done: Deferred.Deferred<void>
  fiber?: Fiber.Fiber<void, never> | undefined
}

const appendOutput = (job: JobRecord, text: string) => {
  if (text === '') return
  job.output += text

  if (job.output.length > maxBufferedOutputChars) {
    const trimmed = job.output.length - maxBufferedOutputChars
    job.output = job.output.slice(trimmed)
    job.outputBaseOffset += trimmed
  }
}

const sliceOutput = (job: JobRecord, offset: number | undefined) => {
  const totalOffset = job.outputBaseOffset + job.output.length

  if (offset === undefined || offset <= job.outputBaseOffset) return { output: job.output, outputOffset: totalOffset }

  const relative = Math.min(offset - job.outputBaseOffset, job.output.length)

  return { output: job.output.slice(relative), outputOffset: totalOffset }
}

/**
 * Local verification scheduler backed by the Runner's shared `ComputePermits`.
 * Jobs run inside the Runner's scope so agent shell timeouts never kill a verification mid-flight.
 */
export const makeLocalVerificationQueue = (options: {
  readonly permits: ComputePermits
  readonly scope: Scope.Scope
  readonly execute: (
    request: LocalVerificationRunRequest
  ) => Effect.Effect<LocalVerificationRunOutcome, { readonly message: string }>
  readonly maxRetainedJobs?: number
  /** Whether StepAttempt `attemptId` runs in a compute slot: its jobs run in that slot, one at a time, with no permit. */
  readonly holdsComputeSlot?: (attemptId: string) => boolean
  /** Returns a human-readable reason when the Runner has paused starting queued jobs due to host pressure. */
  readonly pausedReason?: () => string | undefined
}): LocalVerificationQueue => {
  const jobs = new Map<string, JobRecord>()
  const queuedOrder: string[] = []
  const maxRetained = options.maxRetainedJobs ?? defaultMaxRetainedJobs
  const slotTurns = new Map<string, Semaphore.Semaphore>()
  const permitsHeld = new Set<{ readonly attemptId: string }>()

  const holdingPermit =
    (attemptId: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      options.permits.withPermit(
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const permit = { attemptId }

            permitsHeld.add(permit)

            return permit
          }),
          () => effect,
          permit => Effect.sync(() => permitsHeld.delete(permit))
        )
      )

  /** Waiting for a permit of its own, a job of a compute Step could wait for the very slot that Step holds. */
  const permitted = (input: LocalVerificationSubmitInput, owner: string | undefined) => {
    if (owner === undefined || input.attemptId === undefined)
      return <A, E, R>(effect: Effect.Effect<A, E, R>) => options.permits.withPermit(effect)

    if (options.holdsComputeSlot?.(input.attemptId) !== true) return holdingPermit(input.attemptId)

    const turn = slotTurns.get(owner) ?? Semaphore.makeUnsafe(1)

    slotTurns.set(owner, turn)

    return <A, E, R>(effect: Effect.Effect<A, E, R>) => turn.withPermit(effect)
  }

  const removeFromQueueOrder = (jobId: string) => {
    const index = queuedOrder.indexOf(jobId)

    if (index >= 0) queuedOrder.splice(index, 1)
  }

  const pruneFinished = () => {
    if (jobs.size <= maxRetained) return

    for (const [id, record] of jobs) {
      if (jobs.size <= maxRetained) break

      if (isTerminal(record.status)) jobs.delete(id)
    }
  }

  const snapshotOf = (job: JobRecord, offset?: number): LocalVerificationJobSnapshot => {
    const queueIndex = job.status === 'queued' ? queuedOrder.indexOf(job.jobId) : -1
    const pausedReason = job.status === 'queued' ? options.pausedReason?.() : undefined
    const { output, outputOffset } = sliceOutput(job, offset)

    return {
      jobId: job.jobId,
      status: job.status,
      checkout: job.checkout,
      changed: job.changed,
      createdAt: job.createdAt,
      ...(job.startedAt === undefined ? undefined : { startedAt: job.startedAt }),
      ...(job.finishedAt === undefined ? undefined : { finishedAt: job.finishedAt }),
      ...(queueIndex >= 0 ? { queuePosition: queueIndex + 1 } : undefined),
      ...(pausedReason === undefined ? undefined : { pausedReason }),
      ...(job.currentCheck === undefined ? undefined : { currentCheck: job.currentCheck }),
      skipped: [...job.skipped],
      ...(job.gates.length === 0 ? undefined : { gates: [...job.gates] }),
      results: [...job.results],
      output,
      outputOffset,
      ...(job.error === undefined ? undefined : { error: job.error })
    }
  }

  const submit: LocalVerificationQueue['submit'] = (input, owner, blockedHosts = []) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const jobId = `vq-${SecureRandom.uuidV4Unsafe().slice(0, 12)}`

      const job: JobRecord = {
        jobId,
        owner,
        checkout: input.checkout,
        changed: input.changed === true,
        createdAt: now,
        status: 'queued',
        skipped: [],
        gates: [],
        results: [],
        output: '',
        outputBaseOffset: 0,
        done: Deferred.makeUnsafe<void>()
      }

      jobs.set(jobId, job)
      queuedOrder.push(jobId)
      pruneFinished()

      const runJob = permitted(
        input,
        owner
      )(
        Effect.gen(function* () {
          if (job.status === 'canceled') return

          removeFromQueueOrder(jobId)
          job.status = 'running'
          job.startedAt = yield* Clock.currentTimeMillis

          const outcome = yield* Effect.result(
            options.execute({
              input,
              blockedHosts,
              onCheck: (name, command) =>
                Effect.sync(() => {
                  job.currentCheck = name
                  appendOutput(job, `Running ${name}: ${command}\n`)
                }),
              onOutput: text =>
                Effect.sync(() => {
                  appendOutput(job, text)
                })
            })
          )

          job.finishedAt = yield* Clock.currentTimeMillis
          job.currentCheck = undefined

          if (Result.isFailure(outcome)) {
            job.status = 'failed'
            job.error = outcome.failure.message
          } else {
            job.results = outcome.success.results
            job.skipped = outcome.success.skipped
            job.gates = outcome.success.gates ?? []
            const failed = outcome.success.results.filter(result => result.status === 'failed')

            if (failed.length > 0) {
              job.status = 'failed'
              job.error = `${failed.length} of ${outcome.success.results.length} checks failed: ${failed.map(result => result.name).join(', ')}`
            } else job.status = 'passed'
          }
        })
      ).pipe(
        Effect.onInterrupt(() =>
          Effect.gen(function* () {
            removeFromQueueOrder(jobId)

            if (!isTerminal(job.status)) {
              job.status = 'canceled'
              job.currentCheck = undefined
              job.finishedAt = yield* Clock.currentTimeMillis
            }
          })
        ),
        Effect.ensuring(Effect.sync(() => void Deferred.doneUnsafe(job.done, Exit.void)))
      )

      job.fiber = yield* Effect.forkIn(runJob, options.scope)

      return snapshotOf(job)
    })

  const status: LocalVerificationQueue['status'] = (jobId, offset) =>
    Effect.sync(() => {
      const job = jobs.get(jobId)

      return job === undefined ? undefined : snapshotOf(job, offset)
    })

  const wait: LocalVerificationQueue['wait'] = (jobId, waitOptions) =>
    Effect.gen(function* () {
      const job = jobs.get(jobId)

      if (job === undefined) return undefined

      if (!isTerminal(job.status)) {
        const timeoutMs = waitOptions?.timeoutMs ?? defaultVerifyWaitTimeoutMs

        if (timeoutMs > 0)
          yield* Deferred.await(job.done).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)), Effect.asVoid)
      }

      return snapshotOf(job, waitOptions?.offset)
    })

  const cancel: LocalVerificationQueue['cancel'] = jobId =>
    Effect.gen(function* () {
      const job = jobs.get(jobId)

      if (job === undefined) return undefined

      if (!isTerminal(job.status)) {
        removeFromQueueOrder(jobId)
        job.status = 'canceled'
        job.currentCheck = undefined
        job.finishedAt = yield* Clock.currentTimeMillis

        if (job.fiber !== undefined) yield* Fiber.interrupt(job.fiber)
        Deferred.doneUnsafe(job.done, Exit.void)
      }

      return snapshotOf(job)
    })

  const ownerOf: LocalVerificationQueue['ownerOf'] = jobId => jobs.get(jobId)?.owner

  const cancelOwnedBy: LocalVerificationQueue['cancelOwnedBy'] = owner =>
    Effect.forEach(
      [...jobs.values()].filter(job => job.owner === owner),
      job => cancel(job.jobId),
      { discard: true }
    ).pipe(Effect.ensuring(Effect.sync(() => void slotTurns.delete(owner))))

  const stepsHoldingPermits: LocalVerificationQueue['stepsHoldingPermits'] = () =>
    Array.from(permitsHeld, ({ attemptId }) => attemptId)

  return { submit, ownerOf, cancelOwnedBy, status, wait, cancel, stepsHoldingPermits }
}

const remoteHost = (remote: string) => {
  const trimmed = remote.trim()

  if (trimmed === '') return undefined

  try {
    return new URL(trimmed).hostname || undefined
  } catch {
    return trimmed.match(/^(?:[^@/]+@)?([^:/]+):/u)?.[1]
  }
}

/** Default executor used by the Runner's local verification queue: resolves checks, applies `--changed`, and runs them. */
export const defaultLocalVerificationExecutor =
  (options: {
    readonly platform: (
      effect: Effect.Effect<
        LocalVerificationRunOutcome,
        { readonly message: string },
        FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
      >
    ) => Effect.Effect<LocalVerificationRunOutcome, { readonly message: string }>
    /** Starts the checks' Postgres, in the Runner's slice where it has one: `hostDocker` does not place it. */
    readonly postgres: StartCheckPostgres
    /** Where a sandboxed agent's checks run, by the platform its grant gives. */
    readonly sandbox?: (projectPlatform: ProjectPlatform | undefined) => VerificationSandbox | undefined
    readonly budget?: () => VerificationBudget | undefined
    readonly systemdScope?: VerificationSystemdOptions | undefined
    readonly hostDocker?: HostDocker | undefined
    readonly processes?: WorkProcesses | undefined
  }) =>
  (request: LocalVerificationRunRequest): Effect.Effect<LocalVerificationRunOutcome, { readonly message: string }> =>
    options.platform(
      Effect.gen(function* () {
        const { input } = request
        const resolved = yield* readLocalChecks(input.checkout, input.pathPrefix ?? '')
        const requested = input.names ?? []
        const unknown = requested.filter(name => !resolved.checks.some(check => check.name === name))

        if (unknown.length > 0)
          return yield* Effect.fail({
            message: `This repository gives no check ${unknown.join(', ')}; it gives ${resolved.checks.map(check => check.name).join(', ') || 'none'}`
          })

        const selected =
          requested.length === 0 ? resolved.checks : resolved.checks.filter(check => requested.includes(check.name))

        if (selected.length === 0) return yield* Effect.fail({ message: 'This repository resolves no checks' })

        const {
          run: checks,
          skipped,
          gates
        } = input.changed === true
          ? selectChangedChecks(selected, yield* changedFilesInCheckout(input.checkout), requested)
          : { run: selected, skipped: [], gates: [] }

        if (checks.length === 0) return { results: [], skipped: skipped.map(check => check.name), gates }

        const activeSandbox = input.sandbox === true ? options.sandbox?.(input.projectPlatform) : undefined

        if (activeSandbox !== undefined && activeSandbox.backend === undefined)
          return yield* Effect.fail({
            message:
              'This Runner cannot run checks for an agent in the sandbox its settings give them; Kitman runs them once the Step ends'
          })

        const { hosts } = input

        const reached =
          hosts === undefined
            ? {
                network: resolved.network,
                repositoryHost: remoteHost(
                  yield* gitAt(input.checkout)('remote', 'get-url', 'origin').pipe(Effect.orElseSucceed(() => ''))
                )
              }
            : { network: { hosts, privateHosts: resolved.network.privateHosts }, repositoryHost: undefined }

        const activeBudget = options.budget?.()

        const ran = yield* runLocalChecks({
          checkout: input.checkout,
          checks,
          setup: resolved.setup,
          postgresChecks: resolved.postgresChecks,
          ...reached,
          blockedHosts: request.blockedHosts,
          secrets: input.secrets ?? {},
          postgres: options.postgres,
          ...(activeSandbox === undefined ? undefined : { sandbox: activeSandbox }),
          ...(activeBudget === undefined ? undefined : { budget: activeBudget }),
          ...(options.systemdScope === undefined ? undefined : { systemdScope: options.systemdScope }),
          ...(options.hostDocker === undefined ? undefined : { hostDocker: options.hostDocker }),
          ...(options.processes === undefined ? undefined : { processes: options.processes }),
          onCheck: check => request.onCheck(check.name, check.command),
          onOutput: request.onOutput
        })

        const results: LocalVerificationCheckResult[] = ran.map(evidence => {
          const source = checks.find(check => check.name === evidence.name)?.source

          return {
            name: evidence.name,
            command: evidence.command,
            status: localCheckStatus(evidence),
            ...(evidence.exitCode === undefined ? undefined : { exitCode: evidence.exitCode }),
            durationMs: evidence.durationMs,
            outputTail: evidence.outputTail,
            ...(source === undefined ? undefined : { source }),
            ...(evidence.tests.failedTests === undefined || evidence.tests.failedTests.length === 0
              ? undefined
              : { failedTests: [...evidence.tests.failedTests] }),
            ...(evidence.tests.skipped === 0
              ? undefined
              : {
                  skippedTestCount: evidence.tests.skipped,
                  skippedTests: evidence.tests.skippedTests.slice(0, maxListedSkippedTests)
                })
          }
        })

        return { results, skipped: skipped.map(check => check.name), gates }
      })
    )

const decodeSubmitInput = Schema.decodeUnknownOption(LocalVerificationSubmitInput)

const decodeJobSnapshot = Schema.decodeUnknownOption(LocalVerificationJobSnapshot)

const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody)

const parseOptionalNonNegativeInt = (value: string | null) => {
  if (value === null || value === '') return undefined
  const parsed = Number(value)

  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : undefined
}

const jsonResponse = (status: number, body: LocalVerificationJobSnapshot | { readonly error: string }) =>
  Response.json(body, { status })

/** Who sent a request: the Runner itself, which sees every job, or a StepAttempt holding a grant. */
type Caller = { readonly owner: undefined } | { readonly owner: string; readonly grant: VerificationQueueGrant }

const isWithin = (directory: string, path: string) => path === directory || path.startsWith(`${directory}/`)

/** The submission a grant allows: its own workspace, its own attempt, and the check sandbox for a sandboxed agent. */
const grantedSubmission = (grant: VerificationQueueGrant, input: LocalVerificationSubmitInput) =>
  Effect.gen(function* () {
    const resolve = (path: string) => Effect.option(Effect.try(() => realpathSync(path)))
    const workspace = yield* resolve(grant.workspace)
    const checkout = yield* resolve(input.checkout)

    if (Option.isNone(workspace) || Option.isNone(checkout) || !isWithin(workspace.value, checkout.value))
      return undefined

    const prefix = input.pathPrefix === undefined ? undefined : yield* resolve(`${checkout.value}/${input.pathPrefix}`)

    if (prefix !== undefined && (Option.isNone(prefix) || !isWithin(checkout.value, prefix.value))) return undefined

    return {
      ...input,
      // By the name the Runner gave its own checkout, which is how it knows where that one's repository is.
      checkout: checkout.value === workspace.value ? grant.workspace : checkout.value,
      ...(prefix === undefined ? undefined : { pathPrefix: prefix.value.slice(checkout.value.length + 1) }),
      attemptId: grant.attemptId,
      ...(grant.sandboxed ? { sandbox: true, hosts: grant.hosts } : undefined),
      ...(grant.projectPlatform === undefined ? undefined : { projectPlatform: grant.projectPlatform })
    }
  })

type BoundedBodyResult = { readonly ok: true; readonly text: string } | { readonly ok: false }

const readBoundedText = (request: Request, maxBytes: number): Effect.Effect<BoundedBodyResult> =>
  Effect.gen(function* () {
    const declared = request.headers.get('content-length')

    if (declared !== null) {
      const parsed = Number(declared)

      if (Number.isFinite(parsed) && parsed > maxBytes) return { ok: false } as const
    }

    const body = request.body

    if (body === null) return { ok: true, text: '' } as const

    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0

    return yield* Effect.gen(function* () {
      for (;;) {
        const next = yield* Effect.tryPromise(() => reader.read())

        if (next.done) break

        if (next.value === undefined) continue
        total += next.value.byteLength

        if (total > maxBytes) {
          yield* Effect.ignore(Effect.tryPromise(() => reader.cancel()))

          return { ok: false } as const
        }

        chunks.push(next.value)
      }

      return { ok: true, text: new TextDecoder().decode(Buffer.concat(chunks)) } as const
    }).pipe(
      Effect.ensuring(Effect.sync(() => reader.releaseLock())),
      Effect.orElseSucceed((): BoundedBodyResult => ({ ok: true, text: '' }))
    )
  })

const jobNotFound = (jobId: string) => jsonResponse(404, { error: `Verification job ${jobId} not found` })

const routeRequest = (
  queue: LocalVerificationQueue,
  identify: (authorization: string | null) => Caller | undefined,
  request: Request
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const caller = identify(request.headers.get('authorization'))

    if (caller === undefined) return jsonResponse(401, { error: 'Unauthorized' })

    const visible = (jobId: string) => caller.owner === undefined || queue.ownerOf(jobId) === caller.owner

    const parsedUrl = new URL(request.url)
    const { pathname } = parsedUrl

    if (request.method === 'POST' && pathname === '/jobs') {
      const raw = yield* readBoundedText(request, maxSubmitBodyBytes)

      if (!raw.ok) return jsonResponse(413, { error: 'Verification job request body too large' })

      const parsed = Option.flatMap(decodeJsonStringOption(raw.text), decodeSubmitInput)

      if (Option.isNone(parsed)) return jsonResponse(400, { error: 'Invalid verification job request' })

      if (caller.owner === undefined) return jsonResponse(201, yield* queue.submit(parsed.value))

      const submission = yield* grantedSubmission(caller.grant, parsed.value)

      if (submission === undefined)
        return jsonResponse(403, { error: 'A Step may verify only a checkout in its own workspace' })

      return jsonResponse(201, yield* queue.submit(submission, caller.owner, caller.grant.blockedHosts))
    }

    const waitMatch = /^\/jobs\/([^/]+)\/wait$/u.exec(pathname)

    if (request.method === 'GET' && waitMatch?.[1] !== undefined) {
      const jobId = decodeURIComponent(waitMatch[1])

      if (!visible(jobId)) return jobNotFound(jobId)
      const timeoutMs = parseOptionalNonNegativeInt(parsedUrl.searchParams.get('timeoutMs'))
      const offset = parseOptionalNonNegativeInt(parsedUrl.searchParams.get('offset'))

      const snapshot = yield* queue.wait(jobId, {
        ...(timeoutMs === undefined ? undefined : { timeoutMs }),
        ...(offset === undefined ? undefined : { offset })
      })

      return snapshot === undefined ? jobNotFound(jobId) : jsonResponse(200, snapshot)
    }

    const cancelMatch = /^\/jobs\/([^/]+)\/cancel$/u.exec(pathname)

    if (request.method === 'POST' && cancelMatch?.[1] !== undefined) {
      const jobId = decodeURIComponent(cancelMatch[1])

      if (!visible(jobId)) return jobNotFound(jobId)
      const snapshot = yield* queue.cancel(jobId)

      return snapshot === undefined ? jobNotFound(jobId) : jsonResponse(200, snapshot)
    }

    const statusMatch = /^\/jobs\/([^/]+)$/u.exec(pathname)

    if (request.method === 'GET' && statusMatch?.[1] !== undefined) {
      const jobId = decodeURIComponent(statusMatch[1])

      if (!visible(jobId)) return jobNotFound(jobId)
      const offset = parseOptionalNonNegativeInt(parsedUrl.searchParams.get('offset'))
      const snapshot = yield* queue.status(jobId, offset)

      return snapshot === undefined ? jobNotFound(jobId) : jsonResponse(200, snapshot)
    }

    return jsonResponse(404, { error: 'Not found' })
  })

/** How the Runner hands its queue to one StepAttempt. */
export type VerificationQueueAccess = {
  /** On the Runner's loopback. */
  readonly url: string
  readonly port: number
  /** A token for `grant`'s attempt, revoked with its jobs canceled when the scope closes. */
  readonly grant: (grant: VerificationQueueGrant) => Effect.Effect<string, never, Scope.Scope>
  /** Serves the queue on the Unix socket `path` too, while the scope lasts. */
  readonly serveSocket: (path: string) => Effect.Effect<void, LocalVerificationQueueError, Scope.Scope>
}

export type LocalVerificationQueueServer = VerificationQueueAccess & {
  /** The Runner's own token, which sees every job; never handed to a Step. */
  readonly token: string
  readonly queue: LocalVerificationQueue
}

const queueUnavailable = (reason: string) =>
  new LocalVerificationQueueError({ message: `Failed to start local verification queue: ${reason}` })

const startFailure = (error: Error | string) => queueUnavailable(error instanceof Error ? error.message : error)

/**
 * Starts the Runner's local HTTP verification queue on `127.0.0.1` (ephemeral port). The Runner's random token sees
 * every job; each StepAttempt gets a token of its own from `grant`.
 */
export const startLocalVerificationQueueServer = (options: {
  readonly permits: ComputePermits
  readonly scope: Scope.Scope
  readonly execute: (
    request: LocalVerificationRunRequest
  ) => Effect.Effect<LocalVerificationRunOutcome, { readonly message: string }>
  readonly maxRetainedJobs?: number
  readonly holdsComputeSlot?: (attemptId: string) => boolean
  readonly pausedReason?: () => string | undefined
}): Effect.Effect<LocalVerificationQueueServer, LocalVerificationQueueError, Scope.Scope> =>
  Effect.gen(function* () {
    const queue = makeLocalVerificationQueue(options)
    const token = SecureRandom.uuidV4Unsafe()
    const grants = new Map<string, VerificationQueueGrant>()
    const services = yield* Effect.context<never>()
    const run = Effect.runPromiseWith(services)

    const identify = (authorization: string | null): Caller | undefined => {
      const bearer = authorization?.startsWith('Bearer ') === true ? authorization.slice('Bearer '.length) : undefined

      if (bearer === undefined) return undefined

      if (bearer === token) return { owner: undefined }
      const grant = grants.get(bearer)

      return grant === undefined ? undefined : { owner: bearer, grant }
    }

    const fetch = (request: Request) => run(routeRequest(queue, identify, request))

    const server = yield* Effect.acquireRelease(
      Effect.try({
        try: () => Bun.serve({ hostname: '127.0.0.1', port: 0, fetch }),
        catch: error => startFailure(error instanceof Error ? error : String(error))
      }),
      started => Effect.sync(() => void started.stop(true))
    )

    const port = server.port ?? 0

    return {
      url: `http://127.0.0.1:${port}`,
      port,
      token,
      queue,
      grant: grant =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const granted = SecureRandom.uuidV4Unsafe()

            grants.set(granted, grant)

            return granted
          }),
          granted =>
            Effect.andThen(
              Effect.sync(() => grants.delete(granted)),
              queue.cancelOwnedBy(granted)
            )
        ),
      serveSocket: path =>
        Effect.asVoid(
          Effect.acquireRelease(
            Effect.try({
              try: () => {
                const served = Bun.serve({ unix: path, fetch })

                // Restrict to owner read/write so other local users cannot connect to the Runner's queue socket.
                chmodSync(path, 0o600)

                return served
              },
              catch: error => startFailure(error instanceof Error ? error : String(error))
            }),
            served => Effect.sync(() => void served.stop(true))
          )
        )
    }
  })

/** How a Step reaches the queue: a Unix socket from a container, or an HTTP proxy from srt. */
export type VerificationQueueTransport = { readonly socket?: string; readonly proxy?: string }

/** `fetch` through the HTTP proxy `proxy`, which Bun's own fetch skips for a loopback host that srt lists in NO_PROXY. */
const fetchThroughProxy = (proxy: string) => (input: string | URL | Request, init?: RequestInit) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const request = input instanceof Request ? input : new Request(input.toString(), init)
      const via = new URL(proxy)
      const body = Buffer.from(yield* Effect.promise(() => request.arrayBuffer()))
      const credentials = `${decodeURIComponent(via.username)}:${decodeURIComponent(via.password)}`

      const headers = {
        ...Object.fromEntries(request.headers),
        host: new URL(request.url).host,
        ...(body.length === 0 ? undefined : { 'content-length': String(body.length) }),
        ...(via.username === '' ? undefined : { 'proxy-authorization': `Basic ${btoa(credentials)}` })
      }

      return yield* Effect.callback<Response, Error>(resume => {
        const sent = httpRequest(
          {
            host: via.hostname,
            port: via.port,
            method: request.method,
            path: request.url,
            headers,
            signal: request.signal
          },
          response => {
            const chunks: Buffer[] = []

            response.on('data', (chunk: Buffer) => chunks.push(chunk))
            response.on('error', error => resume(Effect.fail(error)))
            response.on('end', () =>
              resume(Effect.succeed(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 502 })))
            )
          }
        )

        sent.on('error', error => resume(Effect.fail(error)))
        sent.end(body)
      })
    })
  )

/** HTTP client used by `kitman verify` inside a Runner Step to talk to the Runner's local verification queue. */
export const localVerificationQueueClient = (
  url: string,
  token: string,
  transport: VerificationQueueTransport = {}
) => {
  const requestInit: BunFetchRequestInit = transport.socket === undefined ? {} : { unix: transport.socket }
  const fetch = transport.proxy === undefined ? globalThis.fetch : fetchThroughProxy(transport.proxy)

  const base = url.replace(/\/+$/u, '')

  const send = (request: HttpClientRequest.HttpClientRequest) =>
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const authorized = HttpClientRequest.setHeader(request, 'authorization', `Bearer ${token}`)

      const response = yield* client.execute(authorized).pipe(
        Effect.mapError(
          error =>
            new LocalVerificationQueueError({
              message: `Could not reach Runner verification queue: ${error.message}`
            })
        )
      )

      const text = yield* response.text.pipe(
        Effect.mapError(
          error =>
            new LocalVerificationQueueError({
              message: `Could not read Runner verification queue response: ${error.message}`
            })
        )
      )

      const json = Option.getOrUndefined(decodeJsonStringOption(text))

      if (response.status < 200 || response.status >= 300) {
        const parsedError = json === undefined ? Option.none() : decodeErrorBody(json)

        return yield* new LocalVerificationQueueError({
          message: Option.isSome(parsedError)
            ? parsedError.value.error
            : `Verification queue request failed with status ${response.status}`,
          status: response.status
        })
      }

      const snapshot = json === undefined ? Option.none() : decodeJobSnapshot(json)

      if (Option.isNone(snapshot))
        return yield* new LocalVerificationQueueError({ message: 'Invalid response from Runner verification queue' })

      return snapshot.value
    }).pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, requestInit),
      // SAFETY: FetchHttpClient only calls its fetch, never Bun's `preconnect` on it.
      Effect.provideService(FetchHttpClient.Fetch, fetch as typeof globalThis.fetch)
    )

  return {
    submit: (input: LocalVerificationSubmitInput) =>
      send(HttpClientRequest.post(`${base}/jobs`).pipe(HttpClientRequest.bodyJsonUnsafe(input))),
    status: (jobId: string, offset?: number) => {
      const query = offset === undefined ? '' : `?offset=${offset}`

      return send(HttpClientRequest.get(`${base}/jobs/${encodeURIComponent(jobId)}${query}`))
    },
    wait: (jobId: string, options?: { readonly timeoutMs?: number; readonly offset?: number }) => {
      const params = new URLSearchParams()

      if (options?.timeoutMs !== undefined) params.set('timeoutMs', String(options.timeoutMs))

      if (options?.offset !== undefined) params.set('offset', String(options.offset))
      const query = params.toString()

      return send(
        HttpClientRequest.get(`${base}/jobs/${encodeURIComponent(jobId)}/wait${query === '' ? '' : `?${query}`}`)
      )
    },
    cancel: (jobId: string) => send(HttpClientRequest.post(`${base}/jobs/${encodeURIComponent(jobId)}/cancel`))
  }
}
