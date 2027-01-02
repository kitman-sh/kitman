import {
  SurfaceFailureClasses,
  type AddressRef,
  type AgentStepWorkUnit,
  type CaptureWorkUnit,
  type RunnerExecutionBackend,
  type SurfaceDefinition,
  type SurfacePrepareSecrets,
  type SurfaceRef,
  type SurfaceStage,
  type WorkUnitFailureClass
} from '@kitman/core'
import { programLease } from '@kitman-sh/sdk/program'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Match from 'effect/Match'
import type * as Path from 'effect/Path'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import type { ChildProcessSpawner } from 'effect/process'
import { ForgeUnreachable, surfaceStateRoot, type RunCheckouts } from './agent-step-executor'
import type { StartCheckPostgres } from './check-postgres'
import { reservedSecretRefusal } from './reserved-secrets'
import { surfaceProcessEnvironment, surfacesWorkUnitId, type WorkProcesses } from './step-processes'
import { bringUpSurface, type RunningSurface, type SurfaceAt } from './surface'
import { surfaceReadyTimeoutVariable, type SurfaceLost } from './surface-errors'
import { tempDirectoryScoped } from './temp-directory'
import { setUpLocalCheckout } from './verification-executor'

const isSurfaceFailureClass = Schema.is(Schema.Literals(SurfaceFailureClasses))

/** A Surface a Step was given could not be used, with the class its failure is reported as. */
export class StepSurfaceFailed extends Data.TaggedError('StepSurfaceFailed')<{
  readonly message: string
  readonly failureClass?: WorkUnitFailureClass
}> {}

/** A Surface that did not come up, with how far it got. */
export class SurfaceNotUp extends Data.TaggedError('SurfaceNotUp')<{
  readonly stage: SurfaceStage
  readonly cause: Error
}> {
  override get message() {
    return this.cause.message
  }
}

export type SurfaceStepWork = Pick<AgentStepWorkUnit, 'id' | 'runId' | 'lease'>

/** What a Step's agent is told of its Surfaces, and what fails once one of them is no longer up. */
export type StepSurfaces = {
  readonly notes: readonly string[]
  readonly lost: Effect.Effect<never, SurfaceLost>
}

/** Brings up the Surfaces a Step was given, each from its own checkout, for the attempt's scope. */
export type BringUpStepSurfaces = (
  work: AgentStepWorkUnit,
  refs: readonly SurfaceRef[],
  checkouts: RunCheckouts,
  backend: RunnerExecutionBackend | undefined
) => Effect.Effect<
  StepSurfaces,
  StepSurfaceFailed | ForgeUnreachable,
  Scope.Scope | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
>

/** Asks Kitman, under the Step's lease, for the approved definition of a Surface it was given. */
export const rpcApprovedSurface =
  (rpc: Pick<RunnerRpcClient, 'approvedSurface'>) => (work: SurfaceStepWork, ref: SurfaceRef) =>
    rpc.approvedSurface({ lease: programLease(work), ref })

/** Asks Kitman, under the Step's lease, for the Secrets a Surface's prepare hook gets. */
export const rpcSurfacePrepareSecrets =
  (rpc: Pick<RunnerRpcClient, 'surfacePrepareSecrets'>) =>
  (work: SurfaceStepWork, ref: SurfaceRef, names: readonly string[]) =>
    rpc.surfacePrepareSecrets({ lease: programLease(work), ref, names })

/** Asks Kitman, under the Step's lease, whether the commit of a baseline may be checked out. */
export const rpcCheckBaseline = (rpc: Pick<RunnerRpcClient, 'checkBaseline'>) => (work: SurfaceStepWork) =>
  rpc.checkBaseline({ lease: programLease(work) })

/** Asks Kitman, under the Step's lease, to approve a baseline by the definition read at its commit. */
export const rpcApproveBaseline =
  (rpc: Pick<RunnerRpcClient, 'approveBaseline'>) => (work: SurfaceStepWork, definition: SurfaceDefinition | null) =>
    rpc.approveBaseline({ lease: programLease(work), definition })

const refusedSecrets = (failureClass: WorkUnitFailureClass, message: string) =>
  new SurfaceNotUp({ stage: 'prepare', cause: new StepSurfaceFailed({ failureClass, message }) })

/** The values of the Secrets the approved definition names; one refused leaves the Surface not up, naming it. */
const prepareSecrets = <E extends Error>(
  ref: SurfaceRef,
  names: readonly string[],
  resolve: Effect.Effect<SurfacePrepareSecrets, E>
) =>
  Effect.gen(function* () {
    if (names.length === 0) return {}

    const reserved = reservedSecretRefusal(names)

    if (reserved !== undefined)
      return yield* refusedSecrets('SurfacePrepareFailed', `Surface ${ref.name} could not be prepared: ${reserved}`)

    const { values, refused } = yield* resolve
    const [first] = refused

    if (first !== undefined)
      return yield* refusedSecrets(
        first.code,
        `Surface ${ref.name} could not be prepared: ${refused.map(({ message }) => message).join(' ')}`
      )

    return values
  })

/** The failure of a Step whose Surface could not be used, under the class `error` names. */
export const failedBringUp = (ref: Pick<SurfaceRef, 'name'>, error: Error) => {
  const failure = Predicate.hasProperty(error, 'code')
    ? error.code
    : Predicate.hasProperty(error, '_tag')
      ? error._tag
      : undefined

  return isSurfaceFailureClass(failure)
    ? new StepSurfaceFailed({ message: error.message, failureClass: failure })
    : new StepSurfaceFailed({ message: `Surface ${ref.name} could not be brought up: ${error.message}` })
}

const surfacesNote = (running: readonly RunningSurface[]) =>
  [
    'Kitman brought these Surfaces up for this Step alone, each from a checkout of its own that your changes do not reach. They stop when the Step ends:',
    ...running.map(
      ({ surface, address, stateDir }) => `- ${surface.name}: address ${address}, state directory ${stateDir}`
    )
  ].join('\n')

export type StepSurfacesInput = {
  readonly rootDir: string
  readonly approvedSurface: (work: SurfaceStepWork, ref: SurfaceRef) => Effect.Effect<SurfaceDefinition, Error>
  readonly prepareSecrets: (
    work: SurfaceStepWork,
    ref: SurfaceRef,
    names: readonly string[]
  ) => Effect.Effect<SurfacePrepareSecrets, Error>
  readonly postgres?: StartCheckPostgres
  /** Stops what a Surface's setup left running; found by their environment alone by default. */
  readonly processes?: WorkProcesses
}

/** Fails unless `backend` is the host: a Surface is code of a branch, which runs only where agents may too. */
export const requireHostForSurfaces = (names: readonly string[], backend: RunnerExecutionBackend, reason: string) =>
  backend === 'host'
    ? Effect.void
    : new StepSurfaceFailed({
        failureClass: 'SurfaceSandboxUnsupported',
        message: `Surface ${names.join(', ')} cannot be brought up ${reason}`
      })

const hookStages = { up: 'up', ready: 'ready', prepare: 'prepare', capture: 'prepare' } as const

const stageOf = (error: Effect.Error<ReturnType<typeof bringUpSurface>>) =>
  Match.value(error).pipe(
    Match.withReturnType<SurfaceStage>(),
    Match.tag('SurfaceUpFailed', () => 'up'),
    Match.tag('SurfaceNotReady', () => 'ready'),
    Match.tag('SurfaceSettingInvalid', ({ setting }) =>
      setting === surfaceReadyTimeoutVariable ? 'ready' : 'prepare'
    ),
    Match.tag('SurfacePrepareFailed', 'SurfaceSecretMissing', () => 'prepare'),
    Match.tag('SurfaceHookFailed', 'SurfaceHookMismatch', 'SurfaceHookOutputInvalid', ({ hook }) => hookStages[hook]),
    Match.orElse(() => 'services')
  )

const notUpAt = (stage: SurfaceStage) => Effect.mapError((cause: Error) => new SurfaceNotUp({ stage, cause }))

type RepositoryStepWork = SurfaceStepWork & Pick<CaptureWorkUnit, 'repoBinding'>

/** A worktree of the attempt's own at `commit`, removed with the scope; `index` tells an attempt's Surfaces apart. */
export const surfaceCheckout = (work: RepositoryStepWork, checkouts: RunCheckouts, commit: string, index = 0) =>
  checkouts
    .hold(work.repoBinding, commit)
    .pipe(
      Effect.andThen(
        checkouts.checkout(
          { runId: work.runId, id: `${work.id}-surface-${index}`, baseRevision: commit },
          work.repoBinding,
          undefined,
          { removeOnClose: true }
        )
      ),
      notUpAt('checkout')
    )

const setUpCheckout = (
  input: StepSurfacesInput,
  work: SurfaceStepWork,
  definition: SurfaceDefinition,
  checkout: string
) =>
  setUpLocalCheckout({
    checkout,
    setup: definition.setup,
    workUnitId: surfacesWorkUnitId(work.id),
    processes: input.processes
  }).pipe(notUpAt('setup'))

/**
 * Brings a Surface up on this Runner's host for the scope, from the worktree `checkedOut` gives once the Secrets
 * it is prepared with are there. Its processes are marked as the attempt's, so whatever its scope leaves is found when the
 * attempt ends or the Runner starts again.
 */
export const bringUpIn = <E, R>(
  input: StepSurfacesInput,
  work: SurfaceStepWork,
  { ref, definition }: { readonly ref: SurfaceRef; readonly definition: SurfaceDefinition },
  checkedOut: Effect.Effect<string, E, R>
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const stateRoot = surfaceStateRoot(input.rootDir)

    yield* Effect.orDie(fs.makeDirectory(stateRoot, { recursive: true }))

    const secrets = yield* prepareSecrets(ref, definition.secrets, input.prepareSecrets(work, ref, definition.secrets))
    const checkout = yield* checkedOut

    yield* setUpCheckout(input, work, definition, checkout)

    return yield* bringUpSurface({
      surface: definition,
      checkout,
      secrets,
      postgres: input.postgres,
      stateRoot,
      environment: surfaceProcessEnvironment(work.lease.leaseOwnerId, work.id)
    }).pipe(Effect.mapError(cause => new SurfaceNotUp({ stage: stageOf(cause), cause })))
  })

/** Brings a Surface up from a checkout of its own at the ref's commit, for the scope. */
export const bringUpApproved = (
  input: StepSurfacesInput,
  work: RepositoryStepWork,
  checkouts: RunCheckouts,
  surface: { readonly ref: SurfaceRef; readonly definition: SurfaceDefinition; readonly index: number }
) => bringUpIn(input, work, surface, surfaceCheckout(work, checkouts, surface.ref.commit, surface.index))

/**
 * A Surface where it is deployed, for its capture hook alone: a checkout of the ref's `baseCommit` that `setup` prepared,
 * and an empty state directory, both for the scope. It starts none of the Surface's other hooks or services.
 */
export const surfaceAtAddress = (
  input: StepSurfacesInput,
  work: RepositoryStepWork,
  checkouts: RunCheckouts,
  { ref, definition }: { readonly ref: AddressRef; readonly definition: SurfaceDefinition }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const stateRoot = surfaceStateRoot(input.rootDir)
    const checkout = yield* surfaceCheckout(work, checkouts, ref.baseCommit)

    yield* setUpCheckout(input, work, definition, checkout)
    yield* fs.makeDirectory(stateRoot, { recursive: true })
    const stateDir = yield* tempDirectoryScoped(fs, { prefix: 'kitman-surface-', directory: stateRoot })

    return {
      surface: definition,
      checkout,
      address: ref.url,
      stateDir,
      variables: {
        ...surfaceProcessEnvironment(work.lease.leaseOwnerId, work.id),
        KITMAN_SURFACE_ADDRESS: ref.url,
        KITMAN_SURFACE_STATE: stateDir
      }
    } satisfies SurfaceAt
  })

/** Brings each Surface up with the definition Kitman approved, never the one its checkout declares. */
export const stepSurfaces =
  (input: StepSurfacesInput): BringUpStepSurfaces =>
  (work, refs, checkouts, backend) =>
    Effect.gen(function* () {
      yield* requireHostForSurfaces(
        refs.map(({ name }) => name),
        backend ?? 'host',
        `for a Step whose agent runs in ${backend}: a Surface runs on the Runner's host, which that agent does not reach`
      )

      const bringUp = (ref: SurfaceRef, index: number) =>
        Effect.gen(function* () {
          const definition = yield* input.approvedSurface(work, ref)
          const { repoBinding } = work

          if (repoBinding?.id !== ref.repoBindingId)
            return yield* new StepSurfaceFailed({
              failureClass: 'SurfaceBindingRefused',
              message: `Surface ${ref.name} is of repository ${ref.repoBindingId}, not the Step's`
            })

          return yield* bringUpApproved(input, { ...work, repoBinding }, checkouts, { ref, definition, index })
        }).pipe(
          Effect.mapError(error => (error instanceof SurfaceNotUp ? error.cause : error)),
          Effect.mapError(error =>
            error instanceof ForgeUnreachable || error instanceof StepSurfaceFailed ? error : failedBringUp(ref, error)
          )
        )

      const running = yield* Effect.forEach(refs, bringUp)

      return {
        notes: [surfacesNote(running)],
        lost: Effect.raceAllFirst(running.map(({ lost }) => lost))
      }
    })
