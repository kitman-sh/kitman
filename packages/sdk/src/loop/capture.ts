import {
  CapturedRef,
  captureLimits,
  CaptureProblem,
  CaptureRequest,
  isAddressRef,
  MissingCapture,
  surfaceAddressRefused,
  SurfaceBringUp,
  type CaptureReport,
  type SurfaceRef
} from '@kitman/core/surface'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DurableDeferred } from 'effect/workflow'
import { defaultVariantName } from '../surface'
import { RunFile } from './activities'
import { launch, StepFailed, takeStep } from './steps'

export { captureLimits }

/**
 * What a `capture` came to: its whole request, with the variants it captured by name, whether the Surface came up, and
 * for each target in each variant its Run File or why it has none. Callers branch on `surface.status`, `stage`,
 * `cause` and `kind`, never on a `message` or `problem`.
 */
export const CaptureResult = Schema.Struct({
  request: Schema.Struct({
    surface: CapturedRef,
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

/** Has a Runner capture `asked` for the Step `name`, and waits for what it came to. */
const taken = (name: string, asked: CaptureRequest) =>
  Effect.gen(function* () {
    const deferred = captureDeferred(name)

    const request = yield* decodeRequest(asked).pipe(
      Effect.mapError(error => new StepFailed({ step: name, reason: error.message }))
    )

    yield* launch(deferred, (host, token) => host.startCapture({ step: name, ...request, token }))

    return yield* DurableDeferred.await(deferred)
  })

/**
 * Captures `targets` of the Surface `ref` names, on a Runner and with no agent: it brings the Surface up from a checkout
 * at the ref's commit with its approved definition, runs its capture hook once for each of `variants`, keeps each file as
 * a Run File whose caption names the Surface, target and variant, and tears the Surface down. Without `variants` it
 * captures every one the Surface declares, or `default` when it declares none. Only the capture hook reads a `locator`.
 *
 * A Surface that does not come up, a target that could not be captured and a file Kitman refused to keep are in the
 * result, and do not fail the Step. A variant the Surface does not declare, a Surface with no capture hook, and one
 * whose approved definition no longer matches fail it. It needs the `surfaces` capability.
 *
 * For a `surfaceAddress` it brings nothing up: it checks `baseCommit` out, runs `setup` and then only the capture hook,
 * with the ref's `url` as its `address` and an empty state directory, and no Secret is read. Its `surface` is `up` once
 * `setup` succeeded, and otherwise `not_up` at `checkout` or `setup`.
 */
export const capture = (
  name: string,
  ref: CapturedRef,
  options: {
    readonly targets: readonly { readonly id: string; readonly locator: Schema.Json }[]
    readonly variants?: readonly string[]
  }
) =>
  takeStep(name, 'capture', 'surfaces', name =>
    taken(name, {
      surface: ref,
      targets: options.targets,
      ...(options.variants === undefined ? undefined : { variants: options.variants })
    })
  )

/**
 * Captures what `shots` asked for, as it was at `commit`: the review base the caller pinned, a full SHA on the Run's
 * target branch. A later push to that branch changes nothing. The Runner checks `commit` out into a worktree of its own
 * and brings the Surface up as that commit declares it, beside whatever else is up. `remove` names files, from the
 * repository's root, deleted there before `setup`; one that does not exist at `commit` fails the Step.
 *
 * It gives what `capture` does. A target the base lacks is missing, a base that does not come up is in `surface`, and
 * a Surface the base does not declare leaves every target missing with one problem; none of them fails the Step. A
 * Runner that captured the same baseline of the same repository before keeps those files, and brings nothing up. Shots of
 * a `surfaceAddress` have no base, and fail the Step with the code `SurfaceAddressRefused`. It needs the `surfaces`
 * capability.
 */
export const captureBaseline = (
  name: string,
  shots: Pick<CaptureResult, 'request'>,
  options: { readonly at: 'base'; readonly commit: string; readonly remove?: readonly string[] }
) =>
  takeStep(name, 'capture', 'surfaces', name => {
    const { surface } = shots.request

    return isAddressRef(surface)
      ? new StepFailed({
          step: name,
          code: surfaceAddressRefused,
          reason: `Surface ${surface.name} at ${surface.url} has no baseline: Kitman does not bring up what is deployed at an address. Give it the shots of a surface().`
        })
      : taken(name, {
          ...shots.request,
          surface: { ...surface, baseCommit: options.commit, commit: options.commit },
          baseline: { remove: [...new Set(options.remove)] }
        })
  })

/** What a baseline comes to when its commit does not declare the Surface: each target missing, and one problem. */
export const undeclaredBaseline = (
  surface: Pick<SurfaceRef, 'name' | 'commit'>,
  targets: CaptureRequest['targets'],
  variants: readonly string[]
) => {
  const message = `The repository declares no Surface ${surface.name} at ${surface.commit}`

  return {
    surface: { status: 'not_up', stage: 'checkout', problem: message },
    captures: variants.flatMap(variant =>
      targets.map(({ id }) => ({ target: id, variant, status: 'missing' as const, cause: 'not_found' as const }))
    ),
    problems: [{ kind: 'not_found', message }]
  } satisfies Omit<CaptureReport, 'variants'>
}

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
