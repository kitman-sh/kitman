import { defaultDeployTarget, deployCommandName } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import {
  deployApprovals,
  questions,
  repoBindings,
  runnerReplicas,
  runners,
  runVerifications,
  workUnits
} from '@kitman/db'
import { sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import { existsPerRow, runnerServesRepository, takenBesideSlots } from './runner-eligibility'

/** Leaves a cut-off Runner time to stop its deploy. */
const deployLossGraceMillis = 30_000

/** A deploy whose lease ran out before this may be running no more. */
export const deployLostBefore = (now: Date) => toDate(now.getTime() - deployLossGraceMillis)

type VerificationAlias = 'run_verifications' | 'this_deploy' | 'other_deploy'

const isDeployOf = (alias: VerificationAlias) => {
  const verification = sql.raw(alias)

  return sql`(${verification}.deploy_json IS NOT NULL OR ${verification}.command_json->>'run' = ${deployCommandName})`
}

/** The Deploy Target a deploy goes to, as its command is told it. */
const targetOf = (alias: VerificationAlias) =>
  sql<string>`coalesce(nullif(${sql.raw(alias)}.command_json->'env'->>'KITMAN_DEPLOY_TARGET', ''), ${defaultDeployTarget}::text)`

/** The Deploy Target of `run_verifications`, which is a deploy. */
export const deployTargetRead = targetOf('run_verifications')

/** The verification `run_verifications` is a deploy, whatever its target. */
export const isDeployVerification = isDeployOf('run_verifications')

/** The Work Unit `workUnitId` is a deploy, whatever its target. */
export const isDeploy = (workUnitId: AnyPgColumn | SQL) =>
  existsPerRow(
    sql`SELECT 1 FROM ${runVerifications} WHERE ${runVerifications.id} = ${workUnitId} AND ${isDeployVerification}`
  )

/** The verification `run_verifications` is a deploy to `target`. */
export const deploysTo = (target: string) =>
  sql<boolean>`(${isDeployOf('run_verifications')} AND ${targetOf('run_verifications')} = ${target})`

/** The ids of the Runners the target of the deploy aliased `alias` names, of its RepoBinding `repo_bindings`; null for none. */
const namedBy = (alias: VerificationAlias) => sql`(${repoBindings.deployTargetRunnersJson}->${targetOf(alias)})`

/** The Work Unit `workUnitId` is a deploy to a target that names Runners; with `runnerId`, that one among them. */
export const isNamedDeploy = (workUnitId: AnyPgColumn | SQL, runnerId?: AnyPgColumn | SQL | string) =>
  existsPerRow(sql`
    SELECT 1 FROM ${runVerifications} JOIN ${repoBindings} ON ${repoBindings.id} = ${runVerifications.repoBindingId}
    WHERE ${runVerifications.id} = ${workUnitId}
      AND ${isDeployOf('run_verifications')}
      AND ${namedBy('run_verifications')} ${runnerId === undefined ? sql`IS NOT NULL` : sql`@> jsonb_build_array(${runnerId}::text)`}
  `)

/**
 * The Work Unit runs beside the slots of RunnerReplica `replicaId`: a deploy to a target that names its Runner, or a
 * `resolveRevisions` or `releaseBuild` Step or any other deploy, which an older Runner runs in one.
 */
export const runsBesideSlots = (workUnitId: AnyPgColumn | SQL, replicaId: AnyPgColumn | SQL) => sql<boolean>`EXISTS (
  SELECT 1 FROM ${runnerReplicas} JOIN ${runners} ON ${runners.id} = ${runnerReplicas.runnerId}
  WHERE ${runnerReplicas.id} = ${replicaId} AND (
    ((${runners.capabilitiesJson}->>'resolveBesideSlots')::boolean IS TRUE AND ${takenBesideSlots(workUnitId)})
    OR ((${runners.capabilitiesJson}->>'unnamedDeployBesideSlots')::boolean IS TRUE AND ${isDeploy(workUnitId)})
    OR ${isNamedDeploy(workUnitId, runners.id)}
  )
)`

/** Whether Runner `runnerId` still serves the repository of verification `workUnitId`, as when a target named it. */
export const servesDeployRepository = (workUnitId: AnyPgColumn, runnerId: string) => sql<boolean>`EXISTS (
  SELECT 1 FROM ${runVerifications} JOIN ${repoBindings} ON ${repoBindings.id} = ${runVerifications.repoBindingId}
  WHERE ${runVerifications.id} = ${workUnitId} AND ${runnerServesRepository(runnerId, repoBindings)}
)`

/** What a deploy Work Unit's target names, read in a query that joins `run_verifications`; null when it names none. */
export const namedDeploy = sql<{
  readonly target: string
  /** `serves` is false for one removed, or that no longer serves the repository. */
  readonly runners: readonly { readonly id: string; readonly name: string; readonly serves: boolean }[]
} | null>`CASE WHEN ${isDeployOf('run_verifications')} THEN (
  SELECT jsonb_build_object('target', ${targetOf('run_verifications')}, 'runners', (
    SELECT jsonb_agg(jsonb_build_object('id', named.id, 'name', coalesce(${runners.name}, named.id), 'serves', ${runnerServesRepository(sql`named.id`, repoBindings)}) ORDER BY named.place)
    FROM jsonb_array_elements_text(${namedBy('run_verifications')}) WITH ORDINALITY AS named(id, place)
    LEFT JOIN ${runners} ON ${runners.id} = named.id
  ))
  FROM ${repoBindings}
  WHERE ${repoBindings.id} = ${runVerifications.repoBindingId} AND ${namedBy('run_verifications')} IS NOT NULL
) END`

const unreadFile = sql`'[{"status":"unread"}]'::jsonb`

/**
 * The deploy files Kitman read for the deploy `workUnitId`, at the tag that supplies its script, are those a person last
 * approved for its target. A file whose hash could not be read matches only in the deploy it was approved for.
 */
export const approvedDeploy = (workUnitId: AnyPgColumn | SQL) => sql<boolean>`EXISTS (
  SELECT 1 FROM ${runVerifications} AS this_deploy
  JOIN ${deployApprovals} ON ${deployApprovals.repoBindingId} = this_deploy.repo_binding_id AND ${deployApprovals.target} = ${targetOf('this_deploy')}
  WHERE this_deploy.id = ${workUnitId}
    AND this_deploy.deploy_files_json->>'revision' = this_deploy.released_json->'script'->>'revision'
    AND this_deploy.deploy_files_json->'files' = ${deployApprovals.filesJson}
    AND (${deployApprovals.verificationId} = this_deploy.id OR NOT ${deployApprovals.filesJson} @> ${unreadFile})
)`

/** The deploy `workUnitId` waits for a person to approve its deploy files. */
export const awaitsDeployApproval = (workUnitId: AnyPgColumn | SQL) => sql<boolean>`EXISTS (
  SELECT 1 FROM ${questions} WHERE ${questions.approvesDeployId} = ${workUnitId} AND ${questions.status} = 'open'
)`

type DeploySlot = {
  readonly runnerId: string
  readonly runnerReplicaId?: string | undefined
  readonly capacitySlot?: string | undefined
}

/**
 * Whether another deploy that may still run holds the Work Unit's target, or this Runner's deploy slot. A canceled one
 * keeps its lease until it ends, as its Runner takes a moment to stop it, but not against the slot that ran it: that
 * slot asks again only once it has stopped.
 */
export const deployHeldUp = (workUnitId: AnyPgColumn, slot: DeploySlot, now: Date) => sql<boolean>`EXISTS (
  SELECT 1
  FROM ${runVerifications} AS this_deploy, ${runVerifications} AS other_deploy
  JOIN ${workUnits} AS other_unit ON other_unit.id = other_deploy.id
  WHERE this_deploy.id = ${workUnitId}
    AND other_deploy.id <> this_deploy.id
    AND ${isDeployOf('other_deploy')}
    AND other_unit.lease_id IS NOT NULL
    AND other_unit.lease_expires_at > ${deployLostBefore(now).toISOString()}::timestamp
    AND (other_unit.status = 'active' OR (other_unit.status = 'canceled' AND (
      other_unit.lease_runner_replica_id IS DISTINCT FROM ${slot.runnerReplicaId ?? null}::text
      OR other_unit.capacity_slot IS DISTINCT FROM ${slot.capacitySlot ?? null}::text
    )))
    AND (
      (other_deploy.repo_binding_id = this_deploy.repo_binding_id AND ${targetOf('other_deploy')} = ${targetOf('this_deploy')})
      OR (other_unit.lease_owner_id = ${slot.runnerId} AND ${isNamedDeploy(sql`other_unit.id`, slot.runnerId)})
    )
)`

/** Held by each claim of a named deploy in the Workspace, so two never pass `deployHeldUp` together. */
export const namedDeployClaimLock = (workspaceId: string) =>
  sql`select pg_advisory_xact_lock(hashtextextended(${`named_deploy_claim:${workspaceId}`}, 0))`
