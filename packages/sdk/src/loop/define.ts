import {
  eventWhenClauseName,
  LoopRoles,
  WhenClauseName,
  type LoopCapabilities,
  type LoopManifest,
  type LoopRole,
  type LoopScheduleScope
} from '@kitman/core/kit-declarations'
import { LoopDescription, LoopVersion } from '@kitman/core/loop'
import type { ResourceClass } from '@kitman/core/resource-class'
import type { ScheduleRule } from '@kitman/core/schedule'
import * as Effect from 'effect/Effect'
import type * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { WorkflowEngine } from 'effect/workflow'
import type { LoopRunContext } from './run-context'
import { declaredVariants, roleMisfit, roleSchemas } from './role'
import type { LoopHost, LoopRun } from './steps'
import type { LoopCheck } from './test-loop'
import type { KitmanHostStep } from './activities'
import type { HostStepServices } from './host-step'

export type { LoopManifest }

export { type LoopRole, LoopRoles }

/** What a Loop's program may ask Kitman for; the control plane checks each request against them. */
export type LoopCapability = (typeof LoopCapabilities)[number]

export const LoopOutcome = Schema.Literals([
  'feature',
  'bug',
  'refactor',
  'investigation',
  'docs',
  'migration',
  'performance'
])

export type LoopOutcome = typeof LoopOutcome.Type

export type LoopCheckout = 'none' | 'read' | 'write'

type EventFilterValue = string | number | boolean | null

/** Matched by the control plane against Event payload paths: a value, or any of several. */
export type EventFilter = { readonly [path: string]: EventFilterValue | readonly EventFilterValue[] }

/**
 * Starts a Run on a matching Event, binding Event payload paths into the Loop Input. `values` are Input fields every
 * such Run gets, so the Kit that declares the Loop for a Team sets them for that Team.
 */
export type WhenClause = {
  /**
   * Kebab-case and unique in its Loop, such as `milestone-done`; settings for this clause name it. Left out, it is the
   * Event type in kebab-case, which a Loop with two clauses of one Event type must not leave to both.
   */
  readonly name?: string
  readonly event: string
  readonly filter?: EventFilter
  readonly input: { readonly [inputField: string]: string }
  readonly values?: { readonly [inputField: string]: Schema.Json }
  /** Starts no Run in a Team until the Team turns it on. */
  readonly optIn?: boolean
  /** What a Team gets when it turns it on, in a sentence. */
  readonly description?: string
}

/** An action shown on a settled Run: start another Loop. */
/**
 * A Loop the settled Run offers to start, with the Run's Input fields it declares. With `from`, the offer is built from
 * the Output: it shows only when the Output has that field, an object whose fields are given to the offered Loop too.
 */
export type LoopOffer = { readonly id: string; readonly title: string; readonly loop: string; readonly from?: string }

/** The services a Loop's program runs with; a Runner or `testLoop` provides them. */
export type LoopServices =
  | LoopRun
  | LoopRunContext
  | LoopHost
  | HostStepServices<KitmanHostStep>
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance

/** A schema a Loop can decode and encode with no services. */
export type LoopSchema<T> = Schema.Codec<T, unknown>

export type LoopDefinition<In, Out, E> = {
  readonly id: string
  readonly title: string
  /** Semver, shown under the title: bump major for a changed input, output or behaviour people rely on. */
  readonly version?: string
  /** What the Loop does, in one line of at most 160 characters, shown where a person picks a Loop. */
  readonly description?: string
  readonly input: LoopSchema<In>
  readonly output: LoopSchema<Out>
  readonly outcome?: LoopOutcome
  /**
   * What a top-level Run is held to: `task` takes the goal and done-when list from the Run's Task; otherwise the
   * declared non-blank goal and list. Left out, the goal is `Run the <id> Loop`.
   */
  readonly intent?: 'task' | { readonly goal: string; readonly doneWhen?: readonly string[] }
  /**
   * Whenever the Loop's own review judged the Task's scope, its Output holds that review's scope, unchanged, as `scope`
   * and the head the Run delivered as `revision`. Only beside `intent: 'task'`.
   */
  readonly reviewsScope?: boolean
  /**
   * The role it plays, whose powers the control plane gives any Loop that declares it: `review` approves a
   * ChangeRequest's head, is reused and covers a fix, as Kitman's Review does; `release` delivers a Project, as
   * Kitman's Release does. Its Input and Output carry the role's fields, such as `ReviewRoleInput` and
   * `ReviewRoleOutput`.
   */
  readonly role?: LoopRole
  /** Agent ids by the Loop's own name for each, which `agent` takes. */
  readonly agents: { readonly [role: string]: string }
  readonly checkout: LoopCheckout
  /**
   * The pool each agent, verify, command, measure or deploy Step that declares none takes a Runner's slot of: `io`,
   * `compute`, or `exclusive`. Left out, agents are `io` and the rest `compute`. The program itself is always `io`.
   */
  readonly resourceClass?: ResourceClass
  readonly when?: readonly WhenClause[]
  readonly offers?: readonly LoopOffer[]
  readonly capabilities: readonly LoopCapability[]
  /**
   * The Loops it runs as Child Runs with `call`. A Child Run is granted no more than its parent, so the manifest
   * declares their capabilities, and `call`, besides the Loop's own.
   */
  readonly calls?: () => readonly CalledLoop[]
  /** What it grants the Loops it calls by id, which `calls` cannot name; not counted as its own. */
  readonly lends?: readonly LoopCapability[]
  /** The Secrets the program reads with `Config.Redacted`, and an agent Step may put into a Step's sandbox. */
  readonly secrets?: readonly string[]
  /**
   * The hosts the program calls besides Kitman, or `open` for any; a shared Runner refuses the rest. An `open` Loop
   * runs only on a Runner with `docker`, or a personal Runner.
   */
  readonly network?: { readonly hosts: readonly string[] } | 'open'
  /**
   * A Schedule offered off until someone turns it on: once for the Workspace, or with `scope: 'team-repository'` for
   * each Team and repository it is turned on for, whose scheduled Runs start there. Installing its Kit turns none on.
   */
  readonly schedule?: { readonly rule: ScheduleRule; readonly timezone: string; readonly scope?: LoopScheduleScope }
  readonly run: (input: In) => Effect.Effect<Out, E, LoopServices>
  /** Replaces defined Steps wherever `run` calls them, as `green.layer(run)` gives; a fork keeps the rest. */
  readonly provide?: Layer.Layer<never> | readonly Layer.Layer<never>[]
  /** Scripts a build runs twice, the second time from the journal; not part of the manifest. */
  readonly checks?: readonly LoopCheck[]
}

/** What a parent needs of a Loop it calls. A function, so Loops that call each other can name each other. */
export type CalledLoop = {
  readonly capabilities: readonly LoopCapability[]
  readonly calls?: () => readonly CalledLoop[]
  readonly lends?: readonly LoopCapability[]
}

/** A Loop's own capabilities, and those of every Loop it calls, however deep. */
export const capabilitiesOf = (loop: CalledLoop): readonly LoopCapability[] => {
  const seen = new Set<CalledLoop>()
  const granted = new Set<LoopCapability>()

  const visit = (current: CalledLoop) => {
    if (seen.has(current)) return
    seen.add(current)

    for (const capability of [...current.capabilities, ...(current.lends ?? [])]) granted.add(capability)

    const called = current.calls?.() ?? []

    if (called.length > 0 || (current.lends ?? []).length > 0) granted.add('call')

    for (const child of called) visit(child)
  }

  visit(loop)

  return [...granted]
}

/** A Loop module's default export. The definition keeps its shape, so a fork spreads it. */
export const defineLoop = <In, Out, E>(definition: LoopDefinition<In, Out, E>): LoopDefinition<In, Out, E> => definition

export class ManifestInvalid extends Schema.TaggedError<ManifestInvalid>()('ManifestInvalid', {
  loop: Schema.String,
  message: Schema.String
}) {}

export const jsonSchemaOf = (loop: string, schema: Schema.Top) =>
  Effect.try({
    try: () => Schema.toJsonSchemaDocument(schema),
    catch: error => new ManifestInvalid({ loop, message: `Schema has no JSON Schema: ${String(error)}` })
  }).pipe(
    Effect.flatMap(document =>
      Schema.decodeUnknownEffect(JsonObjectSchema)({ ...document.schema, $defs: document.definitions }).pipe(
        Effect.mapError(error => new ManifestInvalid({ loop, message: error.message }))
      )
    )
  )

const JsonObjectSchema = Schema.Record(Schema.String, Schema.Json)

const declarationsAreData = <In, Out, E>(definition: LoopDefinition<In, Out, E>) =>
  Schema.decodeEffect(JsonObjectSchema)({
    agents: definition.agents,
    when: definition.when ?? [],
    offers: definition.offers ?? [],
    schedule: definition.schedule ?? null
  }).pipe(
    Effect.mapError(
      error => new ManifestInvalid({ loop: definition.id, message: `Declarations must be data: ${error.message}` })
    )
  )

/** Each When Clause with its name, refusing a name that is not kebab-case, is taken twice, or cannot be left out. */
const namedWhenClauses = (loop: string, when: readonly WhenClause[]) =>
  Effect.gen(function* () {
    const named: (WhenClause & { readonly name: string })[] = []

    for (const clause of when) {
      if (clause.name === undefined && when.some(other => other !== clause && other.event === clause.event))
        return yield* new ManifestInvalid({
          loop,
          message: `a When Clause of ${clause.event} needs a name: another When Clause has its Event type`
        })

      const name = clause.name ?? eventWhenClauseName(clause.event)

      if (Option.isNone(Schema.decodeOption(WhenClauseName)(name)))
        return yield* new ManifestInvalid({
          loop,
          message: `When Clause name "${name}" is not kebab-case, such as milestone-done`
        })

      if (named.some(other => other.name === name))
        return yield* new ManifestInvalid({ loop, message: `two When Clauses are named "${name}"` })

      named.push({ ...clause, name })
    }

    return named
  })

const carriesRole = (
  loop: string,
  role: LoopRole,
  declared: { readonly input: typeof JsonObjectSchema.Type; readonly output: typeof JsonObjectSchema.Type }
) =>
  Effect.gen(function* () {
    if (!LoopRoles.includes(role))
      return yield* new ManifestInvalid({ loop, message: `role "${String(role)}" is no role` })

    for (const side of ['input', 'output'] as const) {
      const problem = roleMisfit(declared[side], yield* jsonSchemaOf(loop, roleSchemas[role][side]))

      if (problem !== undefined)
        return yield* new ManifestInvalid({
          loop,
          message: `role "${role}" reads the ${side === 'input' ? 'Input' : 'Output'}'s fields, and ${problem}`
        })
    }
  })

const IntentDeclaration = Schema.Union([
  Schema.Literal('task'),
  Schema.Struct({ goal: Schema.String, doneWhen: Schema.optionalKey(Schema.Array(Schema.String)) })
])

const declaredIntent = <In, Out, E>(definition: LoopDefinition<In, Out, E>) =>
  Effect.gen(function* () {
    if (definition.intent === undefined) return { goal: `Run the ${definition.id} Loop`, doneWhen: [] }

    // The CLI prints only the message, so it names the Loop.
    const invalid = (reason: string) =>
      new ManifestInvalid({ loop: definition.id, message: `Loop "${definition.id}": ${reason}` })

    const declared = yield* Schema.decodeEffect(IntentDeclaration)(definition.intent).pipe(
      Effect.mapError(error => invalid(`intent must be 'task' or a goal with a list of strings: ${error.message}`))
    )

    if (declared === 'task') return declared

    if (declared.goal.trim() === '') return yield* invalid('intent goal must not be blank')

    return { goal: declared.goal.trim(), doneWhen: [...(declared.doneWhen ?? [])] }
  })

/** `reviewsScope` promises a `scope` and `revision` in the Output of a Run on a Task. */
const holdsReviewedScope = <In, Out, E>(
  definition: LoopDefinition<In, Out, E>,
  intent: LoopManifest['intent'],
  output: typeof JsonObjectSchema.Type
) =>
  Effect.gen(function* () {
    const invalid = (reason: string) =>
      new ManifestInvalid({ loop: definition.id, message: `Loop "${definition.id}": ${reason}` })

    if (!Schema.is(Schema.Boolean)(definition.reviewsScope)) return yield* invalid('reviewsScope must be a boolean')

    if (!definition.reviewsScope) return

    if (intent !== 'task') return yield* invalid("reviewsScope is allowed only beside intent: 'task'")

    const variants = declaredVariants(output)

    for (const field of ['scope', 'revision'])
      if (!variants.some(fields => fields.includes(field)))
        return yield* invalid(`reviewsScope needs a ${field} property in the Output schema`)

    if (!variants.some(fields => fields.includes('scope') && fields.includes('revision')))
      return yield* invalid('reviewsScope needs an Output variant with both a scope and a revision property')
  })

/** The data the control plane reads from a Loop, made without calling `run`. */
export const loopManifest = <In, Out, E>(
  definition: LoopDefinition<In, Out, E>
): Effect.Effect<LoopManifest, ManifestInvalid> =>
  Effect.gen(function* () {
    yield* declarationsAreData(definition)

    if (definition.version !== undefined && !Schema.is(LoopVersion)(definition.version))
      return yield* new ManifestInvalid({
        loop: definition.id,
        message: `version "${String(definition.version)}" is not semver, such as 2.0.0`
      })

    if (definition.description !== undefined && !Schema.is(LoopDescription)(definition.description))
      return yield* new ManifestInvalid({
        loop: definition.id,
        message: 'description must be one line of 1 to 160 characters'
      })

    const intent = yield* declaredIntent(definition)

    const input = yield* jsonSchemaOf(definition.id, definition.input)
    const output = yield* jsonSchemaOf(definition.id, definition.output)

    if (definition.role !== undefined) yield* carriesRole(definition.id, definition.role, { input, output })

    if (definition.reviewsScope !== undefined) yield* holdsReviewedScope(definition, intent, output)

    return {
      id: definition.id,
      title: definition.title,
      ...(definition.version === undefined ? undefined : { version: definition.version }),
      ...(definition.description === undefined ? undefined : { description: definition.description }),
      input,
      output,
      ...(definition.outcome === undefined ? undefined : { outcome: definition.outcome }),
      ...(definition.role === undefined ? undefined : { role: definition.role }),
      intent,
      ...(definition.reviewsScope === undefined ? undefined : { reviewsScope: definition.reviewsScope }),
      agents: definition.agents,
      checkout: definition.checkout,
      when: yield* namedWhenClauses(definition.id, definition.when ?? []),
      offers: definition.offers ?? [],
      capabilities: capabilitiesOf(definition),
      ...((definition.calls?.() ?? []).length === 0 && (definition.lends ?? []).length === 0
        ? undefined
        : { ownCapabilities: definition.capabilities }),
      ...(definition.secrets === undefined ? undefined : { secrets: definition.secrets }),
      ...(definition.network === undefined ? undefined : { network: definition.network }),
      ...(definition.schedule === undefined ? undefined : { schedule: definition.schedule })
    }
  })
