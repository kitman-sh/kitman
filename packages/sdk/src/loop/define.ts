import { LoopCapabilities, type LoopManifest } from '@kitman/core/kit-declarations'
import { LoopVersion } from '@kitman/core/loop'
import type { ScheduleRule } from '@kitman/core/schedule'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { WorkflowEngine } from 'effect/workflow'
import type { LoopHost, LoopRun } from './steps'
import type { LoopCheck } from './test-loop'
import type {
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

export { LoopCapabilities, type LoopManifest }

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
  | LoopHost
  | ChangeRequestActivity
  | WriteBackActivity
  | ArtifactActivity
  | FileActivity
  | NoteActivity
  | CommentActivity
  | CreateTasksActivity
  | AlertTaskActivity
  | IntegrationBranchActivity
  | MergeChangeRequestActivity
  | ReleaseActivity
  | TranscriptsActivity
  | ChangeRequestReadActivity
  | ProposeActivity
  | ProjectActivityActivity
  | DraftUpdateActivity
  | WorkflowEngine.WorkflowEngine
  | WorkflowEngine.WorkflowInstance

/** A schema a Loop can decode and encode with no services. */
export type LoopSchema<T> = Schema.Codec<T, unknown>

export type LoopDefinition<In, Out, E> = {
  readonly id: string
  readonly title: string
  /** Semver, shown under the title: bump major for a changed input, output or behaviour people rely on. */
  readonly version?: string
  readonly input: LoopSchema<In>
  readonly output: LoopSchema<Out>
  readonly outcome?: LoopOutcome
  /** Agent ids by role; `agentWork` names a role. */
  readonly agents: { readonly [role: string]: string }
  readonly checkout: LoopCheckout
  readonly when?: readonly WhenClause[]
  readonly offers?: readonly LoopOffer[]
  readonly capabilities: readonly LoopCapability[]
  /**
   * The Loops it runs as Child Runs with `call`. A Child Run is granted no more than its parent, so the manifest
   * declares their capabilities, and `call`, besides the Loop's own.
   */
  readonly calls?: () => readonly CalledLoop[]
  /** The Secrets the program reads with `Config.Redacted`, and `agentWork` may put into a Step's sandbox. */
  readonly secrets?: readonly string[]
  /**
   * The hosts the program calls besides Kitman, or `open` for any; a shared Runner refuses the rest. An `open` Loop
   * runs only on a Runner with `docker`, or a personal Runner.
   */
  readonly network?: { readonly hosts: readonly string[] } | 'open'
  /** A Schedule a Workspace can turn on in one click; off until someone does. */
  readonly schedule?: { readonly rule: ScheduleRule; readonly timezone: string }
  readonly run: (input: In) => Effect.Effect<Out, E, LoopServices>
  /** Scripts a build runs twice, the second time from the journal; not part of the manifest. */
  readonly checks?: readonly LoopCheck[]
}

/** What a parent needs of a Loop it calls. A function, so Loops that call each other can name each other. */
export type CalledLoop = {
  readonly capabilities: readonly LoopCapability[]
  readonly calls?: () => readonly CalledLoop[]
}

/** A Loop's own capabilities, and those of every Loop it calls, however deep. */
export const capabilitiesOf = (loop: CalledLoop): readonly LoopCapability[] => {
  const seen = new Set<CalledLoop>()
  const granted = new Set<LoopCapability>()

  const visit = (current: CalledLoop) => {
    if (seen.has(current)) return
    seen.add(current)

    for (const capability of current.capabilities) granted.add(capability)

    const called = current.calls?.() ?? []

    if (called.length > 0) granted.add('call')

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

export const jsonSchemaOf = <T>(loop: string, schema: LoopSchema<T>) =>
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

    return {
      id: definition.id,
      title: definition.title,
      ...(definition.version === undefined ? undefined : { version: definition.version }),
      input: yield* jsonSchemaOf(definition.id, definition.input),
      output: yield* jsonSchemaOf(definition.id, definition.output),
      ...(definition.outcome === undefined ? undefined : { outcome: definition.outcome }),
      agents: definition.agents,
      checkout: definition.checkout,
      when: definition.when ?? [],
      offers: definition.offers ?? [],
      capabilities: capabilitiesOf(definition),
      ...((definition.calls?.() ?? []).length === 0 ? undefined : { ownCapabilities: definition.capabilities }),
      ...(definition.secrets === undefined ? undefined : { secrets: definition.secrets }),
      ...(definition.network === undefined ? undefined : { network: definition.network }),
      ...(definition.schedule === undefined ? undefined : { schedule: definition.schedule })
    }
  })
