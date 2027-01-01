import {
  isReleaseRun,
  journalEntryBytes,
  journalEntryMaxBytes,
  journalSuccess,
  type DeployedByRelease,
  type Run
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  changeRequests,
  missions,
  releases,
  repoBindings,
  runArtifacts,
  runs,
  teamDeliverySettings,
  teams,
  visions
} from '@kitman/db'
import {
  readableMission,
  readableRun,
  readableTeam,
  readableVision,
  runsReadByEveryReaderOfRun,
  type TeamReaderValue
} from '@kitman/db/team-reader'
import { and, desc, eq, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { deliveryOwnerOf } from '../notifications'
import type { Transaction } from '../program-journal'
import { failedReleaseDeployedBy, publicationsOf } from '../release-runs'
import { settledResultOf } from '../run-events'
import {
  admitIn,
  changeRequestNotFound,
  namedChangeRequest,
  refuseSecondRun,
  repoBindingNotFound,
  steerStarted,
  workspaceTask
} from './admission'
import { transcriptsArtifactKind } from './artifacts'
import { handledThroughOf } from './handled-through'
import { readerOf } from './missions'
import { newerVersionOf } from './pm-loop-upgrade'
import { type ProgramLease, type StoreContext, requireGranted, requireRunLease, unsettledStatuses } from './shared'

export type StartRunRequest = {
  /** The calling Run's Step, which a repeated start without an idempotency key finds its Run by. */
  readonly step: string
  readonly loop: string
  readonly input: JsonValue
  readonly purpose?: string
  /** Finds the Run any earlier start with the same key by a Run of the same Delivery Owner started, instead. */
  readonly idempotencyKey?: string
  readonly taskId?: string
  /** The Team a Run with no Task is in, whose privacy it takes; the calling Run's when left out. */
  readonly teamId?: string
  /** The Mission or Vision a Run with no Task works for. */
  readonly missionId?: string
  readonly visionId?: string
  /** Refuses the start with repo_binding_not_found unless its Team has an active default repository. */
  readonly defaultRepository?: boolean
  /** What the Run's first agent Step reads as a steer from its starter; a Run found by the key gets none. */
  readonly steer?: string
}

export type StartedRun = {
  readonly runId: string
  readonly status: Run['status']
  /** The Run that started it, which its `run.settled` is correlated by. */
  readonly startedByRunId?: string
}

export type RunResult = {
  readonly runId: string
  readonly loop: string
  readonly status: Run['status']
  readonly parentRunId?: string
  readonly startedByRunId?: string
  readonly taskId?: string
  readonly teamId?: string
  readonly input?: JsonValue
  readonly repoBindingId?: string
  /** What a Release Run, or the Release it continued, published, however it ended; `runId` names the Run that did. */
  readonly published?: {
    readonly runId: string
    readonly tag: string
    readonly revision?: string
    readonly previousTag?: string
    readonly url?: string
  }
  /** It published, in a Team the Delivery Owner may not see. */
  readonly publishedHidden?: true
  /** For a failed Release Run: the later Release that contains its merge revision and deployed to the same target. */
  readonly deployedBy?: DeployedByRelease
  readonly output?: JsonValue
  readonly outputTooLarge?: boolean
  readonly failure?: { readonly summary?: string; readonly code?: string }
  /** For the calling Run's own Child Run: the Event sequence up to which it dealt with what it read. */
  readonly handledThrough?: number
  /** For the calling Run's own Child Run: the version a new one would run, when that is not the one it ran. */
  readonly newerVersion?: string
}

export type RunArtifactRead = {
  readonly artifact?: {
    readonly artifactId: string
    readonly title: string
    readonly text: string
    readonly data?: JsonValue
  }
}

export interface StartedRunsStore {
  /**
   * Starts a top-level Run with the lease's Run's Delivery Owner, recording that Run as its starter; a start that
   * repeats the same Step, or the Delivery Owner's `idempotencyKey`, returns the Run it already started. A Delivery
   * Owner no longer in the Workspace, or who may no longer read that Run, is refused with not_found.
   */
  readonly startRun: (lease: ProgramLease, request: StartRunRequest) => Effect.Effect<StartedRun, Error>
  /** A Run the lease's Run's Delivery Owner may read, with its Output or failure once it settled. */
  readonly runResult: (lease: ProgramLease, request: { readonly runId: string }) => Effect.Effect<RunResult, Error>
  /**
   * The newest artifact of a kind a Run kept, never a read of other Runs' Transcripts. The Run is not found unless the
   * lease's Run's Delivery Owner, and everyone who may read the lease's Run, may read it.
   */
  readonly runArtifact: (
    lease: ProgramLease,
    request: { readonly runId: string; readonly kind: string }
  ) => Effect.Effect<RunArtifactRead, Error>
}

const startedRunOf = (row: typeof runs.$inferSelect): StartedRun => ({
  runId: row.id,
  status: row.status,
  ...(row.startedByRunId === null ? undefined : { startedByRunId: row.startedByRunId })
})

const ownerOf = (run: typeof runs.$inferSelect) => {
  const owner = deliveryOwnerOf(run)

  return owner === undefined
    ? Effect.fail(new ApplicationError('run_requester_missing', 'The calling Run has no Delivery Owner'))
    : Effect.succeed(owner)
}

const requireScopeSeen = (tx: Transaction, workspaceId: string, person: string, request: StartRunRequest) =>
  Effect.gen(function* () {
    if (request.teamId !== undefined) {
      const [seen] = yield* tx
        .select({ id: teams.id })
        .from(teams)
        .where(
          and(eq(teams.id, request.teamId), eq(teams.organizationId, workspaceId), readableTeam(teams.id, { person }))
        )
        .limit(1)

      if (seen === undefined) return yield* new ApplicationError('team_not_found', 'Team not found')
    }

    if (request.missionId !== undefined) {
      const [seen] = yield* tx
        .select({ id: missions.id })
        .from(missions)
        .where(
          and(
            eq(missions.id, request.missionId),
            eq(missions.workspaceId, workspaceId),
            readableMission(missions.id, { person })
          )
        )
        .limit(1)

      if (seen === undefined) return yield* new ApplicationNotFoundError('Mission not found')
    }

    if (request.visionId !== undefined) {
      const [seen] = yield* tx
        .select({ id: visions.id })
        .from(visions)
        .where(
          and(
            eq(visions.id, request.visionId),
            eq(visions.workspaceId, workspaceId),
            readableVision(visions.id, { person })
          )
        )
        .limit(1)

      if (seen === undefined) return yield* new ApplicationNotFoundError('Vision not found')
    }
  })

/** Refuses a Team with no active default repository the Delivery Owner can see. */
const requireDefaultRepository = (tx: Transaction, workspaceId: string, person: string, teamId: string | undefined) =>
  Effect.gen(function* () {
    const [found] =
      teamId === undefined
        ? []
        : yield* tx
            .select({ id: repoBindings.id })
            .from(teamDeliverySettings)
            .innerJoin(repoBindings, eq(repoBindings.id, teamDeliverySettings.defaultRepoBindingId))
            .where(
              and(
                eq(teamDeliverySettings.teamId, teamId),
                eq(repoBindings.workspaceId, workspaceId),
                eq(repoBindings.status, 'active'),
                readableTeam(repoBindings.teamId, { person })
              )
            )
            .limit(1)

    if (found === undefined)
      return yield* new ApplicationError(
        'repo_binding_not_found',
        'The Team has no active default RepoBinding to start the Run in'
      )
  })

/** A ChangeRequest the Input names, refused as not found unless `person` may see it and its repository. */
const readableChangeRequest = (tx: Transaction, workspaceId: string, person: string, changeRequestId: string) =>
  Effect.gen(function* () {
    const [found] = yield* tx
      .select({
        id: changeRequests.id,
        teamId: changeRequests.teamId,
        repository: { teamId: repoBindings.teamId, visibility: teams.visibility }
      })
      .from(changeRequests)
      .leftJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
      .leftJoin(teams, eq(teams.id, repoBindings.teamId))
      .where(
        and(
          eq(changeRequests.id, changeRequestId),
          eq(changeRequests.workspaceId, workspaceId),
          readableTeam(changeRequests.teamId, { person }),
          readableTeam(repoBindings.teamId, { person })
        )
      )
      .limit(1)

    return found ?? (yield* changeRequestNotFound(changeRequestId))
  })

/** A repository the Input names, refused as not found unless `person` may see it. */
const readableRepository = (tx: Transaction, workspaceId: string, person: string, repoBindingId: string) =>
  Effect.gen(function* () {
    const [found] = yield* tx
      .select({ teamId: repoBindings.teamId, visibility: teams.visibility })
      .from(repoBindings)
      .leftJoin(teams, eq(teams.id, repoBindings.teamId))
      .where(
        and(
          eq(repoBindings.id, repoBindingId),
          eq(repoBindings.workspaceId, workspaceId),
          readableTeam(repoBindings.teamId, { person })
        )
      )
      .limit(1)

    return found ?? (yield* repoBindingNotFound(repoBindingId))
  })

/** The repositories an Input names: its own `repoBindingId`, then each of its `repositories`, as a Release Set's does. */
const namedRepositories = (input: JsonValue) => {
  if (!RuntimeType.isJsonObject(input)) return []

  const listed = Array.isArray(input.repositories) ? input.repositories : []

  return [input, ...listed].flatMap(named =>
    RuntimeType.isJsonObject(named) && RuntimeType.isString(named.repoBindingId) ? [named.repoBindingId] : []
  )
}

/**
 * The Team a started Run works in: `ownTeamId`, its Task's, the one its start names or its starter's, else that of the ChangeRequest its Input
 * names, else the one Team of every repository it names. Refuses work `person` may not see, another Team's
 * ChangeRequest, whose Steps Kitman would refuse the Run, and a private Team's repository, named or a named
 * ChangeRequest's, which the Run would show to readers outside that Team.
 */
const teamForInput = (
  tx: Transaction,
  {
    workspaceId,
    person,
    ownTeamId,
    input
  }: {
    readonly workspaceId: string
    readonly person: string
    readonly ownTeamId: string | null
    readonly input: JsonValue
  }
) =>
  Effect.gen(function* () {
    const named = [namedChangeRequest(input), namedChangeRequest(input, 'mergedChangeRequestId')].filter(
      changeRequestId => changeRequestId !== undefined
    )

    const works = yield* Effect.forEach(named, changeRequestId =>
      readableChangeRequest(tx, workspaceId, person, changeRequestId)
    )

    const repositories = yield* Effect.forEach(new Set(namedRepositories(input)), repoBindingId =>
      readableRepository(tx, workspaceId, person, repoBindingId)
    )

    const [work] = works
    const [owner, ...otherOwners] = new Set(repositories.map(repository => repository.teamId))
    const repositoryTeamId = otherOwners.length === 0 ? owner : null
    const teamId = ownTeamId ?? (work === undefined ? repositoryTeamId : work.teamId) ?? null
    const elsewhere = works.find(changeRequest => changeRequest.teamId !== null && changeRequest.teamId !== teamId)

    if (elsewhere !== undefined)
      return yield* new ApplicationError(
        'step_refused',
        `ChangeRequest ${elsewhere.id} is another Team's than the Run would work in`
      )

    // A repository can move to a private Team after its ChangeRequests were recorded in another.
    const outside = [...repositories, ...works.map(changeRequest => changeRequest.repository)].some(
      repository => repository?.visibility === 'private' && repository.teamId !== teamId
    )

    if (outside)
      return yield* new ApplicationError(
        'step_refused',
        'The repository belongs to a private Team, and the Run would work outside that Team'
      )

    return teamId ?? undefined
  })

/** What a Release Run, or the Release it continued, published in its repository, as the reader may see it. */
const publishedBy = (tx: Transaction, row: typeof runs.$inferSelect, reader: TeamReaderValue) =>
  Effect.gen(function* () {
    if (!isReleaseRun(row)) return undefined

    const continues = RuntimeType.isJsonObject(row.inputJson) ? row.inputJson.continues : undefined
    const continued = RuntimeType.isJsonObject(continues) ? continues.runId : undefined

    const run = {
      id: row.id,
      repoBindingId: row.repoBindingId,
      continuedRunId: RuntimeType.isString(continued) ? continued : null
    }

    const { published, hidden } = (yield* publicationsOf(
      tx,
      row.workspaceId,
      [run],
      readableTeam(releases.teamId, reader)
    ))(run)

    return {
      ...(published === undefined ? undefined : { published }),
      ...(hidden ? { publishedHidden: true as const } : undefined)
    }
  })

/**
 * A Run in the lease's Run's Workspace that its Delivery Owner may read, and that `admits` when given, with the lease's
 * Run and that reader; any other is not found.
 */
const readRunOf = (tx: Transaction, lease: ProgramLease, runId: string, admits?: (callerId: string) => SQL) =>
  Effect.gen(function* () {
    const { run: caller } = yield* requireRunLease(tx, lease)
    const reader = yield* readerOf(tx, caller)

    if (!reader.member) return yield* new ApplicationNotFoundError(`Run ${runId} not found`)

    const [run] = yield* tx
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.workspaceId, caller.workspaceId),
          readableRun({ person: reader.person }),
          admits?.(caller.id)
        )
      )
      .limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError(`Run ${runId} not found`)

    return { run, caller, reader }
  })

/** What a parent reads of its settled Child Run to start a new one in its place. */
const replacementFacts = (tx: Transaction, row: typeof runs.$inferSelect) =>
  Effect.gen(function* () {
    const handledThrough = yield* handledThroughOf(tx, row)
    const newerVersion = yield* newerVersionOf(tx, row)

    return {
      ...(handledThrough === undefined ? undefined : { handledThrough }),
      ...(newerVersion === undefined ? undefined : { newerVersion })
    }
  })

const nonFailedReleaseOutputs = new Set([
  'deployed',
  'published',
  'already_released',
  'rejected',
  'gate_failed',
  'not_due',
  'nothing_to_release'
])

export const startedRunsStore = ({ db, noticed, redactorForIn, similarService }: StoreContext): StartedRunsStore => ({
  startRun: (lease, request) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const caller = yield* requireGranted(tx, lease, 'call')
          const owner = yield* ownerOf(caller)

          if (!(yield* readerOf(tx, caller)).member)
            return yield* new ApplicationNotFoundError("The Run's Delivery Owner is no longer in the Workspace")

          const startKey =
            request.idempotencyKey === undefined
              ? `run:${caller.id}:${request.step}`
              : `owner:${owner}:${request.idempotencyKey}`

          // Orders concurrent starts with one key, such as an old and a replacement PM's, so the second finds the first.
          yield* tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`start_run:${caller.workspaceId}:${startKey}`}, 0))`
          )

          const [started] = yield* tx
            .select({ run: runs, readable: sql<boolean>`${readableRun({ person: owner })}` })
            .from(runs)
            .where(and(eq(runs.workspaceId, caller.workspaceId), eq(runs.startKey, startKey)))
            .limit(1)

          if (started !== undefined)
            return started.readable
              ? startedRunOf(started.run)
              : yield* new ApplicationNotFoundError('The Run already started is not found')

          const task =
            request.taskId === undefined
              ? undefined
              : yield* workspaceTask(tx, caller.workspaceId, request.taskId, { person: owner, teamId: null })

          const taskId = task?.id

          if (taskId !== undefined) yield* refuseSecondRun(tx, taskId, caller)

          yield* requireScopeSeen(tx, caller.workspaceId, owner, request)

          const teamId = yield* teamForInput(tx, {
            workspaceId: caller.workspaceId,
            person: owner,
            ownTeamId: task?.teamId ?? request.teamId ?? caller.teamId,
            input: request.input
          })

          if (request.defaultRepository === true) yield* requireDefaultRepository(tx, caller.workspaceId, owner, teamId)

          const run = yield* admitIn(
            tx,
            {
              workspaceId: caller.workspaceId,
              ...(teamId === undefined ? undefined : { teamId }),
              loop: request.loop,
              input: request.input,
              actor: { actorType: 'human', actorId: owner },
              requestedByUserId: owner,
              ...(taskId === undefined ? undefined : { taskId }),
              ...(request.missionId === undefined ? undefined : { missionId: request.missionId }),
              ...(request.visionId === undefined ? undefined : { visionId: request.visionId }),
              ...(request.purpose === undefined ? undefined : { purpose: request.purpose }),
              startedBy: { runId: caller.id, startKey, granted: caller.grantedCapabilities ?? [] }
            },
            { redactorForIn, similar: similarService }
          )

          if (request.steer !== undefined) yield* steerStarted(tx, run.id, caller.id, request.steer)

          return { runId: run.id, status: run.status, startedByRunId: caller.id }
        })
      )
      .pipe(noticed),
  runResult: (lease, { runId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run: row, caller, reader } = yield* readRunOf(tx, lease, runId)
        const settled = !unsettledStatuses.includes(row.status)
        const published = yield* publishedBy(tx, row, { person: reader.person })
        const settledResult = settled ? yield* settledResultOf(tx, row) : undefined

        const deployedBy =
          settled &&
          isReleaseRun(row) &&
          (row.status !== 'completed' ||
            !(
              RuntimeType.isJsonObject(row.outputJson) &&
              RuntimeType.isString(row.outputJson.status) &&
              nonFailedReleaseOutputs.has(row.outputJson.status)
            ))
            ? yield* failedReleaseDeployedBy(tx, row, { person: reader.person })
            : undefined

        return {
          runId: row.id,
          loop: row.loopId,
          status: row.status,
          ...(row.parentRunId === null ? undefined : { parentRunId: row.parentRunId }),
          ...(row.startedByRunId === null ? undefined : { startedByRunId: row.startedByRunId }),
          ...(row.taskId === null ? undefined : { taskId: row.taskId }),
          ...(row.teamId === null ? undefined : { teamId: row.teamId }),
          ...(row.inputJson === null ? undefined : { input: row.inputJson }),
          ...(row.repoBindingId === null ? undefined : { repoBindingId: row.repoBindingId }),
          ...published,
          ...(deployedBy === undefined ? undefined : { deployedBy }),
          ...settledResult,
          ...(settled && row.parentRunId === caller.id ? yield* replacementFacts(tx, row) : undefined)
        }
      })
    ),
  runArtifact: (lease, { runId, kind }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* readRunOf(tx, lease, runId, runsReadByEveryReaderOfRun)

        if (kind === transcriptsArtifactKind)
          return yield* new ApplicationError('step_refused', "A read of other Runs' Transcripts is not handed on")

        const [row] = yield* tx
          .select({
            artifactId: runArtifacts.id,
            title: runArtifacts.title,
            text: runArtifacts.text,
            data: runArtifacts.dataJson
          })
          .from(runArtifacts)
          .where(and(eq(runArtifacts.runId, run.id), eq(runArtifacts.kind, kind)))
          .orderBy(desc(runArtifacts.createdAt), desc(runArtifacts.id))
          .limit(1)

        if (row === undefined) return {}

        const { data, ...kept } = row
        const read = { artifact: { ...kept, ...(data === null ? undefined : { data }) } }

        if (journalEntryBytes(journalSuccess(read)) > journalEntryMaxBytes)
          return yield* new ApplicationError(
            'step_refused',
            `Artifact ${row.artifactId} is too large to read into a Run`
          )

        return read
      })
    )
})
