import type { StepManifest } from '@kitman/core/kit-declarations'
import type { ResourceClass } from '@kitman/core/resource-class'
import { journalEntryBytes, journalEntryMaxBytes, journalSuccess } from '@kitman/core/run-journal'
import { runTicketResult, runTicketsPayload } from '@kitman/core/run-tickets'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type { Mutable } from 'effect/Types'
import { Activity, DurableDeferred, WorkflowEngine } from 'effect/workflow'
import { visiting } from './claims'
import { jsonSchemaOf, ManifestInvalid, type LoopServices } from './define'
import {
  ActivityNamed,
  CapabilityDenied,
  ChangeRequestClosed,
  ChildFailed,
  DuplicateStep,
  inResourceClass,
  LoopRun,
  namedActivity,
  noteInBranches,
  OutputInvalid,
  QuestionClosed,
  QuestionRefused,
  recordByName,
  scopedName,
  ScriptedToLose,
  StepFailed,
  StepScope,
  WaitTimedOut,
  type ScriptedVisit,
  type VisitRecord
} from './steps'
import { isUnfinished } from './unfinished'

export type { StepManifest }

/** The errors the Steps Kitman lends fail with, which a Step built of them may fail with too. */
export const StepError = Schema.Union([
  StepFailed,
  DuplicateStep,
  CapabilityDenied,
  OutputInvalid,
  QuestionClosed,
  QuestionRefused,
  WaitTimedOut,
  ChangeRequestClosed,
  ChildFailed
])

export type StepError = typeof StepError.Type

/** A Schema of a defined Step's payload, results or errors; it must need no services, so the journal can hold it. */
export type StepSchema = Schema.Top

type PayloadOf<Payload extends Schema.Struct.Fields | StepSchema> = Payload extends Schema.Struct.Fields
  ? Schema.Struct<Payload>
  : Payload

/** Runs a Step Schema's codec, which needs no services. */
const serviceFree = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  // SAFETY: see above; a Step Schema that needs a service is a defect, as a Loop schema that needs one is.
  Effect.provide(effect, Context.empty() as Context.Context<R>)

/** What a defined Step does, given its payload; the default is the Step's own `run`, and a Layer replaces it. */
export type StepRun<Payload, Success, Error> = (
  payload: Payload
) => Effect.Effect<Success, Error | StepError, LoopServices>

/** What the manifest reads of a defined Step, with where it was defined. */
export type StepDeclaration = {
  readonly name: string
  readonly payloadSchema: StepSchema
  readonly successSchema: StepSchema
  readonly errorSchema: StepSchema
  /** The file, line and column of its `step` call, when the runtime tells. */
  readonly definedAt: string | undefined
}

/** A Step built of Steps: called with its payload, it runs in the Run that calls it and ends in a result or an error. */
export interface DefinedStep<
  Name extends string,
  Payload extends StepSchema,
  Success extends StepSchema,
  Error extends StepSchema
> extends StepDeclaration {
  (payload: Payload['Type']): Effect.Effect<Success['Type'], Error['Type'] | StepError, LoopServices>
  readonly name: Name
  readonly payloadSchema: Payload
  readonly successSchema: Success
  readonly errorSchema: Error
  /** The `run` the Step takes, which `layer` replaces. */
  readonly run: Context.Reference<StepRun<Payload['Type'], Success['Type'], Error['Type']>>
  /** A Layer that replaces `run` wherever the Loop given it in `provide` calls the Step. */
  readonly layer: (run: StepRun<Payload['Type'], Success['Type'], Error['Type']>) => Layer.Layer<never>
  /** This result, as a `testLoop` script's outcome for a visit. */
  readonly succeeded: (result: Success['Type']) => ScriptedVisit
  /** This error, or one of the lent Steps' errors, as a `testLoop` script's outcome for a visit. */
  readonly failed: (error: Error['Type'] | StepError) => ScriptedVisit
}

const declared: StepDeclaration[] = []

/** Every Step defined in this program, in the order their modules defined them. */
export const definedSteps = (): readonly StepDeclaration[] => declared

const stackSite = /\(?((?:[a-z]+:\/\/)?[^\s()]+):(\d+):(\d+)\)?$/u

/** Where `step` was called from, read from the first frame above it. */
const callSite = (above: typeof step) => {
  const trace = new Error('defined here')

  Error.captureStackTrace(trace, above)
  const frame = trace.stack?.split('\n').find(line => line.trimStart().startsWith('at '))
  const site = frame === undefined ? undefined : stackSite.exec(frame.trim())

  return site === null || site === undefined ? undefined : `${site[1]}:${site[2]}:${site[3]}`
}

/** Whether the engine already names an Activity made inside a visit under that visit. */
const ActivitiesScoped = Context.Reference<boolean>('@kitman-sh/sdk/loop/ActivitiesScoped', {
  defaultValue: () => false
})

/** Prefixes of the deferreds Effect names after an author's name: `DurableClock.sleep`'s and `Activity.raceAll`'s. */
const authorDeferredPrefixes = ['DurableClock/', 'Activity/']

/** An author's clock or race deferred under the visit, as `DurableClock/green/nap`; one already under it is left. */
const scopedDeferredName = (scope: string, name: string) => {
  const prefix = authorDeferredPrefixes.find(candidate => name.startsWith(candidate))

  if (prefix === undefined || scope === '' || name.startsWith(`${prefix}${scope}/`)) return name

  return `${prefix}${scopedName(scope, name.slice(prefix.length))}`
}

/** `value` under another name; the engine reads the rest from it. */
const renamed = <T extends { readonly name: string }>(value: T, name: string, more: PropertyDescriptorMap = {}): T =>
  name === value.name ? value : Object.create(value, { name: { value: name }, ...more })

/** The engine may resume the Run from here, which replays from the Loop's top. */
export const outsideVisits = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(StepScope, ''), Effect.provideService(ActivitiesScoped, false))

/**
 * The engine, naming an Activity, clock or race an author makes inside a visit under it, as `green/count`, so each visit
 * has its own.
 */
const scopingActivities = (
  engine: WorkflowEngine.WorkflowEngine['Service']
): WorkflowEngine.WorkflowEngine['Service'] => ({
  ...engine,
  deferredResult: deferred =>
    Effect.flatMap(StepScope, scope =>
      engine.deferredResult(renamed(deferred, scopedDeferredName(scope, deferred.name)))
    ),
  deferredDone: (deferred, options) =>
    Effect.flatMap(StepScope, scope => {
      const deferredName = scopedDeferredName(scope, options.deferredName)

      return outsideVisits(
        engine.deferredDone(renamed(deferred, scopedDeferredName(scope, deferred.name)), { ...options, deferredName })
      )
    }),
  scheduleClock: (workflow, options) =>
    Effect.flatMap(StepScope, scope => {
      const deferred = renamed(options.clock.deferred, scopedDeferredName(scope, options.clock.deferred.name))
      const name = deferred.name.slice('DurableClock/'.length)

      return outsideVisits(
        engine.scheduleClock(workflow, {
          ...options,
          clock: renamed(options.clock, name, { deferred: { value: deferred } })
        })
      )
    }),
  activityExecute: (activity, attempt) =>
    Effect.gen(function* () {
      const scope = yield* StepScope

      if (scope === '' || Context.get(activity.annotations, ActivityNamed))
        return yield* engine.activityExecute(activity, attempt)

      return yield* engine.activityExecute(renamed(activity, scopedName(scope, activity.name)), attempt)
    })
})

const tagOf = <T>(value: T, otherwise: string) =>
  Predicate.hasProperty(value, '_tag') && Predicate.isString(value._tag) ? value._tag : otherwise

/** Runs `effect` on an engine that scopes authors' Activities by visit, unless an outer visit already does. */
const scopeActivities = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    if (yield* ActivitiesScoped) return yield* effect
    const engine = yield* Effect.serviceOption(WorkflowEngine.WorkflowEngine)

    if (Option.isNone(engine)) return yield* effect

    return yield* effect.pipe(
      Effect.provideService(WorkflowEngine.WorkflowEngine, scopingActivities(engine.value)),
      Effect.provideService(ActivitiesScoped, true)
    )
  })

const VisitEntry = Schema.Struct({
  payload: Schema.Json,
  outcome: Schema.String,
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Json)
})

const visitParts = ['payload', 'outcome', 'result', 'error'] as const

const fitsJournal = (entry: typeof VisitEntry.Type) => journalEntryBytes(journalSuccess(entry)) <= journalEntryMaxBytes

/**
 * The entry with its largest parts left out until it fits. The Run graph reads only the journal's visits, so what it
 * draws of a part left out is kept in its place, and its tickets in entries of their own.
 */
const fittingJournal = (visit: string, entry: typeof VisitEntry.Type) => {
  if (fitsJournal(entry)) return { entry, ticketsParts: [] }

  const largestFirst = visitParts
    .flatMap(part => {
      const value = entry[part]

      return value === undefined ? [] : [{ part, value, bytes: journalEntryBytes(value) }]
    })
    .toSorted((left, right) => right.bytes - left.bytes)

  const drawn = runTicketsPayload(visit, entry.payload)
  const fitting: Mutable<typeof VisitEntry.Type> = { ...entry }
  let ticketsParts: typeof drawn.parts = []

  for (const { part, value, bytes } of largestFirst) {
    if (fitsJournal(fitting)) break
    const leftOut = `Left out: its ${bytes} bytes do not fit this entry, which holds ${journalEntryMaxBytes}`

    if (part === 'outcome' || part === 'error') {
      fitting[part] = leftOut
      continue
    }

    const kept = part === 'payload' ? drawn.kept : runTicketResult(value)

    fitting[part] = Object.keys(kept).length === 0 ? leftOut : { leftOut, ...kept }

    if (part === 'payload') ticketsParts = drawn.parts
  }

  return { entry: fitting, ticketsParts }
}

/**
 * Defines a Step built of Steps, shaped as Effect's `Workflow.make`: a name, and `payload`, `success` and `error`
 * Schemas. `success` may be a union of tagged Schemas, one for each way the Step ends well, and `error` holds its tagged
 * errors. Steps asked for in `run` are named under the visit, such as `green/pipeline`, then `green#2/pipeline` when
 * the Step runs again; with `key`, a visit is named by its payload, such as `review[security]`, so calls side by side
 * are told apart.
 */
export const step = <
  const Name extends string,
  Payload extends Schema.Struct.Fields | StepSchema,
  Success extends StepSchema = typeof Schema.Void,
  Error extends StepSchema = typeof Schema.Never
>(
  name: Name,
  options: {
    readonly payload: Payload
    readonly success?: Success
    readonly error?: Error
    readonly key?: (payload: PayloadOf<Payload>['Type']) => string
    /** The `resourceClass` of each agent, verify, command, measure or deploy Step in `run` that declares none. */
    readonly resourceClass?: ResourceClass
    readonly run: StepRun<PayloadOf<Payload>['Type'], Success['Type'], Error['Type']>
  }
): DefinedStep<Name, PayloadOf<Payload>, Success, Error> => {
  type Run = StepRun<PayloadOf<Payload>['Type'], Success['Type'], Error['Type']>

  // SAFETY: a Schema payload is its own Schema, and fields make the Struct `PayloadOf` names.
  const payloadSchema = (
    Schema.isSchema(options.payload) ? options.payload : Schema.Struct(options.payload)
  ) as PayloadOf<Payload>

  // SAFETY: `Success` defaults to `Schema.Void`, which a missing `success` is.
  const successSchema = (options.success ?? Schema.Void) as Success
  // SAFETY: `Error` defaults to `Schema.Never`, which a missing `error` is.
  const errorSchema = (options.error ?? Schema.Never) as Error
  const failure = Schema.Union([errorSchema, StepError])

  const reference = Context.Reference<Run>(`@kitman-sh/sdk/loop/step/${name}/${declared.length}`, {
    defaultValue: () => options.run
  })

  const encode = <S extends StepSchema>(visit: string, schema: S, value: S['Type']) =>
    serviceFree(Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
      Effect.mapError(error => new StepFailed({ step: visit, reason: error.message }))
    )

  const decode = <S extends StepSchema>(visit: string, schema: S, value: Schema.Json) =>
    serviceFree(Schema.decodeEffect(Schema.toCodecJson(schema))(value)).pipe(
      Effect.mapError(error => new StepFailed({ step: visit, reason: `scripted outcome: ${error.message}` }))
    )

  const scriptedExit = (visit: string, scripted: ScriptedVisit) =>
    'success' in scripted
      ? decode(visit, successSchema, scripted.success)
      : Effect.flatMap(decode(visit, failure, scripted.error), Effect.fail)

  /** The journal entry and record of a visit that ended. */
  const ended = (visit: string, payload: Schema.Json, exit: Exit.Exit<Success['Type'], Error['Type'] | StepError>) =>
    Effect.gen(function* () {
      if (Exit.isSuccess(exit)) {
        const result = yield* encode(visit, successSchema, exit.value)

        return { payload, outcome: tagOf(exit.value, 'succeeded'), result }
      }

      const error = Cause.squash(exit.cause)

      const encoded = yield* serviceFree(Schema.encodeUnknownEffect(Schema.toCodecJson(failure))(error)).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json)),
        Effect.orElseSucceed(() => ({ message: error instanceof Error ? error.message : String(error) }))
      )

      return { payload, outcome: tagOf(error, 'failed'), error: encoded }
    })

  const visitOf = (payload: PayloadOf<Payload>['Type']) =>
    Effect.gen(function* () {
      const run = yield* LoopRun
      const called = scopedName(yield* StepScope, options.key === undefined ? name : `${name}[${options.key(payload)}]`)
      const count = (run.visitCounts.get(called) ?? 0) + 1

      run.visitCounts.set(called, count)
      const visit = count === 1 ? called : `${called}#${count}`

      if (run.names.has(visit)) return yield* new DuplicateStep({ step: visit })
      run.names.add(visit)
      yield* noteInBranches(branch => {
        branch.names.push(visit)
        branch.visits.push(called)
      })

      return { run, visit }
    })

  const call = (payload: PayloadOf<Payload>['Type']) =>
    Effect.gen(function* () {
      const { run, visit } = yield* visitOf(payload)
      const encodedPayload = yield* encode(visit, payloadSchema, payload)
      const scripted = run.scriptedVisit?.(visit, name)

      return yield* Effect.gen(function* () {
        const body: Effect.Effect<Success['Type'], Error['Type'] | StepError, LoopServices> =
          scripted === undefined
            ? Effect.flatMap(Effect.service(reference), take => take(payload)).pipe(
                Effect.provideService(StepScope, visit),
                inResourceClass(options.resourceClass),
                scopeActivities
              )
            : (yield* ScriptedToLose)
              ? DurableDeferred.await(
                  DurableDeferred.make(`first/held/${visit}`, { success: Schema.Never, error: Schema.Never })
                )
              : scriptedExit(visit, scripted)

        const { exit, unfinished } =
          scripted === undefined
            ? yield* visiting(body)
            : yield* Effect.map(Effect.exit(body), exit => ({ exit, unfinished: isUnfinished(exit) }))

        // The visit ends on replay.
        if (unfinished) return yield* exit
        const entry = yield* ended(visit, encodedPayload, exit)

        yield* Effect.annotateCurrentSpan('kitman.outcome', entry.outcome)
        const journaled = fittingJournal(visit, entry)

        for (const { name: part, text } of journaled.ticketsParts)
          yield* namedActivity(Activity.make({ name: part, success: Schema.String, execute: Effect.succeed(text) }))

        yield* namedActivity(
          Activity.make({ name: `step/${visit}`, success: VisitEntry, execute: Effect.succeed(journaled.entry) })
        )

        recordByName(run.visits, visitRecord(visit, name, entry, scripted !== undefined))

        return yield* exit
      }).pipe(
        Effect.withSpan(name, { attributes: { 'kitman.loop': run.loop, 'kitman.step': name, 'kitman.visit': visit } })
      )
    })

  const definedAt = callSite(step)

  const defined = Object.assign(call, {
    payloadSchema,
    successSchema,
    errorSchema,
    definedAt,
    run: reference,
    layer: (replacement: Run) => Layer.succeed(reference, replacement),
    succeeded: (result: Success['Type']): ScriptedVisit => ({
      success: Effect.runSync(encode(name, successSchema, result))
    }),
    failed: (error: Error['Type'] | StepError): ScriptedVisit => ({
      error: Effect.runSync(encode(name, failure, error))
    })
  })

  Object.defineProperty(defined, 'name', { value: name })
  declared.push(defined)

  // SAFETY: `name` was defined on the function above, as the type has it.
  return defined as typeof defined & { readonly name: Name }
}

const visitRecord = (visit: string, step: string, entry: typeof VisitEntry.Type, scripted: boolean): VisitRecord => ({
  name: visit,
  step,
  payload: entry.payload,
  outcome: entry.outcome,
  ...(scripted ? { scripted: true } : undefined),
  ...(entry.error === undefined
    ? { status: 'succeeded', result: entry.result ?? null }
    : { status: 'failed', error: entry.error })
})

export class StepDefinedTwice extends Schema.TaggedError<StepDefinedTwice>()('StepDefinedTwice', {
  step: Schema.String,
  first: Schema.String,
  second: Schema.String
}) {
  override get message() {
    return `Two Steps are defined with the name "${this.step}", at ${this.first} and at ${this.second}; give each a name of its own`
  }
}

/** The first two Steps that share a name, or none; the build asks this of each Package's own Steps. */
export const stepDefinedTwice = (
  steps: readonly { readonly name: string; readonly definedAt?: string | undefined }[]
): StepDefinedTwice | undefined => {
  const seen = new Map<string, (typeof steps)[number]>()

  for (const declaration of steps) {
    const first = seen.get(declaration.name)

    if (first !== undefined && first !== declaration)
      return new StepDefinedTwice({
        step: declaration.name,
        first: first.definedAt ?? 'an unknown place',
        second: declaration.definedAt ?? 'an unknown place'
      })
    seen.set(declaration.name, declaration)
  }

  return undefined
}

/** Each defined Step's payload, results and errors as JSON Schema, with where it was defined. */
export const stepManifests = (
  steps: readonly StepDeclaration[],
  /** Where a definition site is in source, such as the module a bundle's line came from. */
  located: (site: string) => string = site => site
): Effect.Effect<readonly (StepManifest & { readonly definedAt?: string })[], ManifestInvalid> =>
  Effect.forEach(steps, declaration =>
    Effect.gen(function* () {
      const schemaOf = (schema: StepSchema) =>
        jsonSchemaOf(declaration.name, schema).pipe(
          Effect.mapError(
            error => new ManifestInvalid({ loop: error.loop, message: `Step "${declaration.name}": ${error.message}` })
          )
        )

      return {
        name: declaration.name,
        payload: yield* schemaOf(declaration.payloadSchema),
        success: yield* schemaOf(declaration.successSchema),
        error: yield* schemaOf(declaration.errorSchema),
        ...(declaration.definedAt === undefined ? undefined : { definedAt: located(declaration.definedAt) })
      }
    })
  )
