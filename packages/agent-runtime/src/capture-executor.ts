import {
  captureCaption,
  captureLimits,
  checkedOutSurface,
  isAddressRef,
  redactCredentials,
  RunFileRefused,
  surfaceDefinitionDigest,
  type ApprovedBaseline,
  type CaptureMissingCause,
  type CaptureProblem,
  type CaptureWorkUnit,
  type MissingCapture,
  type AddressRef,
  type RunnerExecutionBackend,
  type SurfaceBringUp,
  type SurfaceDefinition,
  type SurfaceRef,
  type WorkUnitOutcome
} from '@kitman/core'
import { programLease, rpcRunFiles, uploadRunFile } from '@kitman-sh/sdk/program'
import { captureVariants, undeclaredBaseline } from '@kitman-sh/sdk/loop/internal'
import { defaultVariantName, type SurfaceCaptures } from '@kitman-sh/sdk/surface'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { runCheckouts, surfaceStateRoot, workUnitCredentials, type ForgeAccess } from './agent-step-executor'
import type { CaptureCache } from './capture-cache'
import { gitAt } from './checkout-git'
import { readSurfaces } from './repository-profile'
import {
  bringUpApproved,
  bringUpIn,
  failedBringUp,
  requireHostForSurfaces,
  StepSurfaceFailed,
  surfaceAtAddress,
  surfaceCheckout,
  SurfaceNotUp,
  type StepSurfacesInput,
  type SurfaceStepWork
} from './step-surfaces'
import { captureCalls, captureSurface, type SurfaceAt } from './surface'
import { SurfaceCaptureRefused } from './surface-errors'
import { tempDirectoryScoped } from './temp-directory'
import type { CheckRunFiles } from './verification-executor'

const isRunFileRefused = Schema.is(RunFileRefused)

const isLeaseLost = (error: Error) => Predicate.hasProperty(error, 'code') && error.code === 'stale_lease'

const clipped = (text: string, chars: number) => redactCredentials(text).slice(0, chars)

/** The problems a report holds: page errors, which are evidence only, are the first left out. */
const reportedProblems = (problems: readonly CaptureProblem[]) =>
  [...problems.filter(({ kind }) => kind !== 'page_error'), ...problems.filter(({ kind }) => kind === 'page_error')]
    .slice(0, captureLimits.problems)
    .map(problem => ({ ...problem, message: clipped(problem.message, captureLimits.problemChars) }))

const missingInEach = <Cause extends CaptureMissingCause>(
  work: Pick<CaptureWorkUnit, 'capture'>,
  variants: readonly string[],
  cause: Cause
) =>
  variants.flatMap(variant =>
    work.capture.targets.map(({ id }) => ({ target: id, variant, status: 'missing' as const, cause }))
  )

/** A file name for each capture of an attempt, no two alike though their ids differ only in what a name cannot hold. */
const captureNames = () => {
  const taken = new Set<string>()
  const plain = (text: string) => text.replaceAll(/[^\w.-]+/gu, '-').slice(0, 60)

  return (parts: readonly string[], fileExtension: string) => {
    const base = parts.map(plain).join('-')
    const extension = plain(fileExtension)
    let name = `${base}${extension}`

    for (let count = 2; taken.has(name); count++) name = `${base}-${count}${extension}`

    taken.add(name)

    return name
  }
}

type CaptureExecutorInput = {
  readonly surfaces: StepSurfacesInput
  /** Where the Runner runs its agents now. */
  readonly sandbox: () => RunnerExecutionBackend
  readonly forgeAccess?: ForgeAccess
  /** Fails unless Kitman lets the commit of a `captureBaseline` Step be checked out and its config read. */
  readonly checkBaseline: (work: SurfaceStepWork) => Effect.Effect<void, Error>
  /** Approves a `captureBaseline` Step's baseline by what its commit declares; null when that is no such Surface. */
  readonly approveBaseline: (
    work: SurfaceStepWork,
    definition: SurfaceDefinition | null
  ) => Effect.Effect<ApprovedBaseline, Error>
  /** The baselines this Runner captured before. */
  readonly cache: CaptureCache
  readonly runFiles: CheckRunFiles
  readonly storage: HttpClient.HttpClient
}

/** What a capture came to before its files are kept: each target's file, by its path here, or why it has none. */
type Taken = {
  readonly surface: SurfaceBringUp
  readonly captures: readonly (SurfaceCaptures['captures'][number] | (typeof MissingCapture)['Type'])[]
  readonly problems: readonly CaptureProblem[]
}

/** Keeps each captured file as a Run File under the attempt's own lease; one Kitman refuses leaves its target missing. */
const kept = (input: CaptureExecutorInput, work: CaptureWorkUnit, captured: Pick<Taken, 'captures' | 'problems'>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const files = rpcRunFiles(input.runFiles, programLease(work))
    const surface = work.capture.surface.name
    const nameOf = captureNames()
    const problems: CaptureProblem[] = []

    const captures = yield* Effect.forEach(captured.captures, capture =>
      Effect.gen(function* () {
        if (capture.status === 'missing') return capture

        const { target, variant } = capture

        const uploaded = yield* uploadRunFile(files, {
          step: work.stepKey,
          name: nameOf([surface, target, variant], path.extname(capture.file)),
          path: capture.file,
          caption: captureCaption({ surface, target, variant }),
          contentType: capture.mediaType
        }).pipe(
          Effect.map(file =>
            file.status === 'available'
              ? { fileId: file.id }
              : { refused: 'storage holds bytes that do not match its size, digest or type' }
          ),
          Effect.catchIf(isRunFileRefused, refusal => Effect.succeed({ refused: refusal.message }))
        )

        if ('fileId' in uploaded) return { target, variant, status: 'captured' as const, fileId: uploaded.fileId }

        problems.push({
          target,
          variant,
          kind: 'upload_refused',
          message: `Kitman did not keep the capture of ${target}: ${uploaded.refused}`
        })

        return { target, variant, status: 'missing' as const, cause: 'upload_refused' as const }
      })
    )

    return { captures, problems: [...captured.problems, ...problems] }
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, input.storage),
    Effect.mapError(error =>
      isLeaseLost(error)
        ? error
        : new StepSurfaceFailed({
            message: `Surface ${work.capture.surface.name} was captured, but its files could not be kept: ${error.message}`
          })
    )
  )

type Shooting = {
  readonly input: CaptureExecutorInput
  readonly work: CaptureWorkUnit
  readonly variants: readonly string[]
  readonly outDir: string
}

/** Captures the targets in each variant from a Surface that is up; a module that is no hook fails all of them. */
const shot = ({ work, variants, outDir }: Shooting, at: SurfaceAt) =>
  captureSurface(at, { targets: work.capture.targets, variants, outDir }).pipe(
    Effect.catchTag('SurfaceHookMismatch', error =>
      Effect.succeed<SurfaceCaptures>({
        captures: missingInEach(work, variants, 'tool_failed'),
        problems: variants.map(variant => ({ variant, kind: 'tool_failed', message: error.message }))
      })
    )
  )

const checkoutsOf = (input: CaptureExecutorInput, work: Parameters<ForgeAccess>[0]) =>
  runCheckouts(input.surfaces.rootDir, workUnitCredentials(input.forgeAccess, work))

const takenAtRef = (shooting: Shooting, ref: SurfaceRef, definition: SurfaceDefinition) => {
  const { input, work } = shooting

  return bringUpApproved(input.surfaces, work, checkoutsOf(input, work), {
    ref,
    definition,
    index: 0
  }).pipe(
    Effect.flatMap(running => shot(shooting, running)),
    Effect.map((captured): Taken => ({ surface: { status: 'up' }, ...captured }))
  )
}

/** Captures the Surface where it is deployed, bringing nothing up; it counts as up once its checkout is set up. */
const takenAtAddress = (shooting: Shooting, ref: AddressRef, definition: SurfaceDefinition) => {
  const { input, work } = shooting

  return surfaceAtAddress(input.surfaces, work, checkoutsOf(input, work), { ref, definition }).pipe(
    Effect.flatMap(at => shot(shooting, at)),
    Effect.map((captured): Taken => ({ surface: { status: 'up' }, ...captured }))
  )
}

/** Fails naming each of `files` that is not a file of `commit`. */
const requireFilesAt = (checkout: string, surface: string, commit: string, files: readonly string[]) =>
  Effect.gen(function* () {
    const absent = yield* Effect.filter(files, file =>
      gitAt(checkout)('cat-file', '-t', `${commit}:${file}`).pipe(
        Effect.map(type => type.trim() !== 'blob'),
        Effect.orElseSucceed(() => true)
      )
    )

    if (absent.length > 0)
      return yield* new SurfaceCaptureRefused({
        surface,
        reason: `remove names ${absent.join(', ')}, which is no file of the repository at ${commit}.`
      })
  })

/** Whether every target was captured or is truly not there, so that capturing it again would give the same. */
const isSettled = ({ captures, problems }: SurfaceCaptures) =>
  captures.every(capture => capture.status === 'captured' || capture.cause !== 'tool_failed') &&
  problems.every(({ kind }) => kind !== 'tool_failed')

/**
 * Captures the Surface as its base commit declares it, or finds what this Runner captured of the same baseline before.
 * A variant or capture hook that commit does not declare leaves its targets missing, as the change may have added it.
 */
const takenAtBase = (shooting: Shooting, asked: SurfaceRef, remove: readonly string[]) =>
  Effect.gen(function* () {
    const { input, work, variants, outDir } = shooting
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { targets } = work.capture
    const { commit } = asked

    yield* input.checkBaseline(work)

    const checkout = yield* surfaceCheckout(work, checkoutsOf(input, work), commit)
    const read = yield* readSurfaces(checkout, work.repoBinding.pathPrefix)
    const definition = read.surfaces.find(surface => surface.definition.name === asked.name)?.definition
    const { secretVersions } = yield* input.approveBaseline(work, definition ?? null)

    yield* requireFilesAt(checkout, asked.name, commit, remove)

    if (definition === undefined) return undeclaredBaseline(asked, targets, variants) satisfies Taken

    const known = captureVariants(
      { name: asked.name, hasCapture: definition.capture !== undefined, variants: Object.keys(definition.variants) },
      undefined
    )

    const declared = 'refused' in known ? [] : variants.filter(variant => known.variants.includes(variant))
    const undeclared = variants.filter(variant => !declared.includes(variant))

    const lacking = (variant: string) =>
      'refused' in known
        ? `Surface ${asked.name} at ${commit}: ${known.refused}`
        : `Surface ${asked.name} declares no variant ${variant} at ${commit}`

    const undeclaredProblems = undeclared.map(variant => ({
      variant,
      kind: 'unsupported' as const,
      message: lacking(variant)
    }))

    const [nothingDeclared] = declared.length === 0 ? undeclaredProblems : []

    if (nothingDeclared !== undefined)
      return {
        surface: { status: 'not_up', stage: 'checkout', problem: nothingDeclared.message },
        captures: missingInEach(work, undeclared, 'unsupported'),
        problems: undeclaredProblems
      } satisfies Taken

    const withUndeclared = (captured: SurfaceCaptures): Taken => ({
      surface: { status: 'up' },
      captures: [...captured.captures, ...missingInEach(work, undeclared, 'unsupported')],
      problems: [...captured.problems, ...undeclaredProblems]
    })

    const key = {
      workspaceId: work.workspaceId,
      repoBindingId: work.repoBinding.id,
      commit,
      definition,
      secretVersions,
      targets,
      variants: declared,
      remove
    }

    const isKeyed = definition.secrets.every(name => secretVersions[name] !== undefined)
    const found = isKeyed ? yield* input.cache.find(key, path.join(outDir, 'cached')) : undefined

    if (found !== undefined) return withUndeclared(found)

    for (const file of remove) yield* fs.remove(path.join(checkout, file))

    const running = yield* bringUpIn(
      input.surfaces,
      work,
      { ref: { ...asked, baseCommit: commit, definitionDigest: surfaceDefinitionDigest(definition) }, definition },
      Effect.succeed(checkout)
    )

    const captured = yield* shot({ ...shooting, variants: declared }, running)

    if (isKeyed && isSettled(captured)) yield* input.cache.keep(key, captured, running.exposed)

    return withUndeclared(captured)
  })

/**
 * Runs a `capture` or `captureBaseline` Step: it brings its Surface up on this Runner, unless it is deployed at an
 * address, captures the targets in each variant, tears the Surface down, and keeps the files. A Surface that does not
 * come up is reported, not failed; a lost lease reports nothing. A Runner whose agents run in a sandbox refuses it, as
 * the commit's code would run on its host.
 */
export const captureExecutor = (input: CaptureExecutorInput) => (work: CaptureWorkUnit) =>
  Effect.gen(function* () {
    const { surface: captured, targets, baseline } = work.capture
    const ref = checkedOutSurface(captured)

    const failed = (error: Error) => {
      const { message, failureClass } = error instanceof StepSurfaceFailed ? error : failedBringUp(ref, error)

      return {
        status: 'failed',
        failureSummary: clipped(message, 4_000),
        ...(failureClass === undefined ? undefined : { failureClass })
      } satisfies WorkUnitOutcome
    }

    return yield* Effect.gen(function* () {
      const sandbox = input.sandbox()

      yield* requireHostForSurfaces(
        [ref.name],
        sandbox,
        `to be captured: it runs on the Runner's host, and this Runner runs its Steps in ${sandbox}`
      )

      const fs = yield* FileSystem.FileSystem
      const definition = baseline === undefined ? yield* input.surfaces.approvedSurface(work, ref) : undefined

      const names =
        definition === undefined
          ? (work.capture.variants ?? [defaultVariantName])
          : (yield* captureCalls(definition, work.capture.variants)).variants.map(({ name }) => name)

      if (targets.length * names.length > captureLimits.captures)
        return yield* new SurfaceCaptureRefused({
          surface: ref.name,
          reason: `${targets.length} targets in ${names.length} variants are over the ${captureLimits.captures} captures of one Step. Capture fewer in each Step.`
        })

      const stateRoot = surfaceStateRoot(input.surfaces.rootDir)
      yield* fs.makeDirectory(stateRoot, { recursive: true })
      const outDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-captures-', directory: stateRoot })
      const shooting = { input, work, variants: names, outDir }

      const taken = yield* (
        definition === undefined
          ? takenAtBase(shooting, ref, baseline?.remove ?? [])
          : isAddressRef(captured)
            ? takenAtAddress(shooting, captured, definition)
            : takenAtRef(shooting, ref, definition)
      ).pipe(
        Effect.scoped,
        Effect.catchIf(
          error => error instanceof SurfaceNotUp,
          (error): Effect.Effect<Taken> =>
            Effect.succeed({
              surface: {
                status: 'not_up',
                stage: error.stage,
                problem: clipped(error.message, captureLimits.bringUpProblemChars)
              },
              captures: missingInEach(work, names, 'not_up'),
              problems: []
            })
        )
      )

      const { captures, problems } = yield* kept(input, work, taken)

      return {
        status: 'completed',
        capture: { surface: taken.surface, captures, variants: names, problems: reportedProblems(problems) }
      } satisfies WorkUnitOutcome
    }).pipe(
      Effect.scoped,
      Effect.catch(error => Effect.succeed(isLeaseLost(error) ? { status: 'settled' as const } : failed(error)))
    )
  })
