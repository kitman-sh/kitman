import {
  acceptableDeploy,
  canonicalSha256,
  createId,
  defaultDeployTarget,
  deployEvent,
  deployFinishedEvent,
  DeployTargetName,
  deployTargetVariable,
  deployVariableMax,
  DeployVariableName,
  deployStatusOf,
  isSameDeploy,
  orderedDeployTargets,
  repositoryOnForgeText,
  RunningDeployStatuses,
  runsDeployedTag,
  type AcceptedDeploy,
  type Deploy,
  type DeployFilesApproval,
  type DeployStatus,
  type DeployTargetConsent,
  type DeployTargetRunner,
  type DeployTargetRunning,
  type DeployTargets,
  type DeployTargetState,
  type Event,
  type ReleaseDeployTarget
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { guard } from '@kitman/core/schema'
import { currentDate, toDate } from '@kitman/core/time'
import {
  deployApprovals,
  deploys,
  releases,
  repoBindings,
  runners,
  runs,
  runVerifications,
  secrets,
  teamDeliverySettings
} from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { announceTaskDelivery } from '@kitman/tasks/infrastructure'
import { and, asc, desc, eq, inArray, isNull, notInArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { shownDeployFile, visibleText } from './deploy-file-versions'
import { ApplicationError } from './errors'
import { storeEventIn } from './event.service'
import { settleReportedDeployIn } from './mission-delivery-grant'
import { deployTargetRead, isDeployVerification } from './named-deploys'
import type { Transaction } from './program-journal'
import { usualRepoBinding } from './program-run/admission'
import { runnerServesRepository } from './runner-eligibility'

type DeployRow = typeof deploys.$inferSelect

type BindingRow = typeof repoBindings.$inferSelect

export type DeployFacts = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly repoBindingId: string
  readonly target: string
  readonly tag: string
  /** Left out, the revision of the Release of `tag` Kitman recorded, if any. */
  readonly revision?: string | undefined
  /** The released tag that supplied the deploy script, on a target that names Runners. */
  readonly scriptTag?: string | undefined
  readonly status: DeployStatus
  readonly detail?: string | undefined
  readonly runId?: string | undefined
  readonly eventId?: string | undefined
  /** `run:<runId>:<step>` or `event:<eventId>`: one Deploy is recorded per key. */
  readonly sourceKey: string
  readonly deployedAt: Date
}

const detailLimit = 1_000

const repositoryName = (binding: Pick<BindingRow, 'owner' | 'name'>) => `${binding.owner}/${binding.name}`

const finishedEvent = (deploy: DeployRow, repository: string): Event => {
  const time = deploy.createdAt.toISOString()
  const scope = `deploy_finished:${deploy.id}`
  const id = scope.replaceAll('_', '-')
  const producer = { kind: 'deploy_records', id: deploy.workspaceId }

  const data = {
    deployId: deploy.id,
    repoBindingId: deploy.repoBindingId,
    repository,
    target: deploy.target,
    tag: deploy.tag,
    revision: deploy.revision,
    status: deploy.status
  }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: deploy.workspaceId,
    ...(deploy.teamId === null ? undefined : { teamId: deploy.teamId }),
    sourceKind: 'domain',
    eventType: deployFinishedEvent,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'deploy', id: deploy.id },
      aggregateVersion: 1
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'deploy', id: deploy.id },
    correlation: {},
    occurredAt: deploy.deployedAt.toISOString(),
    receivedAt: time,
    ordering: {
      key: `deploy:${deploy.repoBindingId}:${deploy.target}`,
      guarantee: 'transaction',
      gapPolicy: 'process_arrival'
    },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: deployFinishedEvent,
        version: '1',
        sha256: canonicalSha256({ eventType: deployFinishedEvent, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope, keyDigest: canonicalSha256(deploy.id), basis: 'transaction_event' },
    createdAt: time
  }
}

const releasedRevision = (tx: Transaction, repoBindingId: string, tag: string) =>
  Effect.map(
    tx
      .select({ revision: releases.revision })
      .from(releases)
      .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, tag)))
      .limit(1),
    ([release]) => release?.revision ?? undefined
  )

/**
 * Records a Deploy once per source key, and stores `deploy.finished` for it, which the caller takes in. A repeat gives
 * back the first Deploy with no `finished`.
 */
export const recordDeployIn = (tx: Transaction, facts: DeployFacts) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const revision = facts.revision ?? (yield* releasedRevision(tx, facts.repoBindingId, facts.tag))

    const [inserted] = yield* tx
      .insert(deploys)
      .values({
        id: `deploy-${createId()}`,
        workspaceId: facts.workspaceId,
        teamId: facts.teamId,
        repoBindingId: facts.repoBindingId,
        target: facts.target,
        tag: facts.tag,
        revision: revision ?? null,
        scriptTag: facts.scriptTag ?? null,
        status: facts.status,
        detail: facts.detail === undefined ? null : facts.detail.slice(0, detailLimit),
        source: facts.runId === undefined ? 'event' : 'run',
        runId: facts.runId ?? null,
        eventId: facts.eventId ?? null,
        sourceKey: facts.sourceKey,
        deployedAt: facts.deployedAt,
        createdAt: now
      })
      .onConflictDoNothing({ target: [deploys.workspaceId, deploys.sourceKey] })
      .returning()

    const [binding] = yield* tx.select().from(repoBindings).where(eq(repoBindings.id, facts.repoBindingId)).limit(1)
    const repository = binding === undefined ? '' : repositoryName(binding)

    if (inserted !== undefined) {
      if (runsDeployedTag(inserted.status)) yield* announceTaskDelivery(tx, inserted.workspaceId)

      return {
        deploy: shownDeploy(inserted, repository),
        finished: yield* storeEventIn(tx, finishedEvent(inserted, repository))
      }
    }

    const [existing] = yield* tx
      .select()
      .from(deploys)
      .where(and(eq(deploys.workspaceId, facts.workspaceId), eq(deploys.sourceKey, facts.sourceKey)))
      .limit(1)

    if (existing === undefined) return yield* Effect.die(new Error('A Deploy conflicted and then vanished'))

    return { deploy: shownDeploy(existing, repository) }
  })

const optionalString = (value: RuntimeType.JsonValue | undefined) =>
  RuntimeType.isString(value) && value.trim() !== '' ? value.trim() : undefined

const isTargetName = guard(DeployTargetName)

const isPresent = (value: RuntimeType.JsonValue | undefined) => value !== undefined && value !== null

const repositoryNamed = (tx: Transaction, event: Event, fullName: string) =>
  Effect.gen(function* () {
    const separator = fullName.lastIndexOf('/')

    const matches = yield* tx
      .select()
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.workspaceId, event.workspaceId),
          eq(repoBindings.status, 'active'),
          sql`lower(${repoBindings.owner}) = lower(${fullName.slice(0, Math.max(separator, 0))})`,
          sql`lower(${repoBindings.name}) = lower(${fullName.slice(separator + 1)})`
        )
      )

    const ofTeam = matches.filter(match => match.teamId === (event.teamId ?? null))
    const candidates = ofTeam.length === 0 ? matches : ofTeam

    return candidates.length === 1 ? candidates[0] : undefined
  })

/** A Team's default repository, even a disabled one, else the one its Runs use; with no Team, the Workspace's only one. */
const unnamedRepository = (tx: Transaction, event: Event) =>
  Effect.gen(function* () {
    const { workspaceId, teamId } = event

    if (teamId === undefined) {
      const bound = yield* tx
        .select()
        .from(repoBindings)
        .where(and(eq(repoBindings.workspaceId, workspaceId), eq(repoBindings.status, 'active')))
        .limit(2)

      return bound.length === 1 ? bound[0] : undefined
    }

    const [teamDefault] = yield* tx
      .select({ binding: repoBindings })
      .from(teamDeliverySettings)
      .innerJoin(repoBindings, eq(repoBindings.id, teamDeliverySettings.defaultRepoBindingId))
      .where(and(eq(teamDeliverySettings.teamId, teamId), eq(repoBindings.workspaceId, workspaceId)))
      .limit(1)

    return teamDefault?.binding ?? (yield* usualRepoBinding(tx, { workspaceId, teamId }))
  })

/**
 * The repository a `deploy` Event names by `repoBindingId`, or `repository` as `owner/name`; its Team's when it names
 * none.
 */
const eventRepository = (tx: Transaction, event: Event, data: RuntimeType.JsonObject) =>
  Effect.gen(function* () {
    const byId = optionalString(data.repoBindingId)
    const named = optionalString(data.repository)

    if (isPresent(data.repoBindingId)) return byId === undefined ? undefined : { id: byId }

    if (isPresent(data.repository)) return named === undefined ? undefined : yield* repositoryNamed(tx, event, named)

    return yield* unnamedRepository(tx, event)
  }).pipe(
    // Checked on the repository chosen: choosing among only those the poster sees would pick a wrong one.
    Effect.flatMap(chosen =>
      Effect.gen(function* () {
        if (chosen === undefined) return undefined

        const [usable] = yield* tx
          .select()
          .from(repoBindings)
          .where(
            and(
              eq(repoBindings.id, chosen.id),
              eq(repoBindings.workspaceId, event.workspaceId),
              eq(repoBindings.status, 'active'),
              readableTeam(repoBindings.teamId, yield* TeamReader)
            )
          )
          .limit(1)

        return usable
      })
    )
  )

/**
 * Records the Deploy a `deploy` Event reports. Undefined for any other Event, and for one whose tag, target, status or
 * repository Kitman cannot tell.
 */
export const recordDeployOfEventIn = (tx: Transaction, event: Event) =>
  Effect.gen(function* () {
    const data = event.payload.data
    const now = yield* currentDate
    const occurred = toDate(event.occurredAt)

    if (event.eventType !== deployEvent || !RuntimeType.isJsonObject(data)) return undefined
    const tag = optionalString(data.tag)
    const target = isPresent(data.target) ? optionalString(data.target) : defaultDeployTarget
    const status = deployStatusOf(data.status)

    if (tag === undefined || !isTargetName(target) || status === undefined) return undefined
    const binding = yield* eventRepository(tx, event, data)

    if (binding === undefined) return undefined

    const detail = optionalString(data.detail)

    const recorded = yield* recordDeployIn(tx, {
      workspaceId: event.workspaceId,
      teamId: event.teamId ?? binding.teamId,
      repoBindingId: binding.id,
      target,
      tag,
      revision: optionalString(data.revision),
      status,
      detail,
      eventId: event.id,
      sourceKey: `event:${event.id}`,
      // A clock running ahead would hold the target at this Deploy past later ones.
      deployedAt: occurred > now ? now : occurred
    })

    // An Event delivered again says nothing of a deploy started since.
    if (recorded.finished !== undefined)
      yield* settleReportedDeployIn(tx, {
        workspaceId: event.workspaceId,
        repoBindingId: binding.id,
        target,
        tag,
        outcome: status,
        detail
      })

    return recorded
  })

export const runningOn = (tx: Transaction, repoBindingId: string, target: string) =>
  Effect.map(
    tx
      .select()
      .from(deploys)
      .where(
        and(
          eq(deploys.repoBindingId, repoBindingId),
          eq(deploys.target, target),
          inArray(deploys.status, RunningDeployStatuses)
        )
      )
      .orderBy(desc(deploys.deployedAt), desc(deploys.id))
      .limit(1),
    ([row]) => (row === undefined ? undefined : runningOf(row))
  )

const runningOf = (row: DeployRow): DeployTargetRunning => ({
  tag: row.tag,
  ...(row.revision === null ? undefined : { revision: row.revision }),
  since: row.deployedAt.toISOString()
})

export type DeployReader = { readonly workspaceId: string; readonly hiddenTeamIds: ReadonlySet<string> }

const shownDeploy = (row: DeployRow, repository: string, reader?: DeployReader): Deploy => {
  // The Deploy of a repository the reader may see is shown, but not what a Run or Event of a hidden Team says.
  const hidden = reader !== undefined && row.teamId !== null && reader.hiddenTeamIds.has(row.teamId)

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null || hidden ? undefined : { teamId: row.teamId }),
    repoBindingId: row.repoBindingId,
    repository,
    target: row.target,
    tag: row.tag,
    ...(row.revision === null ? undefined : { revision: row.revision }),
    ...(row.scriptTag === null ? undefined : { scriptTag: row.scriptTag }),
    status: row.status,
    ...(row.detail === null || hidden ? undefined : { detail: row.detail }),
    source: row.source,
    ...(row.runId === null || hidden ? undefined : { runId: row.runId }),
    ...(row.eventId === null || hidden ? undefined : { eventId: row.eventId }),
    deployedAt: row.deployedAt.toISOString()
  }
}

const visibleRepository = (reader: DeployReader) => {
  const hidden = [...reader.hiddenTeamIds]

  return hidden.length === 0 ? undefined : or(isNull(repoBindings.teamId), notInArray(repoBindings.teamId, hidden))
}

/**
 * The Workspace's Deploys newest first, leaving out repositories the reader may not see; with `repoBindingId`, one
 * repository's; with `target` or `tag`, those of that target or tag.
 */
export const listDeploys = (
  db: Transaction,
  reader: DeployReader,
  options: {
    readonly repoBindingId?: string
    readonly target?: string
    readonly tag?: string
    readonly limit?: number
  } = {}
) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ deploy: deploys, binding: { owner: repoBindings.owner, name: repoBindings.name } })
      .from(deploys)
      .innerJoin(repoBindings, eq(repoBindings.id, deploys.repoBindingId))
      .where(
        and(
          eq(deploys.workspaceId, reader.workspaceId),
          options.repoBindingId === undefined ? undefined : eq(deploys.repoBindingId, options.repoBindingId),
          options.target === undefined ? undefined : eq(deploys.target, options.target),
          options.tag === undefined ? undefined : eq(deploys.tag, options.tag),
          visibleRepository(reader)
        )
      )
      .orderBy(desc(deploys.deployedAt), desc(deploys.id))
      .limit(Math.min(Math.max(options.limit ?? 50, 1), 200))

    return { items: rows.map(row => shownDeploy(row.deploy, repositoryName(row.binding), reader)) }
  })

const visibleBinding = (db: Transaction, reader: DeployReader, repoBindingId: string) =>
  Effect.map(
    db
      .select()
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.id, repoBindingId),
          eq(repoBindings.workspaceId, reader.workspaceId),
          visibleRepository(reader)
        )
      )
      .limit(1),
    ([binding]) => binding
  )

/** The repository row if the reader may see it in the Workspace, else `undefined`. */
export const readableRepoBinding = visibleBinding

const latestPerTarget = (db: Transaction, repoBindingId: string, statuses?: readonly DeployStatus[]) =>
  db
    .selectDistinctOn([deploys.target])
    .from(deploys)
    .where(
      and(
        eq(deploys.repoBindingId, repoBindingId),
        statuses === undefined ? undefined : inArray(deploys.status, statuses)
      )
    )
    .orderBy(asc(deploys.target), desc(deploys.deployedAt), desc(deploys.id))

const shortenedSha = /^[0-9a-f]{7,}$/

/** Whether two revisions are one, a commit's hash maybe shortened; one not known may be any. */
export const mayBeSameRevision = (one: string | null, other: string | null) => {
  if (one === null || other === null) return true
  const [short, long] = [one.toLowerCase(), other.toLowerCase()].sort((a, b) => a.length - b.length)

  return short === long || (short !== undefined && shortenedSha.test(short) && long?.startsWith(short) === true)
}

/**
 * Per Deploy Target and tag of `released`, the newest Deploy of that tag to it, leaving out Deploys of another
 * revision, as where its tag was moved; the targets and their tags come newest Deploy first.
 */
const latestReleasedDeploys = (
  db: Transaction,
  repoBindingId: string,
  released: readonly Pick<typeof releases.$inferSelect, 'tag' | 'revision'>[]
) =>
  Effect.gen(function* () {
    const deployed = new Map<string, Map<string, DeployRow>>()
    const revisions = new Map(released.map(release => [release.tag, release.revision]))

    if (revisions.size === 0) return deployed

    const latestPerRevision = db
      .selectDistinctOn([deploys.target, deploys.tag, deploys.revision])
      .from(deploys)
      .where(and(eq(deploys.repoBindingId, repoBindingId), inArray(deploys.tag, [...revisions.keys()])))
      .orderBy(asc(deploys.target), asc(deploys.tag), asc(deploys.revision), desc(deploys.deployedAt), desc(deploys.id))
      .as('latest_per_revision')

    const newestFirst = yield* db
      .select()
      .from(latestPerRevision)
      .orderBy(desc(latestPerRevision.deployedAt), desc(latestPerRevision.id))

    for (const row of newestFirst) {
      if (!mayBeSameRevision(row.revision, revisions.get(row.tag) ?? null)) continue
      const ofTarget = deployed.get(row.target) ?? new Map<string, DeployRow>()

      if (!ofTarget.has(row.tag)) deployed.set(row.target, ofTarget.set(row.tag, row))
    }

    return deployed
  })

/**
 * Per tag of `released`, every Deploy of it, oldest first, leaving out Deploys of another revision, as where its tag
 * was moved.
 */
export const deploysByTag = (
  db: Transaction,
  repoBindingId: string,
  released: readonly Pick<typeof releases.$inferSelect, 'tag' | 'revision'>[]
) =>
  Effect.gen(function* () {
    const byTag = new Map<string, Pick<Deploy, 'target' | 'status' | 'deployedAt'>[]>()
    const revisions = new Map(released.map(release => [release.tag, release.revision]))

    if (revisions.size === 0) return byTag

    const rows = yield* db
      .select({
        target: deploys.target,
        tag: deploys.tag,
        revision: deploys.revision,
        status: deploys.status,
        deployedAt: deploys.deployedAt
      })
      .from(deploys)
      .where(and(eq(deploys.repoBindingId, repoBindingId), inArray(deploys.tag, [...revisions.keys()])))
      .orderBy(asc(deploys.deployedAt), asc(deploys.id))

    for (const { target, tag, revision, status, deployedAt } of rows) {
      if (!mayBeSameRevision(revision, revisions.get(tag) ?? null)) continue
      const deploy = { target, status, deployedAt: deployedAt.toISOString() }
      const ofTag = byTag.get(tag)

      if (ofTag === undefined) byTag.set(tag, [deploy])
      else ofTag.push(deploy)
    }

    return byTag
  })

/**
 * Per tag of `released`, the Deploy Targets a Deploy of it went to in a repository the reader may see, leaving out
 * Deploys of another revision, as where its tag was moved.
 */
export const deployTargetsByTag = (
  db: Transaction,
  reader: DeployReader,
  binding: Pick<BindingRow, 'id' | 'owner' | 'name' | 'deployTargetsJson'>,
  released: readonly Pick<typeof releases.$inferSelect, 'tag' | 'revision'>[]
) =>
  Effect.gen(function* () {
    const byTag = new Map<string, ReleaseDeployTarget[]>()
    const revisions = new Map(released.map(release => [release.tag, release.revision]))
    const isReleased = (row: DeployRow) => mayBeSameRevision(row.revision, revisions.get(row.tag) ?? null)
    const deployed = yield* latestReleasedDeploys(db, binding.id, released)

    if (deployed.size === 0) return byTag

    const running = new Map(
      (yield* latestPerTarget(db, binding.id, RunningDeployStatuses)).map(row => [row.target, row])
    )

    for (const target of orderedDeployTargets(binding.deployTargetsJson, [...deployed.keys()]))
      for (const row of deployed.get(target)?.values() ?? []) {
        const runs = running.get(target)
        const runsRelease = runs?.tag === row.tag && isReleased(runs) ? runs : undefined

        const item: ReleaseDeployTarget = {
          target,
          ...(runsRelease === undefined ? undefined : { since: runningOf(runsRelease).since }),
          latest: shownDeploy(row, repositoryName(binding), reader)
        }

        byTag.set(row.tag, [...(byTag.get(row.tag) ?? []), item])
      }

    return byTag
  })

export const deployKey = (target: string, tag: string) => `${target}\u0000${tag}`

/**
 * Per Deploy Target and Release of `released`, the latest Deploy of its tag to it, keyed by `deployKey`, leaving out
 * Deploys of another revision, as where its tag was moved.
 */
export const latestDeploysOfTags = (
  db: Transaction,
  reader: DeployReader,
  binding: Pick<BindingRow, 'id' | 'owner' | 'name'>,
  released: readonly Pick<typeof releases.$inferSelect, 'tag' | 'revision'>[]
) =>
  Effect.gen(function* () {
    const latest = new Map<string, Deploy>()

    for (const [target, ofTarget] of yield* latestReleasedDeploys(db, binding.id, released))
      for (const [tag, row] of ofTarget)
        latest.set(deployKey(target, tag), shownDeploy(row, repositoryName(binding), reader))

    return latest
  })

/** The Runners the targets of `binding` name, by id, each with the deploys its machine reports it accepts. */
const namedRunners = (db: Transaction, binding: BindingRow, runnerIds: readonly string[]) =>
  runnerIds.length === 0
    ? Effect.succeed([])
    : db
        .select({
          id: runners.id,
          name: runners.name,
          role: runners.role,
          accepted: sql<readonly AcceptedDeploy[] | null>`${runners.capabilitiesJson}->'acceptedDeploys'`,
          serves: sql<boolean>`(${runners.status} = 'active' AND ${runnerServesRepository(sql`${runners.id}`, repoBindings)})`
        })
        .from(runners)
        .innerJoin(repoBindings, eq(repoBindings.id, binding.id))
        .where(inArray(runners.id, [...runnerIds]))

type NamedRunner = Effect.Success<ReturnType<typeof namedRunners>>[number]

const shownRunner = (
  id: string,
  runner: NamedRunner | undefined,
  deploy: AcceptedDeploy | undefined
): DeployTargetRunner => {
  if (runner === undefined) return { id, name: id, outOfReach: true }
  const accepted = deploy && runner.accepted?.find(other => isSameDeploy(other, deploy))

  return {
    id,
    name: runner.name,
    ...(runner.role === null ? undefined : { role: runner.role }),
    ...(accepted === undefined ? undefined : { accepts: accepted.variables ?? [] }),
    ...(runner.serves ? undefined : { outOfReach: true })
  }
}

const isVariableName = guard(DeployVariableName)

type ApprovalRow = typeof deployApprovals.$inferSelect

/**
 * What the deploys to each target that names Runners set beside their target, by name: the Secrets set for the target,
 * and what the Loop of its newest known deploy set. Those of Teams hidden from the reader are left out.
 */
const deployVariables = (
  db: Transaction,
  reader: DeployReader,
  repoBindingId: string,
  known: {
    readonly targets: readonly string[]
    readonly latest: readonly DeployRow[]
    readonly approvals: readonly ApprovalRow[]
  }
) =>
  Effect.gen(function* () {
    const names = new Map(known.targets.map(target => [target, new Set<string>()]))

    if (names.size === 0) return names

    const kept = yield* db
      .selectDistinct({ target: secrets.deployTarget, name: secrets.name, teamId: secrets.teamId })
      .from(secrets)
      .where(and(eq(secrets.deployRepoBindingId, repoBindingId), inArray(secrets.deployTarget, [...known.targets])))

    // Found by id or Run, as no index serves a repository's deploys.
    const launchedBy = or(
      inArray(
        runVerifications.id,
        known.approvals.map(approval => approval.verificationId)
      ),
      inArray(
        runVerifications.runId,
        known.latest.flatMap(deploy => deploy.runId ?? [])
      )
    )

    const launched = yield* db
      .select({ target: deployTargetRead, command: runVerifications.commandJson, teamId: runs.teamId })
      .from(runVerifications)
      .innerJoin(runs, eq(runs.id, runVerifications.runId))
      .where(and(eq(runVerifications.repoBindingId, repoBindingId), isDeployVerification, launchedBy))
      .orderBy(asc(runVerifications.createdAt), asc(runVerifications.id))

    const newest = new Map(launched.map(deploy => [deploy.target, deploy]))

    const isShown = ({ teamId }: { readonly teamId: string | null }) =>
      teamId === null || !reader.hiddenTeamIds.has(teamId)

    for (const secret of kept.filter(isShown)) if (secret.target !== null) names.get(secret.target)?.add(secret.name)

    for (const [target, deploy] of newest) {
      if (!isShown(deploy)) continue

      for (const name of [...Object.keys(deploy.command?.env ?? {}), ...(deploy.command?.secrets ?? [])])
        names.get(target)?.add(name)
    }

    return names
  })

/** What a machine must accept to run the deploys `deploy` names; a name no machine accepts is left to its refusal. */
const consentOf = (deploy: AcceptedDeploy, variables: ReadonlySet<string> = new Set()): DeployTargetConsent => ({
  repository: repositoryOnForgeText(deploy),
  variables: [...variables]
    .filter(name => name !== deployTargetVariable && isVariableName(name))
    .toSorted()
    .slice(0, deployVariableMax)
})

const shownApproval = (binding: BindingRow, approval: ApprovalRow): DeployFilesApproval => ({
  tag: visibleText(approval.tag),
  files: approval.filesJson.map(file => ({
    path: visibleText(file.path),
    version: shownDeployFile(binding, approval, file)
  })),
  approvedByUserId: approval.approvedByUserId,
  approvedAt: approval.approvedAt.toISOString()
})

/**
 * A repository's Deploy Targets, if the reader may see it: those it lists in its order, then any others with a Deploy or
 * Runners, by name, each with the Runners it names, the deploy files last approved for it, what it runs and its latest
 * Deploy.
 */
export const deployTargetsOf = (db: Transaction, reader: DeployReader, repoBindingId: string) =>
  Effect.gen(function* () {
    const binding = yield* visibleBinding(db, reader, repoBindingId)

    if (binding === undefined) return undefined
    const repository = repositoryName(binding)
    const latest = new Map((yield* latestPerTarget(db, binding.id)).map(row => [row.target, row]))

    const running = new Map(
      (yield* latestPerTarget(db, binding.id, RunningDeployStatuses)).map(row => [row.target, row])
    )

    const order = binding.deployTargetsJson
    const named = new Map(Object.entries(binding.deployTargetRunnersJson))

    const runnersNamed = new Map(
      (yield* namedRunners(db, binding, [...new Set([...named.values()].flat())])).map(runner => [runner.id, runner])
    )

    const approvals = yield* db.select().from(deployApprovals).where(eq(deployApprovals.repoBindingId, binding.id))
    const approvalOf = new Map(approvals.map(approval => [approval.target, approval]))

    const variables = yield* deployVariables(db, reader, binding.id, {
      targets: [...named.keys()],
      latest: [...latest.values()].filter(deploy => named.has(deploy.target)),
      approvals
    })

    const known = new Set([...latest.keys(), ...named.keys()])

    const targets = orderedDeployTargets(order, [...known]).map((target): DeployTargetState => {
      const runs = running.get(target)
      const last = latest.get(target)
      const runnerIds = named.get(target)
      const approval = approvalOf.get(target)
      const deploy = acceptableDeploy(binding, target)

      return {
        target,
        listed: order.includes(target),
        ...(runnerIds === undefined
          ? undefined
          : {
              runners: runnerIds.map(runnerId => shownRunner(runnerId, runnersNamed.get(runnerId), deploy)),
              ...(deploy === undefined ? undefined : { consent: consentOf(deploy, variables.get(target)) })
            }),
        ...(approval === undefined ? undefined : { approval: shownApproval(binding, approval) }),
        ...(runs === undefined ? undefined : { running: runningOf(runs) }),
        ...(last === undefined ? undefined : { latest: shownDeploy(last, repository, reader) })
      }
    })

    return { repoBindingId: binding.id, repository, order, targets } satisfies DeployTargets
  })

/** Sets a repository's ordered list of Deploy Targets, each once; undefined when the reader may not see it. */
export const setDeployTargetsIn = (
  db: Transaction,
  reader: DeployReader,
  repoBindingId: string,
  targets: readonly string[]
) =>
  Effect.gen(function* () {
    const binding = yield* visibleBinding(db, reader, repoBindingId)

    if (binding === undefined) return undefined

    yield* db
      .update(repoBindings)
      .set({ deployTargetsJson: [...new Set(targets)] })
      .where(eq(repoBindings.id, binding.id))
    yield* announceTaskDelivery(db, binding.workspaceId)

    return yield* deployTargetsOf(db, reader, binding.id)
  })

/** Runner `runnerId` as a Deploy Target of `binding` may newly name it, or why it may not. */
const nameableRunner = (db: Transaction, binding: BindingRow, runnerId: string, userId: string | undefined) =>
  Effect.gen(function* () {
    const [runner] = yield* db
      .select({
        name: runners.name,
        role: runners.role,
        status: runners.status,
        scopeKind: runners.scopeKind,
        ownerUserId: runners.ownerUserId,
        serves: sql<boolean>`${runnerServesRepository(runnerId, repoBindings)}`
      })
      .from(runners)
      .innerJoin(repoBindings, eq(repoBindings.id, binding.id))
      .where(and(eq(runners.id, runnerId), eq(runners.workspaceId, binding.workspaceId)))
      .limit(1)

    const refused = (code: string, message: string) => new ApplicationError(code, message)

    if (runner === undefined || runner.status !== 'active')
      return yield* refused('deploy_runner_unknown', `No Runner "${runnerId}" is registered in this Workspace`)

    if (!runner.serves)
      return yield* refused(
        'deploy_runner_out_of_reach',
        `Runner "${runner.name}" does not serve ${repositoryName(binding)}: let it serve the repository's Team first`
      )

    if (runner.scopeKind === 'personal' && runner.role !== 'deploy' && runner.ownerUserId !== userId)
      return yield* refused(
        'deploy_runner_personal',
        `Runner "${runner.name}" is personal, so only its owner may name it, unless its role is deploy`
      )
  })

/**
 * Sets the only Runners that deploy to a repository's Deploy Target, for a Workspace owner or admin `userId`; with none,
 * it deploys as one that never named any. Undefined when the reader may not see the repository.
 */
export const setDeployTargetRunnersIn = (
  db: Transaction,
  reader: DeployReader,
  set: {
    readonly repoBindingId: string
    readonly target: string
    readonly runnerIds: readonly string[]
    readonly userId: string | undefined
  }
) =>
  Effect.gen(function* () {
    // Held until the update, so another target set meanwhile is not lost.
    yield* db
      .select({ id: repoBindings.id })
      .from(repoBindings)
      .where(and(eq(repoBindings.id, set.repoBindingId), eq(repoBindings.workspaceId, reader.workspaceId)))
      .for('update')

    const binding = yield* visibleBinding(db, reader, set.repoBindingId)

    if (binding === undefined) return undefined
    const runnerIds = [...new Set(set.runnerIds)]
    const named = new Map(Object.entries(binding.deployTargetRunnersJson))
    const before = named.get(set.target) ?? []

    yield* Effect.forEach(
      runnerIds.filter(runnerId => !before.includes(runnerId)),
      runnerId => nameableRunner(db, binding, runnerId, set.userId),
      { discard: true }
    )

    if (runnerIds.length === 0) named.delete(set.target)
    else named.set(set.target, runnerIds)

    yield* db
      .update(repoBindings)
      .set({ deployTargetRunnersJson: Object.fromEntries(named) })
      .where(eq(repoBindings.id, binding.id))

    return yield* deployTargetsOf(db, reader, binding.id)
  })
