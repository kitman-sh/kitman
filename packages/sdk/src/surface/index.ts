import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'

const NonEmptyString = Schema.String.check(Schema.isNonEmpty())

/** Where a Surface is, and the directory its hooks keep what they share in, such as a signed-in session. */
const place = { address: NonEmptyString, stateDir: NonEmptyString }

export const SurfaceUpInput = Schema.Struct({
  ...place,
  /** The free port Kitman allocated for each name in `ports`. */
  ports: Schema.Record(Schema.String, Schema.Int)
})

export type SurfaceUpInput = typeof SurfaceUpInput.Type

export const SurfaceReadyInput = Schema.Struct(place)

export type SurfaceReadyInput = typeof SurfaceReadyInput.Type

/** Read as one struct first, so an answer that is neither names the field it gets wrong. */
export const SurfaceReadyOutput = Schema.Struct({
  ready: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String)
}).pipe(
  Schema.decodeTo(
    Schema.Union([
      Schema.Struct({ ready: Schema.Literal(true) }),
      Schema.Struct({ ready: Schema.Literal(false), reason: Schema.String })
    ]),
    SchemaTransformation.passthroughSupertype()
  )
)

export type SurfaceReadyOutput = typeof SurfaceReadyOutput.Type

export const SurfacePrepareInput = Schema.Struct(place)

export type SurfacePrepareInput = typeof SurfacePrepareInput.Type

export const SurfacePrepareOutput = Schema.Struct({
  problems: Schema.Array(Schema.Struct({ message: Schema.String }))
})

export type SurfacePrepareOutput = typeof SurfacePrepareOutput.Type

const CaptureTarget = Schema.Struct({ id: NonEmptyString, locator: Schema.Json })

/** What to capture: each target's `id` names its result, and only the capture hook reads its `locator`. */
export const SurfaceCaptureTargets = Schema.Array(CaptureTarget).check(
  Schema.isMinLength(1),
  Schema.makeFilter(targets => {
    const seen = new Set<string>()

    return targets.flatMap(({ id }, index) => {
      if (seen.has(id)) return [{ path: [index, 'id'], issue: `Another target is already named ${id}` }]

      seen.add(id)

      return []
    })
  })
)

export type SurfaceCaptureTargets = typeof SurfaceCaptureTargets.Type

export const SurfaceCaptureInput = Schema.Struct({
  ...place,
  outDir: NonEmptyString,
  targets: SurfaceCaptureTargets,
  variant: Schema.JsonObject
})

/** What a capture hook gets, with the variant and locator its package reads. */
export type SurfaceCaptureInput<Variant = Schema.JsonObject, Locator = Schema.Json> = Omit<
  typeof SurfaceCaptureInput.Type,
  'targets' | 'variant'
> & {
  readonly targets: ReadonlyArray<{ readonly id: string; readonly locator: Locator }>
  readonly variant: Variant
}

/**
 * Why a target was not captured: it does not exist at this address, the tool or the hook could not capture it, or the
 * tool cannot apply the variant.
 */
export const SurfaceMissingCause = Schema.Literals(['not_found', 'tool_failed', 'unsupported'])

export type SurfaceMissingCause = typeof SurfaceMissingCause.Type

/** `page_error` is evidence only: a console or page error while a captured target loaded. */
export const SurfaceProblemKind = Schema.Literals(['not_found', 'tool_failed', 'unsupported', 'page_error'])

export type SurfaceProblemKind = typeof SurfaceProblemKind.Type

export const SurfaceCaptureProblem = Schema.Struct({
  target: Schema.optionalKey(Schema.String),
  kind: SurfaceProblemKind,
  /** For people; nothing branches on it. */
  message: Schema.String
})

export type SurfaceCaptureProblem = typeof SurfaceCaptureProblem.Type

const captured = {
  target: Schema.String,
  status: Schema.Literal('captured'),
  /** A path in `outDir`, absolute or relative to it. */
  file: NonEmptyString,
  mediaType: NonEmptyString
}

const missing = { target: Schema.String, status: Schema.Literal('missing'), cause: SurfaceMissingCause }

export const SurfaceCaptureOutput = Schema.Struct({
  captures: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...captured, variant: Schema.JsonObject }),
      Schema.Struct({ ...missing, variant: Schema.JsonObject })
    ])
  ),
  problems: Schema.Array(SurfaceCaptureProblem)
})

type Captured = Schema.Struct.Type<typeof captured>

type Missing = Schema.Struct.Type<typeof missing>

/** What a capture hook returns: each result carries the variant it was given, unchanged. */
export type SurfaceCaptureOutput<Variant = Schema.JsonObject> = {
  readonly captures: ReadonlyArray<(Captured | Missing) & { readonly variant: Variant }>
  readonly problems: readonly SurfaceCaptureProblem[]
}

/** The captures of every variant asked for, each with the name of the variant it was captured in. */
export const SurfaceCaptures = Schema.Struct({
  captures: Schema.Array(
    Schema.Union([
      Schema.Struct({ ...captured, variant: Schema.String }),
      Schema.Struct({ ...missing, variant: Schema.String })
    ])
  ),
  problems: Schema.Array(Schema.Struct({ ...SurfaceCaptureProblem.fields, variant: Schema.String }))
})

export type SurfaceCaptures = typeof SurfaceCaptures.Type

/** The name a Surface without variants is captured under. */
export const defaultVariantName = 'default'

/** Marks what a define function returns, across copies of the SDK. */
const surfaceHook: unique symbol = Symbol.for('@kitman-sh/sdk/surface')

export type SurfaceHook<Kind extends string, Input, Output> = {
  readonly [surfaceHook]: Kind
  readonly run: (input: Input) => Output | Promise<Output>
}

/** Starts the Surface's software; it returns, or resolves, once its servers have started. */
export const defineUp = (
  run: (input: SurfaceUpInput) => void | Promise<void>
): SurfaceHook<'up', SurfaceUpInput, void> => ({ [surfaceHook]: 'up', run })

/** Says whether the Surface can be used yet; Kitman asks again until it can. */
export const defineReady = (
  run: (input: SurfaceReadyInput) => SurfaceReadyOutput | Promise<SurfaceReadyOutput>
): SurfaceHook<'ready', SurfaceReadyInput, SurfaceReadyOutput> => ({ [surfaceHook]: 'ready', run })

/** Signs in and seeds, with the Secrets it names as environment variables; any problem fails bring-up. */
export const definePrepare = (
  run: (input: SurfacePrepareInput) => SurfacePrepareOutput | Promise<SurfacePrepareOutput>
): SurfaceHook<'prepare', SurfacePrepareInput, SurfacePrepareOutput> => ({ [surfaceHook]: 'prepare', run })

/** Captures each target in one variant into files in `outDir`. */
export const defineCapture = <Variant = Schema.JsonObject, Locator = Schema.Json>(
  run: (
    input: SurfaceCaptureInput<Variant, Locator>
  ) => SurfaceCaptureOutput<Variant> | Promise<SurfaceCaptureOutput<Variant>>
): SurfaceHook<'capture', SurfaceCaptureInput<Variant, Locator>, SurfaceCaptureOutput<Variant>> => ({
  [surfaceHook]: 'capture',
  run
})
