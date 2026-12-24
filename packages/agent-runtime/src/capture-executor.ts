import {
  captureCaption,
  captureLimits,
  redactCredentials,
  RunFileRefused,
  type CaptureMissingCause,
  type CaptureProblem,
  type CaptureReport,
  type CaptureWorkUnit,
  type RunnerExecutionBackend,
  type WorkUnitOutcome
} from '@kitman/core'
import { programLease, rpcRunFiles, uploadRunFile } from '@kitman-sh/sdk/program'
import type { SurfaceCaptures } from '@kitman-sh/sdk/surface'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { runCheckouts, surfaceStateRoot, type GitCredentials } from './agent-step-executor'
import {
  bringUpApproved,
  failedBringUp,
  requireHostForSurfaces,
  StepSurfaceFailed,
  SurfaceNotUp,
  type StepSurfacesInput
} from './step-surfaces'
import { captureCalls, captureSurface } from './surface'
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
  work: CaptureWorkUnit,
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
  readonly gitCredentials?: GitCredentials
  readonly runFiles: CheckRunFiles
  readonly storage: HttpClient.HttpClient
}

/** Keeps each captured file as a Run File under the attempt's own lease; one Kitman refuses leaves its target missing. */
const kept = (input: CaptureExecutorInput, work: CaptureWorkUnit, captured: SurfaceCaptures) =>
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

/**
 * Runs a `capture` Step: it brings its Surface up on this Runner, captures the targets in each variant, tears the
 * Surface down, and keeps the files. A Surface that does not come up is reported, not failed; a lost lease reports
 * nothing. A Runner whose agents run in a sandbox refuses it, as the commit's code would run on its host.
 */
export const captureExecutor = (input: CaptureExecutorInput) => (work: CaptureWorkUnit) =>
  Effect.gen(function* () {
    const { surface: ref, targets } = work.capture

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
      const definition = yield* input.surfaces.approvedSurface(work, ref)
      const { variants } = yield* captureCalls(definition, work.capture.variants)
      const names = variants.map(({ name }) => name)

      if (targets.length * names.length > captureLimits.captures)
        return yield* new SurfaceCaptureRefused({
          surface: ref.name,
          reason: `${targets.length} targets in ${names.length} variants are over the ${captureLimits.captures} captures of one Step. Capture fewer in each Step.`
        })

      const reported = (report: Omit<CaptureReport, 'variants'>) =>
        ({
          status: 'completed',
          capture: { ...report, variants: names, problems: reportedProblems(report.problems) }
        }) satisfies WorkUnitOutcome

      const stateRoot = surfaceStateRoot(input.surfaces.rootDir)
      yield* fs.makeDirectory(stateRoot, { recursive: true })
      const outDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-captures-', directory: stateRoot })

      const captured = yield* bringUpApproved(
        input.surfaces,
        work,
        runCheckouts(input.surfaces.rootDir, input.gitCredentials),
        { ref, definition, index: 0 }
      ).pipe(
        Effect.flatMap(running =>
          captureSurface(running, { targets, variants: names, outDir }).pipe(
            Effect.catchTag('SurfaceHookMismatch', error =>
              Effect.succeed<SurfaceCaptures>({
                captures: missingInEach(work, names, 'tool_failed'),
                problems: names.map(variant => ({ variant, kind: 'tool_failed', message: error.message }))
              })
            )
          )
        ),
        Effect.scoped,
        Effect.result
      )

      if (Result.isSuccess(captured))
        return reported({ surface: { status: 'up' }, ...(yield* kept(input, work, captured.success)) })

      const error = captured.failure

      if (!(error instanceof SurfaceNotUp)) return yield* Effect.fail(error)

      return reported({
        surface: {
          status: 'not_up',
          stage: error.stage,
          problem: clipped(error.message, captureLimits.bringUpProblemChars)
        },
        captures: missingInEach(work, names, 'not_up'),
        problems: []
      })
    }).pipe(
      Effect.scoped,
      Effect.catch(error => Effect.succeed(isLeaseLost(error) ? { status: 'settled' as const } : failed(error)))
    )
  })
