import {
  claimCapabilities,
  DefaultRunnerHeartbeatStaleAfterSeconds,
  defaultRunnerSettings,
  environmentWorkOf,
  harnessesThatCanRun,
  loginNeeds,
  offeredChoice,
  runnerOwnershipFromStorage,
  choicesThatCanRun,
  ProviderHarnessId,
  servesSelectedTeams,
  ToollessHarnessIds,
  vmLoginsOf,
  type AgentChoice,
  type Run,
  type StepNeeds
} from '@kitman/core'
import {
  kitVersions,
  members,
  runnerLogins,
  runnerTeamGrants,
  runnerReplicas,
  runners,
  runnerWorkspaceAttachments,
  runs,
  runVerifications,
  teamMembers,
  teams
} from '@kitman/db'
import { readableTeam } from '@kitman/db/team-reader'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import {
  and,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  notExists,
  or,
  sql,
  type SQL,
  type SQLWrapper
} from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'
import { readSubscriptionsBlockedBy } from './subscription-policy'

/**
 * `exists`, looked up for each row of the outer query: OFFSET 0 keeps Postgres from joining or hashing what `query`
 * reads, which would have a claim read the rows of every Workspace.
 */
export const existsPerRow = (query: SQLWrapper) => sql<boolean>`EXISTS (${query} OFFSET 0)`

/** The Work Unit `workUnitId` names is a `resolveRevisions` Step, which holds none of a Runner's slots. */
export const resolvesRevisions = (workUnitId: AnyPgColumn | SQL) =>
  existsPerRow(sql`
    SELECT 1 FROM ${runVerifications}
    WHERE ${runVerifications.id} = ${workUnitId}
      AND ${runVerifications.resolveJson} IS NOT NULL
  `)

/**
 * The Work Unit `workUnitId` names is a `resolveRevisions`, `profileChange` or `releaseBuild` Step, which takes none of
 * a Runner's slots.
 */
export const takenBesideSlots = (workUnitId: AnyPgColumn | SQL) =>
  existsPerRow(sql`
    SELECT 1 FROM ${runVerifications}
    WHERE ${runVerifications.id} = ${workUnitId}
      AND (
        ${runVerifications.resolveJson} IS NOT NULL
        OR ${runVerifications.profileChangeJson} IS NOT NULL
        OR ${runVerifications.releaseBuildJson} IS NOT NULL
      )
  `)

/** Runner `runnerId` takes any work, rather than only what its role names. */
export const takesAnyWork = (runnerId: string) => sql<boolean>`NOT EXISTS (
  SELECT 1 FROM ${runners} AS claiming WHERE claiming.id = ${runnerId} AND claiming.role IS NOT NULL
)`

/** A personal Runner its owner attached to Workspace `workspaceId`, while the owner is a member there. */
export const attachedToWorkspace = (tx: Pick<Transaction, 'select'>, workspaceId: string) =>
  and(
    eq(runners.scopeKind, 'personal'),
    exists(
      tx
        .select({ runnerId: runnerWorkspaceAttachments.runnerId })
        .from(runnerWorkspaceAttachments)
        .innerJoin(
          members,
          and(
            eq(members.organizationId, runnerWorkspaceAttachments.workspaceId),
            eq(members.userId, runners.ownerUserId)
          )
        )
        .where(
          and(
            eq(runnerWorkspaceAttachments.runnerId, runners.id),
            eq(runnerWorkspaceAttachments.workspaceId, workspaceId)
          )
        )
    )
  )

/** Team `teamId` is none, or one `ownerUserId` can read. */
export const teamReadableBy = (teamId: AnyPgColumn, ownerUserId: SQL | string) => sql`(${teamId} IS NULL OR NOT EXISTS (
      SELECT 1 FROM ${teams} AS attached_team
      WHERE attached_team.id = ${teamId}
        AND attached_team.visibility = 'private'
        AND NOT EXISTS (
          SELECT 1 FROM ${teamMembers} AS attached_team_member
          WHERE attached_team_member.team_id = attached_team.id AND attached_team_member.user_id = ${ownerUserId}
        )
    ))`

/** For the Runner the alias `runner` names: a personal one serves only Teams its owner can read, in every Workspace. */
const ownerMayRead = (runner: 'lease_holder' | 'serving', teamId: AnyPgColumn) =>
  sql`(${sql.raw(runner)}.scope_kind <> 'personal' OR ${teamReadableBy(teamId, sql.raw(`${runner}.owner_user_id`))})`

/**
 * Whether personal Runner `runnerId` of `ownerUserId` serves work of `work`'s Run in a Workspace the owner attached it
 * to: one they requested, in no Team or one they can read, while they are a member there. Read in the statement that
 * uses it, so a detach or a lost membership counts at once.
 */
export const attachedWork = (
  runnerId: SQL | string,
  ownerUserId: SQL | string,
  work: { readonly workspaceId: AnyPgColumn; readonly teamId: AnyPgColumn; readonly runId: AnyPgColumn }
) => sql`EXISTS (
  SELECT 1
  FROM ${runnerWorkspaceAttachments} AS attachment
  JOIN ${members} AS attached_member
    ON attached_member.organization_id = attachment.workspace_id AND attached_member.user_id = ${ownerUserId}
  JOIN ${runs} AS attached_run ON attached_run.id = ${work.runId}
  WHERE attachment.runner_id = ${runnerId}
    AND attachment.workspace_id = ${work.workspaceId}
    AND attached_run.trigger_json->'metadata'->>'requestedByUserId' = ${ownerUserId}
    AND ${teamReadableBy(work.teamId, ownerUserId)}
)`

/**
 * Whether the Runner holding a Work Unit's lease still serves it: the Work Unit is in the Runner's own Workspace, or
 * `attachedWork` of its owner.
 */
export const leaseHolderServes = (work: {
  readonly leaseOwnerId: AnyPgColumn
  readonly workspaceId: AnyPgColumn
  readonly teamId: AnyPgColumn
  readonly runId: AnyPgColumn
}) => sql`EXISTS (
  SELECT 1 FROM ${runners} AS lease_holder
  WHERE lease_holder.id = ${work.leaseOwnerId}
    AND (
      (lease_holder.workspace_id = ${work.workspaceId} AND ${ownerMayRead('lease_holder', work.teamId)})
      OR (
        lease_holder.scope_kind = 'personal'
        AND ${attachedWork(sql`lease_holder.id`, sql`lease_holder.owner_user_id`, work)}
      )
    )
)`

/**
 * Whether the Runner holding an embedding Work Unit's lease still serves it: the Work Unit is in the Runner's own
 * Workspace, or in a Workspace its owner attached that personal Runner to while still a member and able to read the
 * Team. Embedding Work Units have `run_id IS NULL`, so this does not join `runs`.
 */
export const embeddingHolderServes = (work: {
  readonly leaseOwnerId: AnyPgColumn
  readonly workspaceId: AnyPgColumn
  readonly teamId: AnyPgColumn
}) => sql`EXISTS (
  SELECT 1 FROM ${runners} AS lease_holder
  WHERE lease_holder.id = ${work.leaseOwnerId}
    AND (
      (lease_holder.workspace_id = ${work.workspaceId} AND ${ownerMayRead('lease_holder', work.teamId)})
      OR (
        lease_holder.scope_kind = 'personal'
        AND EXISTS (
          SELECT 1
          FROM ${runnerWorkspaceAttachments} AS attachment
          JOIN ${members} AS attached_member
            ON attached_member.organization_id = attachment.workspace_id
            AND attached_member.user_id = lease_holder.owner_user_id
          WHERE attachment.runner_id = lease_holder.id
            AND attachment.workspace_id = ${work.workspaceId}
            AND ${teamReadableBy(work.teamId, sql`lease_holder.owner_user_id`)}
        )
      )
    )
)`

/** `servesTeam` in SQL, for the Runner the alias `serving` names; without `teamId`, whether it serves any Team at all. */
const servingTeam = (teamId?: AnyPgColumn) => sql`(
  ${teamId === undefined ? sql`serving.scope_kind = 'team'` : sql`serving.scope_team_id = ${teamId}`}
  OR serving.team_access_mode = 'all'
  OR (serving.team_access_mode = 'selected' AND EXISTS (
    SELECT 1 FROM ${runnerTeamGrants} AS team_grant
    WHERE team_grant.runner_id = serving.id ${teamId === undefined ? sql`` : sql`AND team_grant.team_id = ${teamId}`}
  ))
)`

/**
 * Whether Runner `runnerId` serves the Team Run `work` names: in its own Workspace one of a Team it serves, elsewhere
 * `attachedWork` of its owner. Never a Run in no Team.
 */
export const runnerServesTeamRun = (
  runnerId: string,
  work: { readonly workspaceId: AnyPgColumn; readonly teamId: AnyPgColumn; readonly runId: AnyPgColumn }
) => sql`(${work.teamId} IS NOT NULL AND EXISTS (
  SELECT 1 FROM ${runners} AS serving
  WHERE serving.id = ${runnerId}
    AND (
      (serving.workspace_id = ${work.workspaceId} AND ${servingTeam(work.teamId)} AND ${ownerMayRead('serving', work.teamId)})
      OR (
        serving.scope_kind = 'personal'
        AND ${attachedWork(sql`serving.id`, sql`serving.owner_user_id`, work)}
      )
    )
))`

/**
 * Whether Runner `runnerId` may serve a Run in the RepoBinding: in its own Workspace one of a Team it serves, or of no
 * Team while it serves any Run; elsewhere while it is attached there, one its owner can read.
 */
export const runnerServesRepository = (
  runnerId: SQL | string,
  repository: { readonly workspaceId: AnyPgColumn; readonly teamId: AnyPgColumn }
) => sql`EXISTS (
  SELECT 1 FROM ${runners} AS serving
  WHERE serving.id = ${runnerId}
    AND (
      (serving.workspace_id = ${repository.workspaceId} AND ${ownerMayRead('serving', repository.teamId)} AND CASE
        WHEN ${repository.teamId} IS NOT NULL THEN ${servingTeam(repository.teamId)}
        ELSE serving.scope_kind = 'personal' OR ${servingTeam()}
      END)
      OR (
        serving.scope_kind = 'personal'
        AND EXISTS (
          SELECT 1
          FROM ${runnerWorkspaceAttachments} AS attachment
          JOIN ${members} AS attached_member
            ON attached_member.organization_id = attachment.workspace_id
            AND attached_member.user_id = serving.owner_user_id
          WHERE attachment.runner_id = serving.id AND attachment.workspace_id = ${repository.workspaceId}
        )
        AND ${teamReadableBy(repository.teamId, sql`serving.owner_user_id`)}
      )
    )
)`

/** Whether `ownerUserId` can read Team `teamId`, which an attached personal Runner serves for them. */
export const ownerReadsTeam = (tx: Pick<Transaction, 'select'>, teamId: string, ownerUserId: string) =>
  tx
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.id, teamId), readableTeam(teams.id, { person: ownerUserId })))
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

/**
 * Whether the Run `runId` names is one a Runner of Workspace `workspaceId` may take work from: a dev version's go only
 * to its author's personal Runner of the Workspace it was deployed to. A correlated check, so a claim looks up each
 * candidate's Run instead of scanning every Run.
 */
export const claimableRun = (
  tx: Pick<Transaction, 'select'>,
  runId: AnyPgColumn | string,
  input: { readonly workspaceId: string; readonly personalOwnerUserId?: string | undefined },
  statuses: readonly Run['status'][] = ['running']
) =>
  existsPerRow(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.id, runId),
          inArray(runs.status, [...statuses]),
          // As `NOT IN`: a Run of no Kit version is never claimable.
          isNotNull(runs.kitVersionId),
          notExists(
            tx
              .select({ id: kitVersions.id })
              .from(kitVersions)
              .where(
                and(
                  eq(kitVersions.id, runs.kitVersionId),
                  eq(kitVersions.status, 'dev'),
                  input.personalOwnerUserId === undefined
                    ? undefined
                    : or(
                        ne(kitVersions.deployedForUserId, input.personalOwnerUserId),
                        ne(kitVersions.workspaceId, input.workspaceId)
                      )
                )
              )
          )
        )
      )
  )

/** The Run `runId` names, or a Run above it, is paused: a Child Run admitted or resumed under a paused parent is held too. */
export const pausedLineage = (runId: AnyPgColumn | SQL | string) => sql<boolean>`EXISTS (
  WITH RECURSIVE lineage(id, parent_run_id, paused_at) AS (
    SELECT held.id, held.parent_run_id, held.paused_at FROM ${runs} held WHERE held.id = ${runId}
    UNION ALL
    SELECT above.id, above.parent_run_id, above.paused_at FROM ${runs} above JOIN lineage ON above.id = lineage.parent_run_id
  )
  SELECT 1 FROM lineage WHERE lineage.paused_at IS NOT NULL
)`

/** No pause holds the Run `runId` names; a held Run's Work Units wait, leased ones keep their lease. */
export const unpausedRun = (runId: AnyPgColumn | SQL) => sql`NOT ${pausedLineage(runId)}`

const freshReplica = (now: Date) => {
  const fresh = toDate(now.getTime() - DefaultRunnerHeartbeatStaleAfterSeconds * 1000)

  return and(
    eq(runners.status, 'active'),
    gte(runners.lastHeartbeatAt, fresh),
    eq(runnerReplicas.status, 'active'),
    inArray(runnerReplicas.healthStatus, ['healthy', 'degraded']),
    gte(runnerReplicas.lastHeartbeatAt, fresh)
  )
}

/** Whether a claim of the replica is admitted at `now`, as `matchRunnerReplicaForWork` says. */
export const takesWork = (now: Date) => and(freshReplica(now), eq(runnerReplicas.drainState, 'accepting'))

/** Whether the replica takes no other work at `now` for being under memory pressure, whatever else also stops it. */
export const drainsUnderMemoryPressure = (now: Date) =>
  and(freshReplica(now), eq(runnerReplicas.drainState, 'draining'), eq(runnerReplicas.healthStatus, 'degraded'))

/** Whether a claim of the replica may take compute work at `now`: a degraded one, under host pressure, takes none. */
export const takesCompute = (now: Date) => and(takesWork(now), eq(runnerReplicas.healthStatus, 'healthy'))

/** A Runner of Workspace `workspaceId`, or attached to it, that takes any work, with a replica taking work at `now`. */
const liveIn = (tx: Pick<Transaction, 'select'>, workspaceId: string, now: Date) =>
  and(
    or(eq(runners.workspaceId, workspaceId), attachedToWorkspace(tx, workspaceId)),
    isNull(runners.role),
    takesWork(now)
  )

const scopeColumns = {
  id: runners.id,
  workspaceId: runners.workspaceId,
  scopeKind: runners.scopeKind,
  scopeTeamId: runners.scopeTeamId,
  ownerUserId: runners.ownerUserId,
  teamAccessMode: runners.teamAccessMode
}

/** The Harnesses Kitman has a Runner Login for, of a query that joins `runners`. */
export const recordedLogins = sql<
  readonly string[]
>`(SELECT coalesce(jsonb_agg(login.harness), '[]'::jsonb) FROM ${runnerLogins} AS login WHERE login.runner_id = ${runners.id})`

type ScopedRunner = { readonly [Column in keyof typeof scopeColumns]: (typeof runners.$inferSelect)[Column] }

/** Whether `runner` serves a Run of Team `run.teamId`, or of no Team, that `run.requestedByUserId` requested. */
const runnerServes = (
  tx: Pick<Transaction, 'select'>,
  runner: ScopedRunner,
  run: { readonly workspaceId: string; readonly teamId: string | null; readonly requestedByUserId: unknown }
) =>
  Effect.gen(function* () {
    const ownership = runnerOwnershipFromStorage(runner)
    const teamId = run.teamId

    // A Run in no Team goes to Workspace-wide Runners or its requester's personal Runner.
    if (ownership.kind === 'personal' && teamId !== null && !(yield* ownerReadsTeam(tx, teamId, ownership.ownerUserId)))
      return false

    return runner.workspaceId !== run.workspaceId
      ? ownership.kind === 'personal' && ownership.ownerUserId === run.requestedByUserId
      : teamId === null
        ? ownership.kind === 'personal'
          ? ownership.ownerUserId === run.requestedByUserId
          : ownership.kind === 'workspace' && ownership.teamAccess === 'all'
        : ownership.kind === 'team'
          ? ownership.teamId === teamId
          : !servesSelectedTeams(ownership)
            ? true
            : (yield* tx
                .select({ teamId: runnerTeamGrants.teamId })
                .from(runnerTeamGrants)
                .where(and(eq(runnerTeamGrants.runnerId, runner.id), eq(runnerTeamGrants.teamId, teamId)))
                .limit(1)).length > 0
  })

/**
 * Whether a Runner signed in to `providers`, its `harnessProviders` as jsonb or null, can launch `model` on `harness`
 * it offers, `''` being the Harness's own model; `choiceLack` reads the same.
 */
export const launchesModel = (choice: { readonly providers: SQL; readonly harness: SQL; readonly model: SQL }) => {
  const reported = sql`(${choice.providers} -> ${choice.harness})`
  const namesProvider = sql`strpos(${choice.model}, '/') > 1`

  return sql<boolean>`CASE
    WHEN ${choice.model} = '' THEN true
    WHEN ${choice.harness} <> ${ProviderHarnessId}::text AND (${reported} IS NULL OR NOT ${namesProvider}) THEN true
    ELSE ${namesProvider} AND coalesce(${reported} @> to_jsonb(split_part(${choice.model}, '/', 1)), false)
  END`
}

/**
 * The Harnesses the Runners of a Workspace offer once their owners' settings take some away: its own Runners and the
 * personal ones attached to it, online or not, since one that is off may come back.
 */
export const harnessesOffered = (db: Pick<Transaction, 'select'>, workspaceId: string) =>
  db
    .select({ capabilities: runners.capabilitiesJson, settings: runners.settingsJson })
    .from(runners)
    .where(
      and(eq(runners.status, 'active'), or(eq(runners.workspaceId, workspaceId), attachedToWorkspace(db, workspaceId)))
    )
    .pipe(
      Effect.map(rows => [
        ...new Set(
          rows.flatMap(
            ({ capabilities, settings }) => claimCapabilities(capabilities, null, settings?.disabledHarnesses).harnesses
          )
        )
      ])
    )

const offersHarness = (harness: string) =>
  sql`${runners.capabilitiesJson}->'harnesses' @> jsonb_build_array(${harness}::text)`

/**
 * A Runner offering a Harness that meets the Step's `needs` and one of `choices` runs on, signed in to the choice's
 * provider, any such Harness doing for a choice that names none.
 */
const offersAChoice = (choices: readonly AgentChoice[], needs: StepNeeds = {}) => {
  // Which Harnesses start where its Run was started, `agentWorkClaimable` reads of each Runner.
  if (needs.sandbox !== undefined) return undefined

  const anyHarness =
    needs.toolless === true
      ? or(...ToollessHarnessIds.map(offersHarness))
      : sql`jsonb_array_length(${runners.capabilitiesJson}->'harnesses') > 0`

  const runnable = choicesThatCanRun(choices, needs)

  if (choices.length > 0 && runnable.length === 0) return sql`false`

  return or(
    ...runnable.map(({ harness, model }) =>
      harness === undefined
        ? anyHarness
        : and(
            offersHarness(harness),
            launchesModel({
              providers: sql`(${runners.capabilitiesJson}->'harnessProviders')`,
              harness: sql`${harness}::text`,
              model: sql`${model ?? ''}::text`
            })
          )
    )
  )
}

/** Whether `runner` may take a Run's work, a dev version's going only to its author's personal Runner where it was deployed. */
const takesVersion = (
  runner: ScopedRunner,
  devVersion: { readonly workspaceId: string | null; readonly deployedForUserId: string | null } | undefined
) =>
  devVersion === undefined ||
  (runner.scopeKind === 'personal' &&
    runner.ownerUserId === devVersion.deployedForUserId &&
    runner.workspaceId === devVersion.workspaceId)

/**
 * Whether RepoBinding `repoBindingId` is out of reach of a Run on Kit version `kitVersionId` that would start now:
 * Runners online that could claim it on one of `choices` exist, and each reports it probed the repository and did not
 * reach it. A Runner that does not report the RepoBinding has not probed it, so it keeps the RepoBinding reachable.
 */
export const repoBindingUnreachable = (
  tx: Pick<Transaction, 'select' | 'selectDistinct'>,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly requestedByUserId: string | undefined
    readonly repoBindingId: string
    readonly kitVersionId: string | undefined
    readonly choices: readonly AgentChoice[]
    readonly now: Date
  }
) =>
  Effect.gen(function* () {
    const [devVersion] =
      input.kitVersionId === undefined
        ? []
        : yield* tx
            .select({ workspaceId: kitVersions.workspaceId, deployedForUserId: kitVersions.deployedForUserId })
            .from(kitVersions)
            .where(and(eq(kitVersions.id, input.kitVersionId), eq(kitVersions.status, 'dev')))
            .limit(1)

    const live = yield* tx
      .selectDistinct({ ...scopeColumns, capabilities: runners.capabilitiesJson })
      .from(runners)
      .innerJoin(runnerReplicas, eq(runnerReplicas.runnerId, runners.id))
      .where(and(liveIn(tx, input.workspaceId, input.now), offersAChoice(input.choices)))

    let served = false

    for (const runner of live) {
      if (!takesVersion(runner, devVersion) || !(yield* runnerServes(tx, runner, input))) continue
      served = true

      const reported = runner.capabilities.repoBindings?.find(binding => binding.repoBindingId === input.repoBindingId)

      if (reported?.authenticated !== false) return false
    }

    return served
  })

/**
 * Whether a Runner online now could claim an agent StepAttempt of the Run on one of `choices`, on a Harness that meets
 * its `needs`, its default such Harness doing for a choice that names none, by the rules a claim checks: the Harnesses
 * and models it offers once its owner's settings take some away. A replica that is only busy counts, since it frees up,
 * and so does a held choice, since holds end.
 */
export const agentWorkClaimable = (
  tx: Transaction,
  input: {
    readonly runId: string
    readonly choices: readonly AgentChoice[]
    readonly needs?: StepNeeds
    readonly now: Date
  }
) =>
  Effect.gen(function* () {
    const [run] = yield* tx
      .select({
        workspaceId: runs.workspaceId,
        teamId: runs.teamId,
        status: runs.status,
        trigger: runs.triggerJson,
        sandbox: runs.sandbox
      })
      .from(runs)
      .where(eq(runs.id, input.runId))
      .limit(1)

    if (run === undefined) return false
    const requester = run.trigger.metadata?.requestedByUserId
    const requestedByUserId = RuntimeType.isString(requester) ? requester : null

    const needs: StepNeeds = {
      ...input.needs,
      ...(run.sandbox === null ? undefined : { sandbox: run.sandbox }),
      ...loginNeeds({
        requestedByUserId,
        secrets: [],
        finishedWork: false,
        sandbox: null,
        subscriptionsBlockedBy: yield* readSubscriptionsBlockedBy(tx, { runId: input.runId, repoBindingId: null })
      })
    }

    const live = yield* tx
      .selectDistinct({
        ...scopeColumns,
        capabilities: runners.capabilitiesJson,
        preferredHarness: runners.preferredHarness,
        settings: runners.settingsJson,
        appliedSettings: runners.appliedSettingsJson,
        recordedLogins
      })
      .from(runners)
      .innerJoin(runnerReplicas, eq(runnerReplicas.runnerId, runners.id))
      .where(and(liveIn(tx, run.workspaceId, input.now), offersAChoice(input.choices, needs)))

    for (const runner of live) {
      const ownership = runnerOwnershipFromStorage(runner)
      const ownerUserId = ownership.kind === 'personal' ? ownership.ownerUserId : undefined

      const offered = offeredChoice(
        harnessesThatCanRun(
          {
            ...claimCapabilities(runner.capabilities, runner.preferredHarness, runner.settings?.disabledHarnesses),
            ...vmLoginsOf({
              capabilities: runner.capabilities,
              inEnvironments: environmentWorkOf({
                settings: { ...defaultRunnerSettings(ownerUserId !== undefined), ...runner.settings },
                appliedSettings: runner.appliedSettings ?? undefined
              }),
              ownerUserId,
              recorded: runner.recordedLogins
            })
          },
          needs
        ),
        choicesThatCanRun(input.choices, needs),
        [],
        runner.settings?.disabledModels
      )

      if (offered === undefined) continue

      if (!(yield* runnerServes(tx, runner, { ...run, requestedByUserId }))) continue

      const claimable = yield* tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.id, input.runId),
            claimableRun(
              tx,
              input.runId,
              {
                workspaceId: runner.workspaceId,
                personalOwnerUserId: ownerUserId
              },
              [run.status]
            )
          )
        )
        .limit(1)

      if (claimable.length > 0) return true
    }

    return false
  })
