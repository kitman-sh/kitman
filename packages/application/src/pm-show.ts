import {
  type EntityId,
  type EntityKind,
  type EntityRef,
  idsNamedIn,
  PmFact,
  type ReadPmFact,
  tokenTotal,
  type TokenTotal
} from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  deploys,
  events,
  missions,
  pmRuns,
  questions,
  releases,
  repoBindings,
  runJournalActivities,
  runs,
  stepAttempts,
  taskReleases,
  tasks,
  visions
} from '@kitman/db'
import { entityRefsOf } from '@kitman/db/entity-refs'
import {
  readableMission,
  readableRunAs,
  readableTeam,
  readableVision,
  TeamReader,
  type TeamReaderValue
} from '@kitman/db/team-reader'
import { ActionEntry, type ActionSubjectType } from '@kitman-sh/sdk/loop'
import { and, desc, eq, getTableName, inArray, isNotNull, isNull, like, notLike, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { missionStatusChangedEvent } from './mission-events'
import { pmEventKeys } from './mission-event-names'
import { missionOfRun } from './mission-of-run'
import type { Transaction } from './program-journal'
import type { PmSubject } from './pm'
import { latestLoopOf, moveHeldBackIn, onDevVersion } from './program-run/pm-loop-upgrade'
import { unsettledStatuses } from './program-run/shared'

/** The Loop each PM Child Run runs. */
const pmMissionLoop = 'pm-mission'

export type PmState = 'off' | 'running' | 'paused'

/** An action of a PM: what it did as a typed fact, or `legacy` with its words when it recorded none this server knows. */
export type PmAction = Omit<ActionEntry, 'fact'> & {
  readonly runId: string
  readonly fact: ReadPmFact
  /** What each id in it names. */
  readonly refs: readonly EntityRef[]
}

export type PmSpend = {
  /** Tokens of the subject's PM Runs and of the Child Runs driving Missions the reader can see. */
  readonly tokens: TokenTotal
  /** Agent Step attempts of those Runs that ended with no token report; any makes the spend incomplete. */
  readonly unreportedAttempts: number
  /** Tasks released into those Missions while a PM Run of the subject was on. */
  readonly releasedTasks: number
  readonly perTask: (TokenTotal & { readonly incomplete: boolean }) | 'none yet'
}

/** Questions the subject's PM Runs asked or handed on to a person, and how the person who rates each rated them. */
export type PmInterruptions = {
  readonly asked: number
  readonly rated: number
  /** Rated as the rater's to decide. */
  readonly mine: number
}

/** A Run of the PM on now, with the Loop version it runs. */
export type PmRunVersion = {
  readonly runId: string
  readonly loop: string
  /** The Mission a Child Run drives. */
  readonly missionId?: string
  readonly version?: string
  /** The version its Loop resolves to now. */
  readonly latestVersion?: string
  /** It runs another version than its Loop resolves to now; it moves to it at its next turn unless `heldBack`. */
  readonly behind: boolean
  /** Why a Run behind does not move at its next turn. */
  readonly heldBack?: string
}

/** A Question whose PM turn passed its limit unanswered, went to people; its age is how long the turn waited. */
export type PmLapsedTurn = {
  readonly questionId: string
  readonly runId: string
  readonly askedAt: string
  readonly lapsedAt: string
  readonly ageSeconds: number
}

/** An active Mission with no Child Run driving it, or a paused one, while the PM is on, and since when. */
export type PmUndrivenMission = { readonly missionId: string; readonly name: string; readonly since: string }

export type PmShow = {
  readonly state: PmState
  readonly runId: string | null
  /** The PM Run and its Child Runs driving Missions the reader can see, while a PM is on. */
  readonly runs: readonly PmRunVersion[]
  /** The active Missions the reader can see that no Child Run drives, or only a paused one, while a PM is on. */
  readonly undrivenMissions: readonly PmUndrivenMission[]
  readonly actions: { readonly items: readonly PmAction[]; readonly nextCursor?: string }
  readonly lapsedTurns: readonly PmLapsedTurn[]
  readonly spend: PmSpend
  readonly interruptions: PmInterruptions
}

export type PmShowRequest = {
  readonly workspaceId: string
  readonly subject: PmSubject
  readonly cursor?: string | undefined
  readonly limit?: number | undefined
}

const defaultLimit = 50

const lapsedTurnLimit = 50

const zero: TokenTotal = { input: '0', output: '0', cached: '0' }

/** What the StepAttempts selected spent; as text, as a sum can pass what a JS number holds exactly. */
export const attemptSpend = {
  input: sql<string>`coalesce(sum(${stepAttempts.inputTokens}) FILTER (WHERE ${stepAttempts.tokensReported}), 0)::text`,
  output: sql<string>`coalesce(sum(${stepAttempts.outputTokens}) FILTER (WHERE ${stepAttempts.tokensReported}), 0)::text`,
  cached: sql<string>`coalesce(sum(${stepAttempts.cachedTokens}) FILTER (WHERE ${stepAttempts.tokensReported}), 0)::text`,
  unreported: sql<number>`(count(*) FILTER (WHERE ${stepAttempts.tokensReported} IS NOT TRUE AND (${stepAttempts.status} IN ('completed', 'failed') OR (${stepAttempts.status} = 'canceled' AND ${stepAttempts.startedAt} IS NOT NULL))))::int`
}

const invalidCursor = () => new ApplicationError('invalid_cursor', 'The cursor is invalid')

const ActionCursor = Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.Finite])

type JournalPosition = { readonly at: string; readonly runId: string; readonly name: string; readonly attempt: number }

const encodeCursor = (position: JournalPosition) =>
  Buffer.from(JSON.stringify([position.at, position.runId, position.name, position.attempt]), 'utf8').toString(
    'base64url'
  )

const decodeCursor = (cursor: string) =>
  Effect.try({
    try: () => decodeJsonStringSync(Buffer.from(cursor, 'base64url').toString('utf8')),
    catch: invalidCursor
  }).pipe(
    Effect.flatMap(payload => Schema.decodeUnknownEffect(ActionCursor)(payload)),
    Effect.mapError(invalidCursor)
  )

const unreadableRepository = (alias: string, reader: TeamReaderValue) =>
  sql`(${readableTeam(sql.raw(`${alias}.team_id`), reader)}) IS NOT TRUE`

/** Holds when the Release or Deploy row `alias` names, or its repository, is of a Team the reader may not see. */
const hiddenRecordOf = (alias: string, reader: TeamReaderValue) =>
  sql`((${readableTeam(sql.raw(`${alias}.team_id`), reader)}) IS NOT TRUE OR EXISTS (SELECT 1 FROM ${repoBindings} AS record_repository WHERE record_repository.id = ${sql.raw(alias)}.repo_binding_id AND ${unreadableRepository('record_repository', reader)}))`

/**
 * Holds when any of `ids` is a Task, Run, Release or Deploy the reader may not see. A Release or Release Set Run covers
 * the Runs it started, and a Run also the repositories it names and the Releases and Deploys it recorded.
 */
const namesHiddenWork = (ids: SQL, reader: TeamReaderValue) =>
  sql`(EXISTS (SELECT 1 FROM ${tasks} AS hidden_task WHERE hidden_task.id = ANY(${ids}) AND (${readableTeam(sql.raw('hidden_task.team_id'), reader)}) IS NOT TRUE) OR EXISTS (SELECT 1 FROM ${releases} AS hidden_release WHERE hidden_release.id = ANY(${ids}) AND ${hiddenRecordOf('hidden_release', reader)}) OR EXISTS (SELECT 1 FROM ${deploys} AS hidden_deploy WHERE hidden_deploy.id = ANY(${ids}) AND ${hiddenRecordOf('hidden_deploy', reader)}) OR EXISTS (WITH RECURSIVE covered(id) AS (SELECT named_run.id FROM ${runs} AS named_run WHERE named_run.id = ANY(${ids}) UNION SELECT named_release.run_id FROM ${releases} AS named_release WHERE named_release.id = ANY(${ids}) AND named_release.run_id IS NOT NULL UNION SELECT named_deploy.run_id FROM ${deploys} AS named_deploy WHERE named_deploy.id = ANY(${ids}) AND named_deploy.run_id IS NOT NULL UNION SELECT started.id FROM ${runs} AS started JOIN ${runs} AS starter ON starter.id = started.parent_run_id JOIN covered ON covered.id = starter.id WHERE starter.role = 'release' OR starter.loop_id IN ('release', 'release-set')) SELECT 1 FROM covered JOIN ${runs} AS hidden_run ON hidden_run.id = covered.id WHERE (${readableRunAs('hidden_run', reader)}) IS NOT TRUE OR EXISTS (SELECT 1 FROM ${repoBindings} AS run_repository WHERE run_repository.id IN (SELECT jsonb_path_query(hidden_run.input_json, 'lax $.repoBindingId') #>> '{}' UNION SELECT jsonb_path_query(hidden_run.input_json, 'lax $.repositories[*].repoBindingId') #>> '{}' UNION SELECT jsonb_path_query(hidden_run.context_json, 'lax $.repository.repoBinding.id') #>> '{}') AND ${unreadableRepository('run_repository', reader)}) OR EXISTS (SELECT 1 FROM ${releases} AS run_release WHERE run_release.run_id = hidden_run.id AND ${hiddenRecordOf('run_release', reader)}) OR EXISTS (SELECT 1 FROM ${deploys} AS run_deploy WHERE run_deploy.run_id = hidden_run.id AND ${hiddenRecordOf('run_deploy', reader)})))`

/** Holds when any of `ids` is a repository the reader may not see. */
const namesHiddenRepository = (ids: SQL, reader: TeamReaderValue) =>
  sql`EXISTS (SELECT 1 FROM ${repoBindings} AS hidden_repository WHERE hidden_repository.id = ANY(${ids}) AND ${unreadableRepository('hidden_repository', reader)})`

// A fact a newer Kit wrote must not drop its action, so it decodes apart from its entry.
const isJournaledAction = Schema.is(
  Schema.TaggedStruct('Success', {
    value: Schema.Struct({ ...ActionEntry.fields, fact: Schema.optionalKey(Schema.Unknown) })
  })
)

const decodeFact = Schema.decodeUnknownOption(PmFact)

type SubjectKinds = { readonly [Type in ActionSubjectType]?: EntityKind }

const subjectKinds: SubjectKinds = {
  mission: 'mission',
  vision: 'vision',
  task: 'task',
  run: 'run',
  // Its subject is the Release's Run.
  release: 'run'
}

const actionOf = ({ fact, ...entry }: Omit<ActionEntry, 'fact'> & { readonly fact?: unknown }) =>
  Option.match(decodeFact(fact), {
    onNone: () => ({ ...entry, reason: '', fact: { kind: 'legacy' as const, text: entry.reason } }),
    onSome: known => ({ ...entry, fact: known })
  })

const idsOf = ({ fact, subject, failure }: ReturnType<typeof actionOf>): readonly EntityId[] => {
  const kind = subjectKinds[subject.type]

  return [
    ...idsNamedIn(RuntimeType.toJsonObject(fact)),
    ...(kind === undefined ? [] : [{ kind, id: subject.id }]),
    ...(failure?.runId === undefined ? [] : [{ kind: 'run' as const, id: failure.runId }])
  ]
}

/** The subject as the reader may see it, with the PM Run that drives it now and where its PM Runs are recorded. */
const subjectOf = (tx: Transaction, workspaceId: string, subject: PmSubject) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    if (subject.kind === 'vision') {
      const [vision] = yield* tx
        .select({ pmRunId: visions.pmRunId })
        .from(visions)
        .where(
          and(eq(visions.id, subject.id), eq(visions.workspaceId, workspaceId), readableVision(visions.id, reader))
        )
        .limit(1)

      if (vision === undefined) return yield* new ApplicationNotFoundError('Vision not found')

      return { pmRunId: vision.pmRunId, own: eq(pmRuns.visionId, subject.id), drivers: eq(pmRuns.visionId, subject.id) }
    }

    const [mission] = yield* tx
      .select({ pmRunId: missions.pmRunId, visionId: missions.visionId, visionPmRunId: visions.pmRunId })
      .from(missions)
      .leftJoin(visions, and(eq(visions.id, missions.visionId), readableVision(visions.id, reader)))
      .where(
        and(eq(missions.id, subject.id), eq(missions.workspaceId, workspaceId), readableMission(missions.id, reader))
      )
      .limit(1)

    if (mission === undefined) return yield* new ApplicationNotFoundError('Mission not found')

    // A Mission in a Vision has no PM of its own: its Vision's PM Runs drive it, and their Child Runs for it are its.
    return {
      pmRunId: mission.visionId === null ? mission.pmRunId : mission.visionPmRunId,
      own: eq(pmRuns.missionId, subject.id),
      drivers:
        mission.visionId === null
          ? eq(pmRuns.missionId, subject.id)
          : or(eq(pmRuns.missionId, subject.id), eq(pmRuns.visionId, mission.visionId))
    }
  })

/** Since when each active Mission of `missionIds` has had no Child Run of the PM Run `pmRunId` driving it, longest first. */
const undrivenMissionsIn = (tx: Transaction, pmRunId: string | null, missionIds: readonly string[]) =>
  Effect.gen(function* () {
    if (pmRunId === null || missionIds.length === 0) return []

    const missionId = sql`${missions}.id`
    const lastDriverEnded = sql`(SELECT max(driver.completed_at) FROM ${runs} AS driver WHERE driver.parent_run_id = ${pmRunId} AND driver.loop_id = ${pmMissionLoop} AND driver.input_json->>'missionId' = ${missionId})`
    const lastActivated = sql`(SELECT max(activated.occurred_at) FROM ${events} AS activated WHERE activated.workspace_id = ${missions}.workspace_id AND activated.dedupe_scope = ${pmEventKeys(missionStatusChangedEvent, '', '').scope} || ${missionId} AND activated.payload_json->>'to' = 'active')`

    const rows = yield* tx
      .select({
        missionId: missions.id,
        name: missions.name,
        since:
          sql<string>`to_char(greatest(${lastDriverEnded}, ${lastActivated}, ${runs.pausedAt}, ${pmRuns.startedAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`.as(
            'since'
          )
      })
      .from(missions)
      .innerJoin(pmRuns, eq(pmRuns.runId, pmRunId))
      .leftJoin(runs, and(eq(runs.id, missions.pmChildRunId), inArray(runs.status, [...unsettledStatuses])))
      .where(
        and(
          inArray(missions.id, [...missionIds]),
          eq(missions.status, 'active'),
          or(isNull(runs.id), isNotNull(runs.pausedAt))
        )
      )
      .orderBy(sql`since`, missions.id)

    return rows satisfies readonly PmUndrivenMission[]
  })

const interruptionRun = alias(runs, 'interrupting_run')

/**
 * The PM interruptions the subject's own PM Runs and their Child Runs asked or handed on, and, for a Mission, those of
 * the pm-mission Child Runs that drove it. Attributed by the Run that made each, so a restarted PM or a Mission that
 * moved on keeps them where they were made. Counted only in Runs the reader can read, about Missions they can see.
 */
const interruptionsIn = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly subject: PmSubject
    readonly own: readonly string[]
    readonly drivers: readonly string[]
  }
) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader
    const { workspaceId, subject, own, drivers } = input

    const children =
      own.length === 0 && drivers.length === 0
        ? []
        : yield* tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              or(
                own.length === 0 ? undefined : inArray(runs.parentRunId, [...own]),
                subject.kind === 'mission' && drivers.length > 0
                  ? and(
                      inArray(runs.parentRunId, [...drivers]),
                      eq(runs.loopId, pmMissionLoop),
                      sql`${runs.inputJson}->>'missionId' = ${subject.id}`
                    )
                  : undefined
              )
            )

    const attributed = [...own, ...children.map(row => row.id)]

    if (attributed.length === 0) return { asked: 0, rated: 0, mine: 0 } satisfies PmInterruptions

    const aboutMission = sql`coalesce(${questions.pmMissionId}, ${interruptionRun.inputJson}->>'missionId', ${missionOfRun(questions.runId)})`

    const [counts] = yield* tx
      .select({
        asked: sql<number>`count(*)::int`,
        rated: sql<number>`count(${questions.pmRatedMine})::int`,
        mine: sql<number>`(count(*) FILTER (WHERE ${questions.pmRatedMine}))::int`
      })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .leftJoin(
        interruptionRun,
        eq(interruptionRun.id, sql`coalesce(${questions.handedOnByRunId}, ${questions.askedByRunId})`)
      )
      .where(
        and(
          eq(questions.workspaceId, workspaceId),
          or(inArray(questions.askedByRunId, attributed), inArray(questions.handedOnByRunId, attributed)),
          readableRunAs(getTableName(runs), reader),
          readableMission(aboutMission, reader)
        )
      )

    return { asked: counts?.asked ?? 0, rated: counts?.rated ?? 0, mine: counts?.mine ?? 0 } satisfies PmInterruptions
  })

/**
 * A Vision's or Mission's PM as the reader may see it: whether one is on, its actions newest first, and its token spend
 * total and per Task released while one was on. Spend, released Tasks and actions all count over the same Missions:
 * the Vision's the reader can see, or the Mission itself.
 */
export const showPmIn = (tx: Transaction, request: PmShowRequest) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader
    const { workspaceId, subject } = request
    const found = yield* subjectOf(tx, workspaceId, subject)
    const after = request.cursor === undefined ? undefined : yield* decodeCursor(request.cursor)
    const limit = request.limit ?? defaultLimit

    const readable = yield* tx
      .select({ id: missions.id })
      .from(missions)
      .where(
        and(
          eq(missions.workspaceId, workspaceId),
          subject.kind === 'vision' ? eq(missions.visionId, subject.id) : eq(missions.id, subject.id),
          readableMission(missions.id, reader)
        )
      )

    const missionIds = readable.map(row => row.id)

    const recorded = yield* tx
      .select({ runId: pmRuns.runId, own: sql<boolean>`${found.own}` })
      .from(pmRuns)
      .where(and(eq(pmRuns.workspaceId, workspaceId), found.drivers))

    const driverIds = recorded.map(row => row.runId)

    const children =
      driverIds.length === 0 || missionIds.length === 0
        ? []
        : yield* tx
            .select({ id: runs.id })
            .from(runs)
            .where(
              and(
                inArray(runs.parentRunId, driverIds),
                eq(runs.loopId, pmMissionLoop),
                inArray(sql<string>`${runs.inputJson}->>'missionId'`, missionIds)
              )
            )

    const counted = [...recorded.filter(row => row.own).map(row => row.runId), ...children.map(row => row.id)]

    const [spent] =
      counted.length === 0
        ? []
        : yield* tx
            .select(attemptSpend)
            .from(stepAttempts)
            .where(and(inArray(stepAttempts.runId, counted), isNotNull(stepAttempts.deferredName)))

    const tokens = tokenTotal([spent]) ?? zero
    const unreportedAttempts = spent?.unreported ?? 0

    const windowIds = recorded.filter(row => row.own || subject.kind === 'mission').map(row => row.runId)

    // released_at is UTC without a zone; a PM Run's window counts paused time too.
    const onWhile =
      windowIds.length === 0
        ? undefined
        : sql`EXISTS (SELECT 1 FROM ${pmRuns} AS pm_window WHERE pm_window.run_id IN (${sql.join(
            windowIds.map(runId => sql`${runId}`),
            sql`, `
          )}) AND (${taskReleases.releasedAt} AT TIME ZONE 'UTC') >= pm_window.started_at AND (pm_window.ended_at IS NULL OR (${taskReleases.releasedAt} AT TIME ZONE 'UTC') <= pm_window.ended_at))`

    const [released] =
      onWhile === undefined || missionIds.length === 0
        ? [{ count: 0 }]
        : yield* tx
            .select({ count: sql<number>`count(DISTINCT ${taskReleases.taskId})::int` })
            .from(taskReleases)
            .innerJoin(tasks, eq(tasks.id, taskReleases.taskId))
            .where(
              and(
                eq(taskReleases.workspaceId, workspaceId),
                inArray(taskReleases.missionId, missionIds),
                isNull(taskReleases.revertedAt),
                readableTeam(tasks.teamId, reader),
                onWhile
              )
            )

    const releasedTasks = released?.count ?? 0

    const entry = sql`${runJournalActivities.exitJson}->'value'`
    const entryAt = sql<string>`${entry}->>'at'`
    const position = sql`(${entryAt}, ${runJournalActivities.runId}, ${runJournalActivities.name}, ${runJournalActivities.attempt})`

    // A PM Run journals actions about every Mission it drives; only those about readable Missions show.
    const aboutReadableMission =
      missionIds.length === 0
        ? sql`${entry}->'subject'->>'type' IS DISTINCT FROM 'mission'`
        : sql`(${entry}->'subject'->>'type' IS DISTINCT FROM 'mission' OR ${entry}->'subject'->>'id' IN (${sql.join(
            missionIds.map(missionId => sql`${missionId}`),
            sql`, `
          )}))`

    const subjectType = sql`${entry}->'subject'->>'type'`
    const subjectId = sql`${entry}->'subject'->>'id'`
    const factText = sql`(SELECT string_agg(carried #>> '{}', ' ') FROM jsonb_path_query(${entry}->'fact', 'strict $.**') AS carried WHERE jsonb_typeof(carried) = 'string')`
    // A reason or fact names a Run, Task or Release by its id, as one of its words, whatever punctuation surrounds it.
    const subjectAndNamed = sql`array_append(regexp_split_to_array(concat_ws(' ', ${entry}->>'reason', ${factText}), '[^[:alnum:]_-]+'), ${subjectId})`

    // A Land that was not started names its repository only in its Step's name.
    const actionNamed = sql`(${subjectAndNamed} || regexp_split_to_array(${runJournalActivities.name}, '[^[:alnum:]_-]+'))`

    // A Child Run reads as its Delivery Owner, so it journals about work of private Teams this reader may not be in.
    const aboutReadableWork =
      reader === undefined
        ? undefined
        : sql`NOT ${namesHiddenWork(subjectAndNamed, reader)} AND NOT ${namesHiddenRepository(actionNamed, reader)} AND NOT (${entry}->>'kind' = 'gate_not_started' AND ${subjectType} = 'mission' AND EXISTS (SELECT 1 FROM ${missions} AS gated JOIN ${tasks} AS gate_task ON gate_task.id = gated.gate_task_id WHERE gated.id = ${subjectId} AND (${readableTeam(sql.raw('gate_task.team_id'), reader)}) IS NOT TRUE))`

    const journaled =
      counted.length === 0
        ? []
        : yield* tx
            .select({
              runId: runJournalActivities.runId,
              name: runJournalActivities.name,
              attempt: runJournalActivities.attempt,
              at: entryAt,
              exit: runJournalActivities.exitJson
            })
            .from(runJournalActivities)
            .where(
              and(
                inArray(runJournalActivities.runId, counted),
                like(runJournalActivities.name, 'action/%'),
                // Older pm-mission bundles journaled each Event they read as `action/event:<sequence>`; no PM action.
                notLike(runJournalActivities.name, 'action/event:%'),
                // Entries of a version this reader does not know are skipped.
                sql`${runJournalActivities.exitJson}->>'_tag' = 'Success'`,
                sql`${entry}->>'v' = '1'`,
                aboutReadableMission,
                aboutReadableWork,
                after === undefined
                  ? undefined
                  : sql`${position} < (${after[0]}, ${after[1]}, ${after[2]}, ${after[3]})`
              )
            )
            .orderBy(
              desc(entryAt),
              desc(runJournalActivities.runId),
              desc(runJournalActivities.name),
              desc(runJournalActivities.attempt)
            )
            .limit(limit + 1)

    const page = journaled.slice(0, limit)
    const last = journaled.length > limit ? page.at(-1) : undefined

    const taken = page.flatMap(row =>
      isJournaledAction(row.exit) ? [{ ...actionOf(row.exit.value), runId: row.runId }] : []
    )

    const refsOf = yield* entityRefsOf(tx, taken.flatMap(idsOf), { workspaceId, reader })
    const actions: readonly PmAction[] = taken.map(action => ({ ...action, refs: refsOf(idsOf(action)) }))

    const interruptions = yield* interruptionsIn(tx, {
      workspaceId,
      subject,
      own: recorded.filter(row => row.own).map(row => row.runId),
      drivers: driverIds
    })

    const [current] =
      found.pmRunId === null
        ? []
        : yield* tx.select({ pausedAt: runs.pausedAt }).from(runs).where(eq(runs.id, found.pmRunId)).limit(1)

    const state: PmState = found.pmRunId === null ? 'off' : current?.pausedAt != null ? 'paused' : 'running'

    const live =
      found.pmRunId === null
        ? []
        : yield* tx
            .select()
            .from(runs)
            .where(
              or(
                eq(runs.id, found.pmRunId),
                missionIds.length === 0
                  ? sql`false`
                  : and(
                      eq(runs.parentRunId, found.pmRunId),
                      eq(runs.loopId, pmMissionLoop),
                      inArray(runs.status, [...unsettledStatuses]),
                      inArray(sql<string>`${runs.inputJson}->>'missionId'`, missionIds)
                    )
              )
            )
            .orderBy(runs.createdAt, runs.id)

    const versions = yield* Effect.forEach(
      live.toSorted((left, right) => Number(right.id === found.pmRunId) - Number(left.id === found.pmRunId)),
      run =>
        Effect.gen(function* () {
          const latest = yield* latestLoopOf(tx, run)

          const latestVersion =
            latest !== undefined && RuntimeType.isJsonObject(latest.entry.manifest)
              ? latest.entry.manifest.version
              : undefined

          const missionId =
            run.id !== found.pmRunId && RuntimeType.isJsonObject(run.inputJson) ? run.inputJson.missionId : undefined

          const behind =
            latest !== undefined &&
            latest.entry.digest !== run.kitBundleDigest &&
            !(yield* onDevVersion(tx, run.kitVersionId))

          const heldBack = behind && latest !== undefined ? yield* moveHeldBackIn(tx, run, latest.entry) : undefined

          const shown: PmRunVersion = {
            runId: run.id,
            loop: run.loopId,
            ...(RuntimeType.isString(missionId) ? { missionId } : undefined),
            ...(run.loopVersion === null ? undefined : { version: run.loopVersion }),
            ...(RuntimeType.isString(latestVersion) ? { latestVersion } : undefined),
            behind,
            ...(heldBack === undefined ? undefined : { heldBack })
          }

          return shown
        })
    )

    const undrivenMissions = yield* undrivenMissionsIn(tx, found.pmRunId, missionIds)

    const lapsed =
      children.length === 0
        ? []
        : yield* tx
            .select({
              questionId: questions.id,
              runId: questions.runId,
              askedAt: questions.createdAt,
              lapsedAt: questions.pmTurnLapsedAt
            })
            .from(questions)
            .innerJoin(runs, eq(runs.id, questions.runId))
            .where(
              and(
                inArray(
                  questions.pmTurnRunId,
                  children.map(row => row.id)
                ),
                isNotNull(questions.pmTurnLapsedAt),
                reader === undefined ? undefined : readableRunAs('runs', reader)
              )
            )
            .orderBy(desc(questions.pmTurnLapsedAt), desc(questions.id))
            .limit(lapsedTurnLimit)

    const lapsedTurns = lapsed.flatMap(({ lapsedAt, askedAt, ...turn }) =>
      lapsedAt === null
        ? []
        : [
            {
              ...turn,
              askedAt: askedAt.toISOString(),
              lapsedAt: lapsedAt.toISOString(),
              ageSeconds: Math.round((lapsedAt.getTime() - askedAt.getTime()) / 1000)
            }
          ]
    )

    return {
      state,
      runId: found.pmRunId,
      runs: versions,
      undrivenMissions,
      actions: {
        items: actions,
        ...(last === undefined ? undefined : { nextCursor: encodeCursor(last) })
      },
      lapsedTurns,
      spend: {
        tokens,
        unreportedAttempts,
        releasedTasks,
        perTask:
          releasedTasks === 0
            ? 'none yet'
            : {
                input: (BigInt(tokens.input) / BigInt(releasedTasks)).toString(),
                output: (BigInt(tokens.output) / BigInt(releasedTasks)).toString(),
                cached: (BigInt(tokens.cached) / BigInt(releasedTasks)).toString(),
                incomplete: unreportedAttempts > 0
              }
      },
      interruptions
    } satisfies PmShow
  })
