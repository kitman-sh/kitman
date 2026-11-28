import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Record from 'effect/Record'
import * as Schema from 'effect/Schema'
import { DurableDeferred, Workflow, WorkflowEngine } from 'effect/workflow'
import {
  ArtifactActivity,
  ChangeRequestActivity,
  CommentActivity,
  AlertTaskActivity,
  CreateTasksActivity,
  FileActivity,
  IntegrationBranchActivity,
  MergeChangeRequestActivity,
  NoteActivity,
  ProjectActivityActivity,
  DraftUpdateActivity,
  ProposeActivity,
  ReleaseActivity,
  TranscriptsActivity,
  ChangeRequestReadActivity,
  WriteBackActivity
} from './activities'
import { capabilitiesOf, type LoopCapability, type LoopDefinition } from './define'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { MeasureEvidence } from '@kitman/core/work-unit'
import type { VerifyResult } from './evidence'
import { claimDeferred, letGoDeferred, type ClaimResult } from './claims'
import { measureDeferred } from './measure'
import { resolveDeferred } from './resolve'
import { type DeployOutcome, deployDeferred } from './deploy'
import {
  agentDeferredNamed,
  answerDeferred,
  childDeferred,
  ChildFailed,
  eventDeferred,
  InputInvalid,
  LoopHost,
  LoopRun,
  StepFailed,
  verifyDeferred,
  WaitTimedOut,
  type DeployLaunch,
  type EventWaitLaunch,
  type QuestionLaunch,
  type LoopEvent,
  type StepRecord,
  type VerificationLaunch
} from './steps'

/** Activity and deferred results, encoded as JSON; replaying from it runs no Activity again. */
export const LoopJournal = Schema.Struct({
  activities: Schema.Record(Schema.String, Schema.Json),
  deferreds: Schema.Record(Schema.String, Schema.Json)
})

export type LoopJournal = typeof LoopJournal.Type

export class ScriptedFailure extends Data.TaggedClass('ScriptedFailure')<{ readonly reason: string }> {}

/** Scripts a failed agent Step or Child Run. */
export const scriptedFailure = (reason: string) => new ScriptedFailure({ reason })

type Scripted = Schema.Json | ScriptedFailure

export type HostActivities = {
  readonly changeRequest: ChangeRequestActivity['Service']
  readonly writeBack: WriteBackActivity['Service']
  readonly artifact: ArtifactActivity['Service']
  readonly file: FileActivity['Service']
  readonly note: NoteActivity['Service']
  readonly comment: CommentActivity['Service']
  readonly createTasks: CreateTasksActivity['Service']
  readonly alertTask: AlertTaskActivity['Service']
  readonly integrationBranch: IntegrationBranchActivity['Service']
  readonly mergeChangeRequest: MergeChangeRequestActivity['Service']
  readonly release: ReleaseActivity['Service']
  readonly transcripts: TranscriptsActivity['Service']
  readonly changeRequestRead: ChangeRequestReadActivity['Service']
  readonly propose: ProposeActivity['Service']
  readonly projectActivity: ProjectActivityActivity['Service']
  readonly draftUpdate: DraftUpdateActivity['Service']
}

export type TestLoopScript = {
  /** The Loop Input as JSON, as a Run receives it. */
  readonly input: Schema.Json
  /** Outputs by Step name; a Step left out fails. */
  readonly outputs?: { readonly [step: string]: Scripted }
  readonly answers?: { readonly [step: string]: string }
  /** Runs as a full-auto Team's Run: an unscripted Question with a full-auto answer takes it. */
  readonly fullAuto?: boolean
  /**
   * Runs as a Run a person started: an unscripted Question takes only its `auto` answer, and otherwise waits for them,
   * which fails its Step here since no time passes. Unattended by default.
   */
  readonly attended?: boolean
  readonly children?: { readonly [step: string]: Scripted }
  /** Child Runs Kitman refuses to start, by Step name, with why, as it refuses one on a branch another Run works. */
  readonly refusedChildren?: { readonly [step: string]: string | { readonly code: string; readonly reason: string } }
  /** Events by Step name; a waitFor left out times out. */
  readonly events?: { readonly [step: string]: LoopEvent }
  /** Verification results by Step name; a verify left out passes with the suggested and extra checks it was given, if any. */
  readonly verifications?: { readonly [step: string]: VerifyResult | ScriptedFailure }
  /** Samples by `measure` Step name; a measure left out measures base and head the same. */
  readonly measurements?: { readonly [step: string]: MeasureEvidence | ScriptedFailure }
  /**
   * The commit each revision a `resolveRevisions` Step resolves names, by revision; `null` names none. A revision left
   * out names itself when it is a full SHA, and otherwise a commit made up from its name.
   */
  readonly commits?: { readonly [revision: string]: string | null }
  /** What each `runDeploy` Step's deploy script did; one left out finds no `.kitman/deploy`. */
  readonly deploys?: { readonly [step: string]: DeployOutcome | ScriptedFailure }
  /** What each `claim` Step came to; a claim left out is granted. */
  readonly claims?: { readonly [step: string]: ClaimResult }
  /**
   * Settles each claim and let go itself, as a queue that several test Runs share does: what it gives a claim wins over
   * `claims`, and a claim waits for as long as it takes.
   */
  readonly claimed?: (request: {
    readonly step: string
    readonly resource: string
    readonly action: 'claim' | 'take_over' | 'let_go'
  }) => Effect.Effect<ClaimResult | undefined>
  /** What the control plane grants; the declared capabilities by default. */
  readonly grant?: readonly LoopCapability[]
  /** Replaces the default host Activities method by method; a method left out keeps its default. */
  readonly activities?: { readonly [K in keyof HostActivities]?: Partial<HostActivities[K]> }
  readonly journal?: LoopJournal
  /** Secret values the program reads with `Config`; none by default. */
  readonly secrets?: { readonly [name: string]: string }
}

/** A check run twice, once from the journal: a Loop's `checks`, or a stored Loop module's `checks` export. */
export type LoopCheck = { readonly name: string; readonly script: TestLoopScript }

export type TestLoopResult<Out, E> = {
  readonly result: Exit.Exit<Out, E | InputInvalid>
  readonly steps: readonly StepRecord[]
  readonly journal: LoopJournal
  /** Activities that ran rather than replayed from the journal. */
  readonly activities: readonly string[]
  readonly agentLaunches: readonly AgentLaunchRecord[]
  /** Child Runs admitted, with their Input as JSON, in admission order. */
  readonly childLaunches: readonly ChildLaunchRecord[]
  /** Every `waitFor` started, in order. */
  readonly waits: readonly WaitRecord[]
  /** Every `verify` started, in order. */
  readonly verifyLaunches: readonly VerifyRecord[]
  /** Every `runDeploy` started, in order. */
  readonly deployLaunches: readonly DeployRecord[]
  /** Every Question put, in order. */
  readonly questions: readonly QuestionRecord[]
  /** Every Question answered, in order, with what full auto relied on when it took the answer. */
  readonly answers: readonly AnswerRecord[]
}

type AnswerRecord = {
  readonly step: string
  readonly value: string
  readonly byAuto?: true
  readonly evidence?: QuestionLaunch['evidence']
}

type WaitRecord = Pick<EventWaitLaunch, 'step' | 'event' | 'filter' | 'since' | 'or' | 'timeoutMillis'>

type VerifyRecord = Pick<VerificationLaunch, 'step' | 'revision' | 'checks' | 'extra' | 'rerunFailed'>

type DeployRecord = { readonly step: string } & DeployLaunch

type QuestionRecord = { readonly step: string; readonly prompt: string }

type AgentLaunchRecord = {
  readonly step: string
  readonly agent: string
  readonly prompt: string
  /** The JSON Schema of the Output the Step's brief asks for. */
  readonly output: Schema.Json
  readonly skill?: string
  readonly secrets?: readonly string[]
  readonly mergeTarget?: string
}

type ChildLaunchRecord = {
  readonly step: string
  readonly loop: string
  readonly input: Schema.Json
  readonly constraints?: readonly string[]
}

const defaultActivities: HostActivities = {
  changeRequest: {
    run: () => Effect.succeed({ id: 'change-request-1', number: '1', url: 'test://change-requests/1' })
  },
  writeBack: { run: () => Effect.void },
  artifact: { run: request => Effect.succeed({ artifactId: request.title }) },
  file: { run: (_request, step) => Effect.succeed({ id: `file-${step}` }) },
  note: { run: () => Effect.void },
  comment: { run: () => Effect.void },
  createTasks: {
    run: request =>
      Effect.succeed({ tasks: request.tickets.map(ticket => ({ key: ticket.key, taskId: `task-${ticket.key}` })) })
  },
  alertTask: { run: () => Effect.succeed({ taskId: 'task-alert', created: true }) },
  integrationBranch: {
    run: request =>
      Effect.succeed({
        repoBindingId: request.repoBindingId ?? 'repo',
        branch: 'kitman/run/integration',
        revision: 'integration-head'
      })
  },
  mergeChangeRequest: {
    run: request => Effect.succeed({ status: 'merged', revision: `merged-${request.changeRequestId}` }),
    close: () => Effect.succeed({ closed: true }),
    rerun: () => Effect.succeed({ head: 'head', pipelines: 1 }),
    report: () => Effect.succeed({ head: 'head', status: 'success' }),
    approve: request => Effect.succeed({ approved: true, reviewId: `review-${request.changeRequestId}` })
  },
  release: {
    run: request =>
      Effect.succeed({
        tag: request.tag,
        revision: request.revision ?? 'base-head',
        url: `test://releases/${request.tag}`
      })
  },
  transcripts: { run: () => Effect.succeed({ runs: [] }) },
  changeRequestRead: {
    pipeline: () =>
      Effect.succeed({
        head: 'head',
        status: 'success',
        source: 'forge',
        jobs: [],
        sourceBranch: 'change',
        targetBranch: 'main'
      }),
    reviewThreads: () => Effect.succeed({ threads: [] }),
    opened: () => Effect.succeed({ changeRequests: [] }),
    own: () => Effect.succeed({ changeRequests: [] })
  },
  propose: { run: (request, step) => Effect.succeed({ kind: request.kind, id: `${request.kind}-${step}` }) },
  projectActivity: {
    run: request =>
      Effect.succeed({ project: { id: request.projectId, name: request.projectId }, runs: [], taskChanges: [] })
  },
  draftUpdate: { run: (_, step) => Effect.succeed({ id: `draft-${step}` }) }
}

type Journal = { activities: { [key: string]: Schema.Json }; deferreds: { [key: string]: Schema.Json } }

/** Runs a journal codec. Workflow exit schemas are built from JSON codecs, which need no services. */
const withoutServices = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  // SAFETY: see above.
  Effect.orDie(Effect.provide(effect, Context.empty() as Context.Context<R>))

/** A deferred's exit schema, typed by its success and error schemas. */
const deferredExit = <Success extends Schema.Constraint, Error extends Schema.Constraint>(
  deferred: DurableDeferred.DurableDeferred<Success, Error>
) =>
  Schema.Exit(
    Schema.toCodecJson(deferred.successSchema),
    Schema.toCodecJson(deferred.errorSchema),
    Schema.toCodecJson(Schema.Defect())
  )

/** Effect's engine, reading and recording Activity and deferred results through `journal`. */
const journaled = (
  engine: WorkflowEngine.WorkflowEngine['Service'],
  journal: Journal,
  ran: string[]
): WorkflowEngine.WorkflowEngine['Service'] => ({
  ...engine,
  activityExecute: (activity, attempt) =>
    Effect.gen(function* () {
      const key = `${activity.name}/${attempt}`
      const recorded = journal.activities[key]

      if (recorded !== undefined)
        return new Workflow.Complete({
          exit: yield* withoutServices(Schema.decodeEffect(Schema.toCodecJson(activity.exitSchema))(recorded))
        })

      const result = yield* engine.activityExecute(activity, attempt)

      if (result instanceof Workflow.Complete) {
        ran.push(activity.name)
        journal.activities[key] = yield* withoutServices(
          Schema.encodeEffect(Schema.toCodecJson(activity.exitSchema))(result.exit)
        )
      }

      return result
    }),
  deferredResult: <Success extends Schema.Constraint, Error extends Schema.Constraint>(
    deferred: DurableDeferred.DurableDeferred<Success, Error>
  ) =>
    Effect.gen(function* () {
      const recorded = journal.deferreds[deferred.name]

      if (recorded !== undefined)
        return Option.some(
          yield* withoutServices(Schema.decodeEffect(Schema.toCodecJson(deferredExit(deferred)))(recorded))
        )

      const result = yield* engine.deferredResult(deferred)

      if (Option.isSome(result))
        journal.deferreds[deferred.name] = yield* withoutServices(
          Schema.encodeEffect(Schema.toCodecJson(deferredExit(deferred)))(result.value)
        )

      return result
    })
})

const scriptedExit = <E>(scripted: Scripted | undefined, failure: (reason: string) => E) =>
  scripted === undefined
    ? Exit.fail(failure('nothing was scripted for this Step'))
    : scripted instanceof ScriptedFailure
      ? Exit.fail(failure(scripted.reason))
      : Exit.succeed(scripted)

/** Resolves every launch at once from the script, as Kitman would once the work is done. */
const scriptedHost = (
  script: TestLoopScript,
  engine: WorkflowEngine.WorkflowEngine['Service'],
  agentLaunches: AgentLaunchRecord[],
  childLaunches: ChildLaunchRecord[],
  waits: WaitRecord[],
  verifyLaunches: VerifyRecord[],
  deployLaunches: DeployRecord[],
  questions: QuestionRecord[],
  answers: AnswerRecord[]
): LoopHost['Service'] => {
  const resolve = <Success extends Schema.Constraint, Error extends Schema.Constraint>(
    deferred: DurableDeferred.DurableDeferred<Success, Error>,
    token: DurableDeferred.Token,
    exit: Exit.Exit<Success['Type'], Error['Type']>
  ) =>
    DurableDeferred.done(deferred, { token, exit }).pipe(Effect.provideService(WorkflowEngine.WorkflowEngine, engine))

  return {
    startAgentWork: launch =>
      Effect.andThen(
        Effect.sync(() =>
          agentLaunches.push({
            step: launch.step,
            agent: launch.agent,
            prompt: launch.prompt,
            output: launch.output,
            ...(launch.skill === undefined ? undefined : { skill: launch.skill }),
            ...(launch.secrets === undefined ? undefined : { secrets: launch.secrets }),
            ...(launch.mergeTarget === undefined ? undefined : { mergeTarget: launch.mergeTarget })
          })
        ),
        resolve(
          agentDeferredNamed(launch.deferredName),
          launch.token,
          scriptedExit(script.outputs?.[launch.step], reason => new StepFailed({ step: launch.step, reason }))
        )
      ),
    putQuestion: launch => {
      // An unscripted Question takes its full-auto answer in a full-auto Team, else its default, as an unattended Run does.
      const attended = script.attended === true

      const auto =
        script.fullAuto === true ? (launch.auto ?? (attended ? undefined : launch.unattendedAuto)) : undefined

      const scripted = script.answers?.[launch.step]
      const answer = scripted ?? auto ?? (attended ? undefined : launch.default)

      if (answer !== undefined)
        answers.push({
          step: launch.step,
          value: answer,
          ...(scripted === undefined && auto !== undefined
            ? { byAuto: true, ...(launch.evidence === undefined ? undefined : { evidence: launch.evidence }) }
            : undefined)
        })

      return Effect.andThen(
        Effect.sync(() => questions.push({ step: launch.step, prompt: launch.prompt })),
        resolve(
          answerDeferred(launch.step),
          launch.token,
          answer === undefined
            ? Exit.fail(new StepFailed({ step: launch.step, reason: 'no answer was scripted' }))
            : Exit.succeed(answer)
        )
      )
    },
    admitChild: launch => {
      const refused = script.refusedChildren?.[launch.step]

      return refused !== undefined
        ? Effect.fail(
            new StepFailed(
              RuntimeType.isString(refused) ? { step: launch.step, reason: refused } : { step: launch.step, ...refused }
            )
          )
        : Effect.andThen(
            Effect.sync(() =>
              childLaunches.push({
                step: launch.step,
                loop: launch.loop,
                input: launch.input,
                ...(launch.constraints === undefined ? undefined : { constraints: launch.constraints })
              })
            ),
            resolve(
              childDeferred(launch.step),
              launch.token,
              scriptedExit(
                script.children?.[launch.step],
                reason => new ChildFailed({ step: launch.step, loop: launch.loop, reason })
              )
            )
          )
    },
    awaitEvent: launch => {
      const event = script.events?.[launch.step]

      waits.push({
        step: launch.step,
        event: launch.event,
        ...(launch.filter === undefined ? undefined : { filter: launch.filter }),
        ...(launch.since === undefined ? undefined : { since: launch.since }),
        ...(launch.or === undefined ? undefined : { or: launch.or }),
        timeoutMillis: launch.timeoutMillis
      })

      return resolve(
        eventDeferred(launch.step),
        launch.token,
        event === undefined
          ? Exit.fail(new WaitTimedOut({ step: launch.step, event: launch.event }))
          : Exit.succeed(event)
      )
    },
    claimResource: launch =>
      Effect.flatMap(
        script.claimed?.({ step: launch.step, resource: launch.resource, action: launch.action }) ?? Effect.undefined,
        settled =>
          launch.action === 'let_go'
            ? resolve(letGoDeferred(launch.step), launch.token, Exit.succeed(null))
            : resolve(
                claimDeferred(launch.step),
                launch.token,
                Exit.succeed(
                  settled ?? script.claims?.[launch.step] ?? { status: 'granted', resource: launch.resource }
                )
              )
      ),
    startVerification: launch => {
      const scripted = script.verifications?.[launch.step]

      if (launch.deploy !== undefined) {
        const deployed = script.deploys?.[launch.step]

        deployLaunches.push({ step: launch.step, ...launch.deploy })

        return resolve(
          deployDeferred(launch.step),
          launch.token,
          deployed instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: deployed.reason }))
            : Exit.succeed(deployed ?? { status: 'none', detail: 'The repository has no .kitman/deploy' })
        )
      }

      if (launch.resolve !== undefined) {
        const commits = launch.resolve.revisions.map(revision => {
          const scriptedCommit = script.commits?.[revision]

          return scriptedCommit === undefined ? madeUpCommit(revision) : scriptedCommit
        })

        const unnamed = launch.resolve.revisions.filter((_, index) => commits[index] === null)

        return resolve(
          resolveDeferred(launch.step),
          launch.token,
          unnamed.length > 0
            ? Exit.fail(new StepFailed({ step: launch.step, reason: `No commit named ${unnamed.join(', ')}` }))
            : Exit.succeed({ commits: commits.filter(commit => commit !== null) })
        )
      }

      if (launch.measure === undefined)
        verifyLaunches.push({
          step: launch.step,
          ...(launch.revision === undefined ? undefined : { revision: launch.revision }),
          ...(launch.checks === undefined ? undefined : { checks: launch.checks }),
          ...(launch.extra === undefined ? undefined : { extra: launch.extra }),
          ...(launch.rerunFailed === undefined ? undefined : { rerunFailed: launch.rerunFailed })
        })

      if (launch.measure !== undefined) {
        const measured = script.measurements?.[launch.step]

        // Unscripted, both sides measure the same, so a gain never comes for free.
        const flat = Array.from({ length: launch.measure.samples }, () =>
          Object.fromEntries(launch.measure?.plan.metrics.map(metric => [metric.name, 100]) ?? [])
        )

        return resolve(
          measureDeferred(launch.step),
          launch.token,
          measured instanceof ScriptedFailure
            ? Exit.fail(new StepFailed({ step: launch.step, reason: measured.reason }))
            : Exit.succeed(
                measured ?? { base: flat, head: flat, ...(launch.measure.calibrate ? { baseAgain: flat } : undefined) }
              )
        )
      }

      return resolve(
        verifyDeferred(launch.step),
        launch.token,
        scripted instanceof ScriptedFailure
          ? Exit.fail(new StepFailed({ step: launch.step, reason: scripted.reason }))
          : Exit.succeed(
              scripted ?? {
                revision: launch.revision ?? 'head',
                tree: launch.revision ?? 'head',
                passed: true,
                // Unscripted, the agent's suggested and extra checks pass, as on a repository with none approved.
                checks: [...(launch.suggested ?? []), ...(launch.extra ?? [])].map(check => ({
                  name: check.name,
                  command: check.command,
                  status: 'passed' as const,
                  preExisting: false,
                  durationMs: 0,
                  evidenceId: `suggested-${check.name}`,
                  suggested: true
                }))
              }
            )
      )
    }
  }
}

const fullSha = /^[0-9a-f]{40}$/u

/** A revision's own SHA, or a stable one made up from its name. */
const madeUpCommit = (revision: string) => {
  if (fullSha.test(revision)) return revision

  const word = (seed: number) => {
    let hash = seed

    for (const char of revision) hash = Math.imul(hash ^ char.charCodeAt(0), 16_777_619) >>> 0

    return hash.toString(16).padStart(8, '0')
  }

  return [0x81_1c_9d_c5, 0x01_00_01_93, 0x5b_d1_e9_95, 0x27_d4_eb_2f, 0x16_56_67_b1].map(word).join('')
}

/** The workflow a Loop's program runs as; a Run is one execution of it. */
export const loopWorkflow = <In, Out, E>(loop: LoopDefinition<In, Out, E>) =>
  Workflow.make(`kitman-loop/${loop.id}`, {
    payload: { input: Schema.Json },
    idempotencyKey: () => loop.id,
    success: loop.output,
    // A Run's failure is reported from the Runner, never decoded from the journal.
    error: Schema.declare((_error): _error is E | InputInvalid => true)
  })

export type LoopRuntime = {
  readonly host: LoopHost['Service']
  readonly activities: HostActivities
  /** The declared capabilities the control plane granted. */
  readonly granted: ReadonlySet<LoopCapability>
  readonly onRun?: (run: LoopRun['Service']) => void
}

/** Decodes the Loop Input and runs the program with what Kitman lends it; the engine comes from the caller. */
export const executeLoop =
  <In, Out, E>(loop: LoopDefinition<In, Out, E>, runtime: LoopRuntime) =>
  ({ input }: { readonly input: Schema.Json }) =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeEffect(Schema.toCodecJson(loop.input))(input).pipe(
        Effect.mapError(error => new InputInvalid({ loop: loop.id, message: error.message }))
      )

      const run = LoopRun.of({
        loop: loop.id,
        agents: loop.agents,
        granted: runtime.granted,
        secrets: new Set(loop.secrets),
        names: new Set(),
        steps: []
      })

      runtime.onRun?.(run)

      return yield* loop
        .run(decoded)
        .pipe(
          Effect.provideService(LoopRun, run),
          Effect.provideService(LoopHost, runtime.host),
          Effect.provideService(ChangeRequestActivity, runtime.activities.changeRequest),
          Effect.provideService(WriteBackActivity, runtime.activities.writeBack),
          Effect.provideService(ArtifactActivity, runtime.activities.artifact),
          Effect.provideService(FileActivity, runtime.activities.file),
          Effect.provideService(NoteActivity, runtime.activities.note),
          Effect.provideService(CommentActivity, runtime.activities.comment),
          Effect.provideService(CreateTasksActivity, runtime.activities.createTasks),
          Effect.provideService(AlertTaskActivity, runtime.activities.alertTask),
          Effect.provideService(IntegrationBranchActivity, runtime.activities.integrationBranch),
          Effect.provideService(MergeChangeRequestActivity, runtime.activities.mergeChangeRequest),
          Effect.provideService(ReleaseActivity, runtime.activities.release),
          Effect.provideService(TranscriptsActivity, runtime.activities.transcripts),
          Effect.provideService(ChangeRequestReadActivity, runtime.activities.changeRequestRead),
          Effect.provideService(ProposeActivity, runtime.activities.propose),
          Effect.provideService(ProjectActivityActivity, runtime.activities.projectActivity),
          Effect.provideService(DraftUpdateActivity, runtime.activities.draftUpdate)
        )
    })

/**
 * Runs a Loop on Effect's in-memory workflow engine with scripted Outputs, answers, child results and Events.
 * Given a `journal`, it replays from it.
 */
export const testLoop = <In, Out, E>(
  loop: LoopDefinition<In, Out, E>,
  script: TestLoopScript
): Effect.Effect<TestLoopResult<Out, E>> => {
  const journal: Journal = {
    activities: { ...script.journal?.activities },
    deferreds: { ...script.journal?.deferreds }
  }

  const ran: string[] = []
  const agentLaunches: AgentLaunchRecord[] = []
  const childLaunches: ChildLaunchRecord[] = []
  const waits: WaitRecord[] = []
  const verifyLaunches: VerifyRecord[] = []
  const deployLaunches: DeployRecord[] = []
  const questions: QuestionRecord[] = []
  const answers: AnswerRecord[] = []

  let latestSteps: readonly StepRecord[] = []

  const declared = capabilitiesOf(loop)

  const granted = new Set((script.grant ?? declared).filter(capability => declared.includes(capability)))

  const overrides = script.activities ?? {}

  // SAFETY: each override replaces methods of the same service with the same signatures, so every value is still that key's service.
  const activities = Record.map(defaultActivities, (service, key) => ({
    ...service,
    ...overrides[key]
  })) as HostActivities

  const workflow = loopWorkflow(loop)

  const execute = (payload: { readonly input: Schema.Json }) =>
    Effect.gen(function* () {
      const engine = yield* WorkflowEngine.WorkflowEngine

      return yield* executeLoop(loop, {
        host: scriptedHost(
          script,
          engine,
          agentLaunches,
          childLaunches,
          waits,
          verifyLaunches,
          deployLaunches,
          questions,
          answers
        ),
        activities,
        granted,
        onRun: run => {
          latestSteps = run.steps
        }
      })(payload).pipe(Effect.provideService(WorkflowEngine.WorkflowEngine, journaled(engine, journal, ran)))
    })

  return Effect.gen(function* () {
    const result = yield* Effect.exit(
      workflow
        .execute({ input: script.input })
        .pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(script.secrets ?? {})))
    )

    return {
      result,
      steps: latestSteps,
      journal,
      activities: ran,
      agentLaunches,
      childLaunches,
      waits,
      verifyLaunches,
      deployLaunches,
      questions,
      answers
    }
  }).pipe(Effect.provide(workflow.toLayer(execute).pipe(Layer.provideMerge(WorkflowEngine.layerMemory))))
}
