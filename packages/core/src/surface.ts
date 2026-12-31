import * as Schema from 'effect/Schema'
import { Id } from './common'
import { encodeUnknownJsonStringSync } from './json'
import { canonicalSha256 } from './loop-version'
import { SecretName } from './secret'

const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000))

export const SurfaceName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))

const Names = Schema.Array(Text).check(Schema.isMaxLength(500))

const Commit = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u))

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))

/** A Surface's hook with the directory, from the checkout's root, it runs in; none for the root. */
export const SurfaceHook = Schema.Union([
  Schema.Struct({ module: Text, workingDirectory: Schema.optionalKey(Text) }),
  Schema.Struct({ command: Text, workingDirectory: Schema.optionalKey(Text) })
])

export type SurfaceHook = (typeof SurfaceHook)['Type']

/** A Surface as a Repository Profile resolves it: all a Runner needs to bring it up in a checkout. */
export const SurfaceDefinition = Schema.Struct({
  name: SurfaceName,
  address: Text,
  up: SurfaceHook,
  ready: Schema.optionalKey(SurfaceHook),
  prepare: Schema.optionalKey(SurfaceHook),
  capture: Schema.optionalKey(SurfaceHook),
  ports: Names,
  /** The Secrets its prepare hook names. */
  secrets: Names,
  variants: Schema.Record(Schema.String, Schema.JsonObject),
  postgres: Schema.Boolean,
  paths: Names,
  /** Its guide file, from the checkout's root. */
  guide: Schema.optionalKey(Text),
  skills: Names,
  /** The repository's `setup` command, which prepares a checkout for the Surface's hooks. */
  setup: Schema.optionalKey(Schema.Struct({ command: Text, workingDirectory: Schema.optionalKey(Text) }))
})

export type SurfaceDefinition = (typeof SurfaceDefinition)['Type']

export const surfaceDefinitionDigest = (definition: SurfaceDefinition) => canonicalSha256(definition)

export const SurfaceGuide = Schema.Struct({ path: Text, text: Schema.String })

/** Why a Surface was read without something it declares, such as a guide file that is not in the repository. */
export const DescribedSurfaceProblem = Schema.Struct({ surface: SurfaceName, path: Text, message: Text })

/** The commit a Run's Surfaces were read at, in the repository they are of. */
export const SurfaceBinding = Schema.Struct({ repoBindingId: Id, baseCommit: Commit })

export const DescribedSurface = Schema.Struct({
  name: SurfaceName,
  paths: Names,
  guide: Schema.NullOr(SurfaceGuide),
  /** Its variants' names. */
  variants: Names,
  hasCapture: Schema.Boolean,
  skills: Names,
  /** A digest of its resolved definition at the binding's `baseCommit`. */
  definitionDigest: Digest
})

export type DescribedSurface = (typeof DescribedSurface)['Type']

/** The approved Surfaces of a Run's repository, as the head of its target branch declares them. */
export const DescribedSurfaces = Schema.Struct({
  binding: SurfaceBinding,
  surfaces: Schema.Array(DescribedSurface),
  problems: Schema.Array(DescribedSurfaceProblem)
})

export type DescribedSurfaces = (typeof DescribedSurfaces)['Type']

/** A Surface to bring up from a checkout at `commit`, with the definition approved at `baseCommit`. */
export const SurfaceRef = Schema.Struct({
  name: SurfaceName,
  ...SurfaceBinding.fields,
  definitionDigest: Digest,
  commit: Commit
})

export type SurfaceRef = (typeof SurfaceRef)['Type']

const addressForm = /^https?:\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?$/iu

/** Where a deployed Surface answers: an http or https origin with an optional path, and nothing that can hold a credential. */
export const AddressUrl = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter(url =>
    addressForm.test(url) && URL.canParse(url)
      ? undefined
      : 'an address is an http or https origin with an optional path, and no query or credentials'
  )
)

/** A Surface already deployed at `url`, captured with the hook and definition approved at `baseCommit`. */
export const AddressRef = Schema.Struct({
  kind: Schema.Literal('address'),
  name: SurfaceName,
  ...SurfaceBinding.fields,
  definitionDigest: Digest,
  url: AddressUrl
})

export type AddressRef = (typeof AddressRef)['Type']

/** What a `capture` Step captures: a Surface its Runner brings up, or one deployed at an address. */
export const CapturedRef = Schema.Union([AddressRef, SurfaceRef])

export type CapturedRef = (typeof CapturedRef)['Type']

export const isAddressRef = (ref: CapturedRef): ref is AddressRef => 'kind' in ref

/** The Surface at the commit its Runner checks out: an address's is `baseCommit`, where its definition was approved. */
export const checkedOutSurface = (ref: CapturedRef): SurfaceRef =>
  isAddressRef(ref)
    ? {
        name: ref.name,
        repoBindingId: ref.repoBindingId,
        baseCommit: ref.baseCommit,
        definitionDigest: ref.definitionDigest,
        commit: ref.baseCommit
      }
    : ref

/** The code of a Step's failure when it was given an address where only a Surface Kitman brings up will do. */
export const surfaceAddressRefused = 'SurfaceAddressRefused'

/** The most Surfaces an agent Step is brought up. */
export const surfacesPerStep = 10

export const SurfaceRefs = Schema.Array(SurfaceRef).check(Schema.isMaxLength(surfacesPerStep))

/** Reads a repository's Surfaces, which of `surfaces` a change touches, or which of `files` it deletes. */
export const SurfacesSpec = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('describe') }),
  Schema.Struct({
    kind: Schema.Literal('changed'),
    from: Commit,
    to: Commit,
    surfaces: Schema.Array(Schema.Struct({ name: SurfaceName, paths: Names })).check(Schema.isMaxLength(100))
  }),
  Schema.Struct({ kind: Schema.Literal('deleted'), from: Commit, to: Commit, files: Names })
])

export type SurfacesSpec = (typeof SurfacesSpec)['Type']

/** What a Runner read for a `SurfacesSpec`. */
export const SurfacesReading = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('described'),
    baseCommit: Commit,
    surfaces: Schema.Array(Schema.Struct({ definition: SurfaceDefinition, guide: Schema.NullOr(SurfaceGuide) })).check(
      Schema.isMaxLength(100)
    ),
    problems: Schema.Array(DescribedSurfaceProblem).check(Schema.isMaxLength(100))
  }),
  Schema.Struct({ kind: Schema.Literal('changed'), surfaces: Schema.Array(SurfaceName) }),
  Schema.Struct({ kind: Schema.Literal('deleted'), files: Names })
])

export type SurfacesReading = (typeof SurfacesReading)['Type']

export type DescribedSurfacesReading = Extract<SurfacesReading, { readonly kind: 'described' }>

/** Why a Surface a Step names was not brought up, as the code of its failure. */
export const SurfaceRefusals = [
  'SurfaceDefinitionMismatch',
  'SurfaceBindingRefused',
  'SurfaceCommitRefused',
  'SurfaceNotDescribed',
  'SurfaceSandboxUnsupported'
] as const

/** Why Kitman gave no value for a Secret asked for to prepare a Surface. */
export const SurfaceSecretRefusals = ['SurfaceSecretNotApproved', 'secret_missing', 'secret_hosts_missing'] as const

export const SurfaceSecretNames = Schema.Array(SecretName).check(Schema.isMaxLength(500))

/** What a Runner may put into the environment of a Surface's prepare hook, and nowhere else. */
export const SurfacePrepareSecrets = Schema.Struct({
  values: Schema.Record(Schema.String, Schema.String),
  /** Each name asked for that has no value here. */
  refused: Schema.Array(
    Schema.Struct({ name: SecretName, code: Schema.Literals(SurfaceSecretRefusals), message: Schema.String })
  )
})

export type SurfacePrepareSecrets = (typeof SurfacePrepareSecrets)['Type']

/** How far bringing a Surface up got when it failed. */
export const SurfaceStage = Schema.Literals(['checkout', 'setup', 'services', 'up', 'ready', 'prepare'])

export type SurfaceStage = (typeof SurfaceStage)['Type']

/** Whether a Surface came up to be captured. `problem` is for people; nothing branches on it. */
export const SurfaceBringUp = Schema.Union([
  Schema.Struct({ status: Schema.Literal('up') }),
  Schema.Struct({ status: Schema.Literal('not_up'), stage: SurfaceStage, problem: Schema.String })
])

export type SurfaceBringUp = (typeof SurfaceBringUp)['Type']

/** Why a target has no Run File: its capture hook's cause, a file Kitman refused to keep, or a Surface that was not up. */
export const CaptureMissingCause = Schema.Literals([
  'not_found',
  'tool_failed',
  'unsupported',
  'upload_refused',
  'not_up'
])

export type CaptureMissingCause = (typeof CaptureMissingCause)['Type']

export const CaptureProblem = Schema.Struct({
  target: Schema.optionalKey(Schema.String),
  /** None for a problem of the Surface in every variant. */
  variant: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(['not_found', 'tool_failed', 'unsupported', 'page_error', 'upload_refused']),
  /** For people; nothing branches on it. */
  message: Schema.String
})

export type CaptureProblem = (typeof CaptureProblem)['Type']

/** What keeps a capture's result, with its request, under the journal's cap for one entry. */
export const captureLimits = {
  targets: 100,
  captures: 300,
  locatorChars: 48_000,
  problems: 150,
  problemChars: 300,
  bringUpProblemChars: 4_000
} as const

const SurfaceCaptureTarget = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  /** Read by the Surface's capture hook alone. */
  locator: Schema.Json
})

/** A capture of a Surface as it was at a review base: with the definition that commit declares, not the ref's digest. */
const CaptureBaseline = Schema.Struct({
  /** Files, from the repository's root, deleted from the checkout before its `setup`. */
  remove: Schema.Array(Text).check(Schema.isMaxLength(500), Schema.isUnique())
})

/** What a `capture` or `captureBaseline` Step captures of a Surface; every declared variant when it names none. */
export const CaptureRequest = Schema.Struct({
  surface: CapturedRef,
  targets: Schema.Array(SurfaceCaptureTarget).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(captureLimits.targets),
    Schema.makeFilter(targets =>
      new Set(targets.map(({ id }) => id)).size === targets.length ? undefined : 'each target needs an id of its own'
    ),
    Schema.makeFilter(targets =>
      encodeUnknownJsonStringSync(targets.map(({ locator }) => locator)).length <= captureLimits.locatorChars
        ? undefined
        : `the locators together are over ${captureLimits.locatorChars} characters`
    )
  ),
  variants: Schema.optionalKey(Schema.Array(SurfaceName).check(Schema.isMinLength(1), Schema.isUnique())),
  baseline: Schema.optionalKey(CaptureBaseline)
})

export type CaptureRequest = (typeof CaptureRequest)['Type']

/** A capture as Kitman keeps it, with the definition its Runner read at a baseline's commit; null when it declares none. */
export type RecordedCapture = CaptureRequest & { readonly baseDefinition?: SurfaceDefinition | null }

/** What was asked of a capture, without what its Runner read. */
export const requestedCapture = ({ baseDefinition: _read, ...request }: RecordedCapture): CaptureRequest => request

/** What a Runner may capture a baseline with: which value of each Secret its prepare hook names is set, never the value. */
export const ApprovedBaseline = Schema.Struct({ secretVersions: Schema.Record(Schema.String, Schema.String) })

export type ApprovedBaseline = (typeof ApprovedBaseline)['Type']

const captureOf = { target: Schema.String, variant: Schema.String }

export const MissingCapture = Schema.Struct({
  ...captureOf,
  status: Schema.Literal('missing'),
  cause: CaptureMissingCause
})

/** What a Runner reports of a capture: each captured target's Run File, by id, in each of `variants`. */
export const CaptureReport = Schema.Struct({
  variants: Schema.Array(SurfaceName).check(Schema.isMinLength(1)),
  surface: SurfaceBringUp,
  captures: Schema.Array(
    Schema.Union([Schema.Struct({ ...captureOf, status: Schema.Literal('captured'), fileId: Id }), MissingCapture])
  ).check(Schema.isMaxLength(captureLimits.captures)),
  problems: Schema.Array(CaptureProblem).check(Schema.isMaxLength(captureLimits.problems))
})

export type CaptureReport = (typeof CaptureReport)['Type']

export const captureCaption = (capture: {
  readonly surface: string
  readonly target: string
  readonly variant: string
}) => `Surface ${capture.surface}, target ${capture.target}, variant ${capture.variant}`

/** The failures of a Surface a Step was to use, by their error class or refusal code. */
export const SurfaceFailureClasses = [
  ...SurfaceRefusals,
  ...SurfaceSecretRefusals,
  'capability_denied',
  'SurfaceCaptureRefused',
  'SurfaceUpFailed',
  'SurfaceNotReady',
  'SurfacePrepareFailed',
  'SurfaceLost'
] as const

export type SurfaceRefusal = (typeof SurfaceRefusals)[number]
