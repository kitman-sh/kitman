import { CaptureProblem, CaptureRequest, MissingCapture, SurfaceBringUp, SurfaceRef } from '@kitman/core/surface'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DurableDeferred } from 'effect/workflow'
import { defaultVariantName } from '../surface'
import { RunFile } from './activities'
import { launch, StepFailed, takeStep } from './steps'

/**
 * What a `capture` came to: its whole request, with the variants it captured by name, whether the Surface came up, and
 * for each target in each variant its Run File or why it has none. Callers branch on `surface.status`, `stage`,
 * `cause` and `kind`, never on a `message` or `problem`.
 */
export const CaptureResult = Schema.Struct({
  request: Schema.Struct({
    surface: SurfaceRef,
    targets: CaptureRequest.fields.targets,
    variants: Schema.Array(Schema.String)
  }),
  surface: SurfaceBringUp,
  captures: Schema.Array(
    Schema.Union([
      Schema.Struct({
        target: Schema.String,
        variant: Schema.String,
        status: Schema.Literal('captured'),
        runFile: RunFile
      }),
      MissingCapture
    ])
  ),
  problems: Schema.Array(CaptureProblem)
})

export type CaptureResult = typeof CaptureResult.Type

export const captureDeferred = (step: string) =>
  DurableDeferred.make(`capture/${step}`, { success: CaptureResult, error: StepFailed })

const decodeRequest = Schema.decodeUnknownEffect(CaptureRequest)

/**
 * Captures `targets` of the Surface `ref` names, on a Runner and with no agent: it brings the Surface up from a checkout
 * at the ref's commit with its approved definition, runs its capture hook once for each of `variants`, keeps each file as
 * a Run File whose caption names the Surface, target and variant, and tears the Surface down. Without `variants` it
 * captures every one the Surface declares, or `default` when it declares none. Only the capture hook reads a `locator`.
 *
 * A Surface that does not come up, a target that could not be captured and a file Kitman refused to keep are in the
 * result, and do not fail the Step. A variant the Surface does not declare, a Surface with no capture hook, and one
 * whose approved definition no longer matches fail it. It needs the `surfaces` capability.
 */
export const capture = (
  name: string,
  ref: SurfaceRef,
  options: {
    readonly targets: readonly { readonly id: string; readonly locator: Schema.Json }[]
    readonly variants?: readonly string[]
  }
) =>
  takeStep(name, 'capture', 'surfaces', name =>
    Effect.gen(function* () {
      const deferred = captureDeferred(name)

      const request = yield* decodeRequest({
        surface: ref,
        targets: options.targets,
        ...(options.variants === undefined ? undefined : { variants: options.variants })
      }).pipe(Effect.mapError(error => new StepFailed({ step: name, reason: error.message })))

      yield* launch(deferred, (host, token) => host.startCapture({ step: name, ...request, token }))

      return yield* DurableDeferred.await(deferred)
    })
  )

/**
 * The variants a capture of `surface` runs its hook in: those `asked` for, else every one it declares, or `default` when
 * it declares none. `refused` says why it cannot be captured as asked.
 */
export const captureVariants = (
  surface: { readonly name: string; readonly hasCapture: boolean; readonly variants: readonly string[] },
  asked: readonly string[] | undefined
): { readonly variants: readonly string[] } | { readonly refused: string } => {
  if (!surface.hasCapture) return { refused: `it declares no capture hook. Add surfaces.${surface.name}.capture.` }

  const known = surface.variants.length === 0 ? [defaultVariantName] : surface.variants
  const variants = asked === undefined || asked.length === 0 ? known : [...new Set(asked)]
  const unknown = variants.filter(name => !known.includes(name))

  return unknown.length === 0
    ? { variants }
    : { refused: `it declares no variant ${unknown.join(', ')}. Name one of ${known.join(', ')}.` }
}
