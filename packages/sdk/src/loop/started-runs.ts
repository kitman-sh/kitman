import { DeployedByRelease } from '@kitman/core/deploy'
import { RunStatuses } from '@kitman/core/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import {
  ChildSettled,
  type ScriptedSettlement,
  SteerText,
  type StartedInTest,
  testParentRunId,
  testRunEvents,
  type TestRunEvents
} from './child-runs'
import { defineStep } from './host-step'
import { type LoopById, StepFailed, toJson, type TypedLoop } from './steps'

export const StartRunRequest = Schema.Struct({
  loop: Schema.String,
  input: Schema.Json,
  /** The Loop is named by its id alone; Kitman checks the Input against its Input schema either way. */
  byId: Schema.optionalKey(Schema.Boolean),
  purpose: Schema.optionalKey(Schema.String),
  idempotencyKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  taskId: Schema.optionalKey(Schema.String),
  teamId: Schema.optionalKey(Schema.String),
  missionId: Schema.optionalKey(Schema.String),
  visionId: Schema.optionalKey(Schema.String),
  defaultRepository: Schema.optionalKey(Schema.Boolean),
  steer: Schema.optionalKey(SteerText)
})

/** The Run started, or found by its idempotency key, and the Run that started it, which its `run.settled` is correlated by. */
export const StartedRun = Schema.Struct({
  runId: Schema.String,
  status: Schema.Literals(RunStatuses),
  startedByRunId: Schema.optionalKey(Schema.String)
})

export type StartedRun = typeof StartedRun.Type

/** What a Release Run, or the Release it continued, published; `runId` names the Run that did. */
export const PublishedByRun = Schema.Struct({
  runId: Schema.String,
  tag: Schema.String,
  revision: Schema.optionalKey(Schema.String),
  previousTag: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String)
})

/** A Run as `runResult` reads it: its Output or failure once it settled. */
export const RunResult = Schema.Struct({
  runId: Schema.String,
  loop: Schema.String,
  status: Schema.Literals(RunStatuses),
  parentRunId: Schema.optionalKey(Schema.String),
  startedByRunId: Schema.optionalKey(Schema.String),
  taskId: Schema.optionalKey(Schema.String),
  teamId: Schema.optionalKey(Schema.String),
  /** The Input it was started with. */
  input: Schema.optionalKey(Schema.Json),
  /** The repository it works in, also when its Input names none. */
  repoBindingId: Schema.optionalKey(Schema.String),
  /** For a Release Run, however it ended. */
  published: Schema.optionalKey(PublishedByRun),
  /** It published, in a Team the Delivery Owner may not see. */
  publishedHidden: Schema.optionalKey(Schema.Literal(true)),
  /** For a failed Release Run: the later Release that contains its merge revision and deployed to the same target. */
  deployedBy: Schema.optionalKey(DeployedByRelease),
  output: ChildSettled.fields.output,
  outputTooLarge: ChildSettled.fields.outputTooLarge,
  failure: ChildSettled.fields.failure,
  /**
   * For the calling Run's own Child Run: the Event sequence up to which it had dealt with what it read, so a new one
   * started `after` it misses none. Left out when it read none.
   */
  handledThrough: Schema.optionalKey(Schema.Int),
  /** For the calling Run's own Child Run: the version a new one would run, when that is not the one it ran. */
  newerVersion: Schema.optionalKey(Schema.String)
})

export type RunResult = typeof RunResult.Type

const testStartedPrefix = 'test-started/'

const keySuffix = (idempotencyKey: string) => `/key:${encodeURIComponent(idempotencyKey)}`

/** A test Run's id names its Loop, then the Step that started it or its encoded idempotency key. */
const testStartedId = (request: typeof StartRunRequest.Type, step: string) =>
  `${testStartedPrefix}${request.loop}${request.idempotencyKey === undefined ? `/${step}` : keySuffix(request.idempotencyKey)}`

const loopOfTestStarted = (runId: string) =>
  runId.startsWith(testStartedPrefix) ? runId.slice(testStartedPrefix.length, runId.lastIndexOf('/')) : undefined

const isJournaledStart = Schema.is(Schema.TaggedStruct('Success', { value: StartedRun }))

/** The Runs a replayed test Run started, so the doubles find them as Kitman would. */
export const startedRunsOfJournal = (activities: { readonly [key: string]: Schema.Json }) => {
  const started = new Map<string, StartedInTest>()

  for (const [key, recorded] of Object.entries(activities)) {
    const step = /^start_run\/(.+)\/\d+$/.exec(key)?.[1]
    const runId = isJournaledStart(recorded) ? recorded.value.runId : undefined
    const loop = runId === undefined ? undefined : loopOfTestStarted(runId)

    if (step !== undefined && runId !== undefined && isJournaledStart(recorded))
      started.set(runId, { runId, loop: loop ?? 'unknown', step, status: recorded.value.status })
  }

  return started
}

/** Records a Run a test scripted `startRun` to start or find, as the double records one it starts. */
export const recordScriptedStart = (
  test: TestRunEvents,
  step: string,
  request: typeof StartRunRequest.Type,
  result: StartedRun
) => {
  if (test.started.has(result.runId)) return

  test.started.set(result.runId, { runId: result.runId, loop: request.loop, step, status: result.status, request })
}

export const StartRunStep = defineStep({
  id: 'startRun',
  kind: 'start_run',
  capability: 'call',
  request: StartRunRequest,
  result: StartedRun,
  doubleEachRun: shared => (request, step) =>
    Effect.sync(() => {
      const test = shared(testRunEvents)
      const suffix = request.idempotencyKey === undefined ? undefined : keySuffix(request.idempotencyKey)

      const known =
        suffix === undefined
          ? test.started.get(testStartedId(request, step))
          : [...test.started.values()].find(started => started.runId.endsWith(suffix))

      if (known !== undefined) return { runId: known.runId, status: known.status, startedByRunId: testParentRunId }

      const runId = testStartedId(request, step)

      test.started.set(runId, { runId, loop: request.loop, step, status: 'running', request })

      return { runId, status: 'running' as const, startedByRunId: testParentRunId }
    })
})

const settledFieldsOf = (settlement: ScriptedSettlement) => ({
  ...(settlement.output === undefined ? undefined : { output: settlement.output }),
  ...(settlement.outputTooLarge === true ? { outputTooLarge: true } : undefined),
  ...(settlement.failure === undefined ? undefined : { failure: settlement.failure }),
  ...(settlement.handledThrough === undefined ? undefined : { handledThrough: settlement.handledThrough }),
  ...(settlement.newerVersion === undefined ? undefined : { newerVersion: settlement.newerVersion })
})

export const RunResultStep = defineStep({
  id: 'runResult',
  kind: 'run_result',
  capability: undefined,
  request: Schema.Struct({ runId: Schema.String }),
  result: RunResult,
  doubleEachRun: shared => (request, step) =>
    Effect.gen(function* () {
      const test = shared(testRunEvents)
      const child = test.children.get(request.runId)

      if (child !== undefined) {
        const settlement = child.step === undefined ? undefined : test.settlements[child.step]

        return {
          runId: child.runId,
          loop: child.loop,
          status: child.status,
          parentRunId: testParentRunId,
          ...(settlement === undefined || settlement.status !== child.status ? undefined : settledFieldsOf(settlement))
        }
      }

      const started = test.started.get(request.runId)

      if (started === undefined)
        return yield* new StepFailed({ step, code: 'not_found', reason: `Run ${request.runId} not found` })

      return {
        runId: started.runId,
        loop: started.loop,
        status: started.status,
        startedByRunId: testParentRunId,
        ...(started.settlement === undefined ? undefined : settledFieldsOf(started.settlement))
      }
    })
})

export const RunArtifactRequest = Schema.Struct({ runId: Schema.String, kind: Schema.String })

/** The newest artifact of a kind another Run kept; none when it kept none of it. */
export const RunArtifactRead = Schema.Struct({
  artifact: Schema.optionalKey(
    Schema.Struct({
      artifactId: Schema.String,
      title: Schema.String,
      text: Schema.String,
      data: Schema.optionalKey(Schema.Json)
    })
  )
})

export type RunArtifactRead = typeof RunArtifactRead.Type

export const RunArtifactStep = defineStep({
  id: 'runArtifact',
  kind: 'run_artifact',
  capability: undefined,
  request: RunArtifactRequest,
  result: RunArtifactRead,
  double: () => Effect.succeed({})
})

export type StartRunOptions = {
  /** Why the Run is started, such as `pm:retry`. */
  readonly purpose?: string
  /** A start with a key any Run of the same Delivery Owner used before returns that Run instead of starting one. */
  readonly idempotencyKey?: string
  /** The Task the Run is for. */
  readonly taskId?: string
  /** The Team a Run with no Task is in, whose privacy it takes, as when it takes on another Run's work; this Run's when left out. */
  readonly teamId?: string
  /** The Mission or Vision a Run with no Task works for. */
  readonly scope?: { readonly missionId: string } | { readonly visionId: string }
  /** Refuses the start with `repo_binding_not_found` unless its Team has an active default repository. */
  readonly defaultRepository?: boolean
  /** What the Run's first agent Step reads as a steer; a Run found by `idempotencyKey` gets none. */
  readonly steer?: string
}

/**
 * Starts a top-level Run of `loop` with this Run's Delivery Owner, recording this Run as its starter, and returns its
 * id at once; a replay returns the same id and starts nothing. Read its terminal transition as a `run.settled` Event
 * with `nextEvents`, correlated by `startedByRunId` (this Run's id) or by `runId`, and its result with `runResult`.
 */
export function startRun<In, Out>(
  name: string,
  loop: TypedLoop<In, Out>,
  input: In,
  options?: StartRunOptions
): ReturnType<typeof StartRunStep.step>
export function startRun(
  name: string,
  loop: LoopById,
  input: Schema.Json,
  options?: StartRunOptions
): ReturnType<typeof StartRunStep.step>
export function startRun<In, Out>(
  name: string,
  loop: TypedLoop<In, Out> | LoopById,
  input: In | Schema.Json,
  options?: StartRunOptions
) {
  return Effect.gen(function* () {
    const byId = !('input' in loop && 'output' in loop)

    const json = byId
      ? yield* Schema.decodeUnknownEffect(Schema.Json)(input).pipe(
          Effect.mapError(error => new StepFailed({ step: name, reason: error.message }))
        )
      : // SAFETY: the first overload pairs a typed Loop with its own Input.
        yield* toJson(name, loop.input, input as In)

    return yield* StartRunStep.step(name, {
      loop: loop.id,
      input: json,
      ...(byId ? { byId: true } : undefined),
      ...(options?.purpose === undefined ? undefined : { purpose: options.purpose }),
      ...(options?.idempotencyKey === undefined ? undefined : { idempotencyKey: options.idempotencyKey }),
      ...(options?.taskId === undefined ? undefined : { taskId: options.taskId }),
      ...(options?.teamId === undefined ? undefined : { teamId: options.teamId }),
      ...(options?.defaultRepository === undefined ? undefined : { defaultRepository: options.defaultRepository }),
      ...(options?.steer === undefined ? undefined : { steer: options.steer }),
      ...options?.scope
    })
  })
}

/** A Run this Run's Delivery Owner may read: its status, and its Output or failure once it settled. */
export const runResult = (name: string, runId: string) => RunResultStep.step(name, { runId })

/**
 * The newest artifact of `kind` that a Run kept, for a Run that goes on from its work. The Delivery Owner, and
 * everyone who may read this Run, must be able to read that Run.
 */
export const runArtifact = (name: string, of: typeof RunArtifactRequest.Type) => RunArtifactStep.step(name, of)
