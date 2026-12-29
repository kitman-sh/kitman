import {
  canonicalSha256,
  createId,
  earlierFullTags,
  previousPrereleaseTag,
  projectReleaseStatus,
  releasePublishedEvent,
  tagVersion,
  type Event,
  type ReleaseChangeRequest,
  type ReleaseComparison,
  type ReleaseDeployTarget,
  type ReleaseDetail,
  type ReleaseProjectedStatus,
  type DeployTargetsView,
  type DeployTargetView,
  type ReleaseListItem,
  type Release,
  type UnreleasedBranches
} from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import {
  appliedTaskMilestones,
  changeRequests,
  changeRequestTasks,
  missions,
  releaseCommits,
  releases,
  repoBindings,
  tasks
} from '@kitman/db'
import { cursorInstantOf } from '@kitman/db/cursor-instant'
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { Notifications, TaskProgress } from '@kitman/tasks/application'
import { TaskId } from '@kitman/tasks/domain'
import { announceTaskDelivery } from '@kitman/tasks/infrastructure'
import { linked } from './change-request-tasks'
import { KitmanDb, type KitmanDbValue } from './db'
import {
  deployKey,
  deploysByTag,
  deployTargetsByTag,
  deployTargetsOf,
  latestDeploysOfTags,
  listDeploys,
  mayBeSameRevision
} from './deploy-records'
import { ApplicationError } from './errors'
import { decodeInstantCursor, encodeInstantCursor } from './instant-cursor'
import { storeEventIn } from './event.service'
import { deliveriesOnto } from './release-trigger'
import { settleTaskReleasesIn, tasksInRelease } from './task-releases'
import { intakeIn } from './program-events'
import { settleReleaseIn } from './mission-events'
import type { Transaction } from './program-journal'
import type { ChangeRequestRepository } from './program-run.store'

type ReleaseRow = typeof releases.$inferSelect

/** What Kitman knows of a Release when it records it. */
export type ReleaseFacts = {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly repoBindingId: string
  readonly tag: string
  /** Undefined while the forge has not said which commit the tag is. */
  readonly revision?: string | undefined
  readonly branch?: string | undefined
  /** The forge squashed the branch a Release landed to make its revision. */
  readonly squashed?: boolean | undefined
  /**
   * The previous full version's tag, null for none; undefined while unknown, so it is read from the forge's tags. Named
   * as a prerelease's, a full version starts after the full version that prerelease does.
   */
  readonly previousTag?: string | null | undefined
  /** Undefined takes it from the tag: a semver prerelease part makes it one. */
  readonly prerelease?: boolean | undefined
  readonly title?: string | undefined
  readonly notes: string
  readonly url?: string | undefined
  readonly runId?: string | undefined
  /**
   * False for a tag already on the repository, whose publisher Kitman does not know, as Release's `adopt` Step records:
   * the Release is marked adopted, and one a forge webhook already recorded stands with only missing facts filled.
   * Defaults to true when `runId` is given so a Run's own publish takes over a racing webhook record.
   */
  readonly takeOver?: boolean | undefined
  readonly publishedAt: Date
}

/** The hidden marker Kitman leaves at the end of what it writes to a forge. */
const effectMarker = /\s*<!-- kitman-effect:[^>]*-->\s*$/u

const shownNotes = (notes: string) => notes.replace(effectMarker, '')

/** The commits the forge lists between two revisions, and what it says of a repository's tags. */
export type ReleaseHistory = {
  /** Each tag with the commit it points at. */
  readonly tags: () => Effect.Effect<readonly { readonly name: string; readonly commit: string }[], Error>
  /** The commit a tag or branch names; null when it names none. */
  readonly resolve: (ref: string) => Effect.Effect<string | null, Error>
  /** Whether `ancestor` is `head` or one of its ancestors. */
  readonly reaches: (head: string, ancestor: string) => Effect.Effect<boolean, Error>
  /**
   * The commits `head` has and `base` lacks, every commit leading to `head` with no `base`; `complete` is false when
   * the forge listed only some.
   */
  readonly commits: (
    base: string | undefined,
    head: string
  ) => Effect.Effect<{ readonly commits: readonly string[]; readonly complete: boolean }, Error>
}

/** Reads a repository's history on its forge; the API provides it with the repository's Connection. */
export class ReleaseHistories extends Context.Service<
  ReleaseHistories,
  { readonly of: (repository: ChangeRequestRepository) => Effect.Effect<ReleaseHistory, Error> }
>()('ReleaseHistories') {}

const repositoryName = (binding: Pick<typeof repoBindings.$inferSelect, 'owner' | 'name'> | undefined) =>
  binding === undefined ? null : `${binding.owner}/${binding.name}`

const publishedEvent = (release: ReleaseRow, repository: string | null, at: Date): Event => {
  const time = at.toISOString()
  const scope = `release_published:${release.id}`
  const id = scope.replaceAll('_', '-')
  const producer = { kind: 'release_records', id: release.workspaceId }

  const data = {
    releaseId: release.id,
    repoBindingId: release.repoBindingId,
    repository,
    tag: release.tag,
    version: release.version,
    prerelease: release.prerelease,
    revision: release.revision,
    branch: release.branch,
    previousTag: release.previousTag
  }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: release.workspaceId,
    ...(release.teamId === null ? undefined : { teamId: release.teamId }),
    sourceKind: 'domain',
    eventType: releasePublishedEvent,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'release', id: release.id },
      aggregateVersion: 1
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'release', id: release.id },
    correlation: {},
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `release:${release.repoBindingId}`, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: releasePublishedEvent,
        version: '1',
        sha256: canonicalSha256({ eventType: releasePublishedEvent, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope, keyDigest: canonicalSha256(release.id), basis: 'transaction_event' },
    createdAt: time
  }
}

/**
 * Records `release.published` once, as soon as the Release's revision and previous full version are both known, or
 * with what Kitman knows once it is left `unreadable`.
 */
const announceIn = (tx: Transaction, release: ReleaseRow) =>
  Effect.gen(function* () {
    const known = release.revision !== null && release.previousKnown

    if (release.announcedAt !== null || !(known || release.state === 'unreadable')) return
    const now = yield* currentDate

    const [claimed] = yield* tx
      .update(releases)
      .set({ announcedAt: now })
      .where(and(eq(releases.id, release.id), isNull(releases.announcedAt)))
      .returning()

    if (claimed === undefined) return

    const [binding] = yield* tx
      .select({ owner: repoBindings.owner, name: repoBindings.name })
      .from(repoBindings)
      .where(eq(repoBindings.id, claimed.repoBindingId))

    yield* intakeIn(tx, yield* storeEventIn(tx, publishedEvent(claimed, repositoryName(binding), now)))
  })

/** Whether Tasks' deliveries show the Release, or read others by it, otherwise than before. */
const shownOtherwise = (before: ReleaseRow, after: ReleaseRow) =>
  (['teamId', 'url', 'prerelease', 'previousTag'] as const).some(fact => before[fact] !== after[fact])

/**
 * A repository's prereleases, by tag, with what each starts after, undefined while unknown; a code host may mark one of
 * a full version's tag.
 */
const prereleasesOf = (db: Transaction, repoBindingId: string) =>
  db
    .select({ tag: releases.tag, previousTag: releases.previousTag, previousKnown: releases.previousKnown })
    .from(releases)
    .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.prerelease, true)))
    .pipe(Effect.map(rows => new Map(rows.map(row => [row.tag, row.previousKnown ? row.previousTag : undefined]))))

/** What a Release starts after, given the tag named: for a full one, the full version its named prerelease comes after. */
const previousFrom = (
  db: Transaction,
  { repoBindingId, previousTag }: Pick<ReleaseFacts, 'repoBindingId' | 'previousTag'>,
  prerelease: boolean
) =>
  Effect.gen(function* () {
    if (prerelease || previousTag === undefined || previousTag === null) return previousTag
    const prereleases = yield* prereleasesOf(db, repoBindingId)
    const followed = new Set<string>()
    let previous: string | null | undefined = previousTag

    while (previous !== undefined && previous !== null && prereleases.has(previous)) {
      if (followed.has(previous)) return undefined
      followed.add(previous)
      previous = prereleases.get(previous)
    }

    return previous
  })

/**
 * Records a Release once per repository and tag. A Run's record of a tag the forge's webhook recorded first takes it
 * over, with the Run's notes and previous version; a fact one record lacks is filled from the other.
 */
export const recordReleaseIn = (tx: Transaction, facts: ReleaseFacts) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const tagged = tagVersion(facts.tag)
    const prerelease = facts.prerelease ?? tagged.prerelease
    const notes = shownNotes(facts.notes)
    const fromRun = facts.runId !== undefined
    const previousTag = yield* previousFrom(tx, facts, prerelease)

    const [inserted] = yield* tx
      .insert(releases)
      .values({
        id: `release-${createId()}`,
        workspaceId: facts.workspaceId,
        teamId: facts.teamId,
        repoBindingId: facts.repoBindingId,
        tag: facts.tag,
        version: tagged.version,
        prerelease,
        revision: facts.revision ?? null,
        branch: facts.branch ?? null,
        squashed: facts.squashed === true,
        previousTag: previousTag ?? null,
        previousKnown: previousTag !== undefined,
        title: facts.title ?? null,
        notes,
        url: facts.url ?? null,
        runId: facts.runId ?? null,
        source: fromRun ? 'run' : 'forge',
        adopted: facts.takeOver === false,
        publishedAt: facts.publishedAt,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoNothing({ target: [releases.repoBindingId, releases.tag] })
      .returning()

    let release = inserted
    let changed = inserted !== undefined

    if (release === undefined) {
      const [existing] = yield* tx
        .select()
        .from(releases)
        .where(and(eq(releases.repoBindingId, facts.repoBindingId), eq(releases.tag, facts.tag)))
        .for('update')

      if (existing === undefined) return undefined
      const takesOver = fromRun && facts.takeOver !== false && existing.runId === null
      const becomes = takesOver && facts.prerelease !== undefined ? facts.prerelease : existing.prerelease
      const previous = existing.previousKnown ? undefined : yield* previousFrom(tx, facts, becomes)

      const [updated] = yield* tx
        .update(releases)
        .set({
          revision: existing.revision ?? facts.revision ?? null,
          branch: existing.branch ?? facts.branch ?? null,
          url: existing.url ?? facts.url ?? null,
          // A Release a Run published stays Kitman's own when its tag is adopted again.
          adopted: !takesOver && (existing.adopted || (facts.takeOver === false && existing.source === 'forge')),
          ...(previous === undefined ? undefined : { previousTag: previous, previousKnown: true }),
          ...(takesOver
            ? {
                runId: facts.runId ?? null,
                source: 'run' as const,
                teamId: facts.teamId,
                squashed: facts.squashed === true,
                notes,
                title: facts.title ?? existing.title,
                prerelease: becomes
              }
            : undefined),
          updatedAt: now
        })
        .where(eq(releases.id, existing.id))
        .returning()

      release = updated ?? existing
      changed = shownOtherwise(existing, release)
    }

    yield* announceIn(tx, release)

    if (changed) {
      yield* settleTaskReleasesIn(tx, yield* tasksInRelease(tx, release.id))
      yield* announceTaskDelivery(tx, release.workspaceId)
      yield* settleReleaseIn(tx, release)
    }

    return release
  })

export const repositoryOf = (binding: typeof repoBindings.$inferSelect): ChangeRequestRepository | undefined =>
  binding.provider === 'generic_git'
    ? undefined
    : {
        workspaceId: binding.workspaceId,
        repoBindingId: binding.id,
        provider: binding.provider,
        host: binding.host,
        owner: binding.owner,
        name: binding.name,
        providerRepositoryId: `${binding.owner}/${binding.name}`
      }

/** How many earlier full-version tags are asked at once, newest first, for the one the revision reaches. */
const previousTagBatch = 10

/** How often reading a Release's contents may fail before it is left `unreadable`. */
export const releaseReadFailureLimit = 8

const readIntervalSeconds = 60

/** The newest of `candidates` that `revision` reaches; null when it reaches none. */
const reachedTag = (history: ReleaseHistory, revision: string, candidates: readonly (readonly [string, string])[]) =>
  Effect.gen(function* () {
    for (let start = 0; start < candidates.length; start += previousTagBatch) {
      const batch = candidates.slice(start, start + previousTagBatch)

      const reached = yield* Effect.forEach(batch, ([, commit]) => history.reaches(revision, commit), {
        concurrency: previousTagBatch
      })

      const index = reached.indexOf(true)

      if (index >= 0) return batch[index]?.[0] ?? null
    }

    return null
  })

/** The earlier full versions of `tag` on the forge, newest first, each with its commit. */
const earlierVersions = (
  db: Transaction,
  history: ReleaseHistory,
  { repoBindingId, tag, prerelease }: Pick<ReleaseRow, 'repoBindingId' | 'tag' | 'prerelease'>
) =>
  Effect.gen(function* () {
    const commits = new Map((yield* history.tags()).map(found => [found.name, found.commit]))
    const earlier = earlierFullTags(tag, [...commits.keys()])
    const prereleases = yield* prereleasesOf(db, repoBindingId)

    return earlier
      .filter(name => prerelease || !prereleases.has(name))
      .map(name => [name, commits.get(name) ?? name] as const)
  })

/** The newest earlier full version of `tag` that `revision` reaches; null when it reaches none. */
const previousReached = (
  db: Transaction,
  history: ReleaseHistory,
  release: Pick<ReleaseRow, 'repoBindingId' | 'tag' | 'prerelease'>,
  revision: string
) => Effect.flatMap(earlierVersions(db, history, release), versions => reachedTag(history, revision, versions))

/**
 * The full version whose later commits an untagged Release is checked by, null for its whole history. The tag it names
 * counts only as an earlier full version that `revision` reaches: any other could leave out work it ships.
 */
const checkedSince = (
  db: Transaction,
  history: ReleaseHistory,
  release: Pick<ReleaseFacts, 'repoBindingId' | 'tag' | 'previousTag'>,
  revision: string
) =>
  Effect.gen(function* () {
    const named = yield* previousFrom(db, release, false)

    if (named === null) return null
    const versions = yield* earlierVersions(db, history, { ...release, prerelease: false })

    const reached = yield* reachedTag(
      history,
      revision,
      versions.filter(([tag]) => tag === named)
    )

    return reached ?? (yield* reachedTag(history, revision, versions))
  })

/** A `pending` Release's revision and previous full version, as its forge says. */
const settledFromForge = (db: Transaction, release: ReleaseRow, history: ReleaseHistory) =>
  Effect.gen(function* () {
    const revision = release.revision ?? (yield* history.resolve(release.tag))

    if (revision === null)
      return yield* new ApplicationError('release_unreadable', `The forge names no commit for tag ${release.tag}`)

    if (release.previousKnown) return { revision, previousTag: release.previousTag }

    return { revision, previousTag: yield* previousReached(db, history, release, revision) }
  })

/**
 * The commits a Release not yet tagged would ship, read from its forge, and the revision they were read at: `revision`,
 * else the head `ref` names now.
 */
export const readUntaggedRelease = (
  repository: ChangeRequestRepository,
  release: Pick<ReleaseFacts, 'tag' | 'previousTag' | 'revision'> & { readonly ref: string }
) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const history = yield* (yield* ReleaseHistories).of(repository)
    const named = { ...release, repoBindingId: repository.repoBindingId }
    const revision = release.revision ?? (yield* history.resolve(release.ref))

    if (revision === null)
      return yield* new ApplicationError('release_unreadable', `The forge names no commit for ${release.ref}`)

    const previousTag = yield* checkedSince(db, history, named, revision)

    return { revision, ...(yield* history.commits(previousTag ?? undefined, revision)) }
  }).pipe(Effect.timeout('3 minutes'))

/** Leaves a Release `unreadable`, announcing it with what Kitman knows if it never was. */
const leaveUnreadable = (db: KitmanDbValue, releaseId: string, now: Date) =>
  db.transaction(tx =>
    Effect.gen(function* () {
      const [updated] = yield* tx
        .update(releases)
        .set({ state: 'unreadable', updatedAt: now })
        .where(and(eq(releases.id, releaseId), eq(releases.state, 'pending')))
        .returning()

      if (updated === undefined) return
      yield* announceIn(tx, updated)
      yield* announceTaskDelivery(tx, updated.workspaceId)
    })
  )

/**
 * Reads `pending` Releases from their forges, the longest unasked first, backing off on failure: first the revision
 * and previous full version, which announce the Release, then the commits between them.
 */
const readReleases = (which: (now: Date) => SQL | undefined) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const histories = yield* ReleaseHistories
    const now = yield* currentDate

    const due = yield* db
      .select({ release: releases, binding: repoBindings })
      .from(releases)
      .innerJoin(repoBindings, eq(repoBindings.id, releases.repoBindingId))
      .where(and(sql`${releases.state} = 'pending'`, which(now)))
      .orderBy(sql`${releases.readAskedAt} asc nulls first`, asc(releases.id))
      .limit(25)

    const results = yield* Effect.forEach(
      due,
      ({ release, binding }) =>
        Effect.gen(function* () {
          yield* db.update(releases).set({ readAskedAt: now }).where(eq(releases.id, release.id))
          const repository = repositoryOf(binding)

          if (repository === undefined) {
            yield* leaveUnreadable(db, release.id, now)

            return false
          }

          const history = yield* histories.of(repository)
          const fromForge = yield* settledFromForge(db, release, history).pipe(Effect.timeout('60 seconds'))

          const settled =
            release.revision !== null && release.previousKnown
              ? fromForge
              : yield* db.transaction(tx =>
                  Effect.gen(function* () {
                    const [updated] = yield* tx
                      .update(releases)
                      .set({ ...fromForge, previousKnown: true, updatedAt: now })
                      .where(
                        and(
                          eq(releases.id, release.id),
                          eq(releases.state, 'pending'),
                          // The Run's record may have settled it while the forge was asked.
                          release.previousKnown ? isNull(releases.revision) : eq(releases.previousKnown, false)
                        )
                      )
                      .returning()

                    if (updated !== undefined) {
                      yield* announceIn(tx, updated)

                      if (shownOtherwise(release, updated)) {
                        yield* announceTaskDelivery(tx, updated.workspaceId)
                        yield* settleReleaseIn(tx, updated)
                      }

                      return updated
                    }

                    const [current] = yield* tx.select().from(releases).where(eq(releases.id, release.id)).limit(1)

                    return current ?? release
                  })
                )

          if (settled.revision === null)
            return yield* new ApplicationError('release_unreadable', `The forge names no commit for tag ${release.tag}`)

          const read = yield* history
            .commits(settled.previousTag ?? undefined, settled.revision)
            .pipe(Effect.timeout('3 minutes'))

          // Some of the commits would read as a Release that lacks the rest.
          if (!read.complete) {
            yield* leaveUnreadable(db, release.id, now)

            return false
          }

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [updated] = yield* tx
                .update(releases)
                .set({ state: 'read', updatedAt: now })
                .where(and(eq(releases.id, release.id), eq(releases.state, 'pending')))
                .returning()

              if (updated === undefined) return

              for (let start = 0; start < read.commits.length; start += 1000)
                yield* tx
                  .insert(releaseCommits)
                  .values(
                    read.commits.slice(start, start + 1000).map(revision => ({ releaseId: release.id, revision }))
                  )
                  .onConflictDoNothing()

              yield* settleTaskReleasesIn(tx, yield* tasksInRelease(tx, updated.id))
              yield* announceIn(tx, updated)
              yield* announceTaskDelivery(tx, updated.workspaceId)
              yield* settleReleaseIn(tx, updated)
            })
          )

          return true
        }).pipe(
          Effect.catch(() =>
            Effect.gen(function* () {
              const [counted] = yield* db
                .update(releases)
                .set({ readFailures: sql`${releases.readFailures} + 1` })
                .where(eq(releases.id, release.id))
                .returning({ readFailures: releases.readFailures })

              if (counted !== undefined && counted.readFailures >= releaseReadFailureLimit)
                yield* leaveUnreadable(db, release.id, now)

              return false
            })
          )
        ),
      { concurrency: 4 }
    )

    return { read: results.filter(Boolean).length, failed: results.filter(result => !result).length }
  })

export const readPendingReleases = readReleases(now =>
  or(
    isNull(releases.readAskedAt),
    sql`${releases.readAskedAt} + make_interval(secs => ${readIntervalSeconds} * power(2, ${releases.readFailures})) <= ${now.toISOString()}::timestamp`
  )
)

/** Reads one `pending` Release now, whenever it was last asked. */
export const readPendingRelease = (releaseId: string) => readReleases(() => eq(releases.id, releaseId))

/** Who reads: the Teams whose content they may not see. */
export type ReleaseReader = { readonly workspaceId: string; readonly hiddenTeamIds: ReadonlySet<string> }

const visibleTeam = (reader: ReleaseReader, teamId: string | null) =>
  teamId === null || !reader.hiddenTeamIds.has(teamId)

type NamedBinding = Pick<typeof repoBindings.$inferSelect, 'id' | 'owner' | 'name'>

/** Per id of `releaseIds`, when the first newer Release of the repository was created, whoever may see that one. */
const supersededAt = (db: Transaction, repoBindingId: string, releaseIds: readonly string[]) =>
  Effect.gen(function* () {
    const ordered = db
      .select({
        id: releases.id,
        at: sql<Date | null>`min(${releases.createdAt}) OVER (ORDER BY ${releases.publishedAt} DESC, ${releases.id} DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)`
          .mapWith(releases.createdAt)
          .as('superseded_at')
      })
      .from(releases)
      .where(eq(releases.repoBindingId, repoBindingId))
      .as('ordered')

    const rows = yield* db
      .select({ id: ordered.id, at: ordered.at })
      .from(ordered)
      .where(inArray(ordered.id, releaseIds))

    return new Map(rows.map(row => [row.id, row.at?.toISOString()]))
  })

/** Shows any of `rows`, Releases of one repository, each with the status it has in every read. */
export const shownReleases = (db: Transaction, binding: NamedBinding, rows: readonly ReleaseRow[]) =>
  Effect.gen(function* () {
    const releaseIds = [...new Set(rows.map(row => row.id))]
    const superseded = yield* supersededAt(db, binding.id, releaseIds)
    const deployed = yield* deploysByTag(db, binding.id, rows)

    return (row: ReleaseRow) =>
      shownRelease(
        row,
        binding,
        projectReleaseStatus({
          createdAt: row.createdAt.toISOString(),
          supersededAt: superseded.get(row.id),
          deploys: deployed.get(row.tag) ?? []
        })
      )
  })

const shownRelease = (row: ReleaseRow, binding: NamedBinding, projectedStatus: ReleaseProjectedStatus): Release => ({
  id: row.id,
  workspaceId: row.workspaceId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  repoBindingId: row.repoBindingId,
  repository: `${binding.owner}/${binding.name}`,
  tag: row.tag,
  version: row.version,
  prerelease: row.prerelease,
  ...(row.revision === null ? undefined : { revision: row.revision }),
  ...(row.branch === null ? undefined : { branch: row.branch }),
  ...(row.previousTag === null ? undefined : { previousTag: row.previousTag }),
  ...(row.title === null ? undefined : { title: row.title }),
  notes: row.notes,
  ...(row.url === null ? undefined : { url: row.url }),
  ...(row.runId === null ? undefined : { runId: row.runId }),
  source: row.source,
  state: row.state,
  publishedAt: row.publishedAt.toISOString(),
  createdAt: row.createdAt.toISOString(),
  projectedStatus
})

const hiddenTeams = (reader: ReleaseReader) => [...reader.hiddenTeamIds]

/** A merged ChangeRequest of the Task, under its own names so it joins beside the one a Release contains. */
const otherLink = alias(changeRequestTasks, 'other_link')

const otherMerged = alias(changeRequests, 'other_merged')

/** A merged ChangeRequest of `changeRequestTasks`' Task, not reverted, that no full Release of its repository contains. */
const unreleasedChangeRequest = (db: Transaction) =>
  db
    .select({ id: otherMerged.id })
    .from(otherLink)
    .innerJoin(otherMerged, eq(otherMerged.id, otherLink.changeRequestId))
    .where(
      and(
        eq(otherLink.taskId, changeRequestTasks.taskId),
        isNull(otherLink.unlinkedAt),
        eq(otherMerged.status, 'merged'),
        isNull(otherMerged.revertedAt),
        notExists(
          db
            .select({ releaseId: releaseCommits.releaseId })
            .from(releaseCommits)
            .innerJoin(releases, eq(releases.id, releaseCommits.releaseId))
            .where(
              and(
                eq(releaseCommits.revision, otherMerged.mergeRevision),
                eq(releases.repoBindingId, otherMerged.repoBindingId),
                eq(releases.prerelease, false)
              )
            )
        )
      )
    )

/**
 * Each full Release that contains a merged ChangeRequest of a Task and has not given it `released`, newest first, for
 * the Tasks every merged ChangeRequest of which is in a full Release of its repository, leaving out reverted ones.
 */
const releasedDue = (db: Transaction, taskId?: string) =>
  db
    .select({ taskId: changeRequestTasks.taskId, releaseId: releases.id })
    .from(releases)
    .innerJoin(releaseCommits, eq(releaseCommits.releaseId, releases.id))
    .innerJoin(
      changeRequests,
      and(
        eq(changeRequests.mergeRevision, releaseCommits.revision),
        eq(changeRequests.repoBindingId, releases.repoBindingId),
        eq(changeRequests.status, 'merged'),
        isNull(changeRequests.revertedAt)
      )
    )
    .innerJoin(changeRequestTasks, and(eq(changeRequestTasks.changeRequestId, changeRequests.id), linked))
    .where(
      and(
        eq(releases.prerelease, false),
        taskId === undefined ? undefined : eq(changeRequestTasks.taskId, taskId),
        notExists(
          db
            .select({ taskId: appliedTaskMilestones.taskId })
            .from(appliedTaskMilestones)
            .where(
              and(
                eq(appliedTaskMilestones.taskId, changeRequestTasks.taskId),
                eq(appliedTaskMilestones.sourceKind, 'release'),
                eq(appliedTaskMilestones.sourceId, releases.id),
                eq(appliedTaskMilestones.milestone, 'released')
              )
            )
        ),
        notExists(unreleasedChangeRequest(db))
      )
    )
    .groupBy(changeRequestTasks.taskId, releases.id)
    .orderBy(desc(releases.publishedAt), desc(releases.id), asc(changeRequestTasks.taskId))

/**
 * Gives `released` to each Task due it, whichever came last: the Release, a merge revision or a link. Each Task moves in
 * a transaction of its own, so its row and the Tasks it blocks are locked before its Event's Workspace lock.
 */
export const applyReleasedMilestones = Effect.gen(function* () {
  const db = yield* KitmanDb
  const progress = yield* TaskProgress
  const due = new Set((yield* releasedDue(db)).map(row => row.taskId))

  for (const taskId of due)
    yield* db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for('no key update')

          yield* settleTaskReleasesIn(tx, [taskId])

          // The newest Release moves the Task; the older ones are only marked applied.
          for (const { releaseId } of yield* releasedDue(tx, taskId))
            yield* progress.applyMilestone({
              taskId: TaskId.make(taskId),
              milestone: 'released',
              source: { kind: 'release', id: releaseId }
            })
        })
      )
      .pipe(
        Effect.catchCause(cause => {
          const error = Cause.squash(cause)

          return Effect.logError('release.milestone_failed').pipe(
            Effect.annotateLogs({ task_id: taskId, error_type: error instanceof Error ? error.name : 'unknown' })
          )
        })
      )
})

/** Holds for a row of `column`'s Team the reader may see. */
const readableBy = (reader: ReleaseReader, column: AnyPgColumn) => {
  const hidden = hiddenTeams(reader)

  return hidden.length === 0 ? undefined : or(isNull(column), notInArray(column, hidden))
}

const bindingShown = {
  id: repoBindings.id,
  owner: repoBindings.owner,
  name: repoBindings.name,
  teamId: repoBindings.teamId,
  deployTargetsJson: repoBindings.deployTargetsJson
}

/** The ChangeRequests the reader may see as `ReleaseChangeRequest`s, with the Tasks linked to them they may see. */
const withTasks = (db: Transaction, reader: ReleaseReader, rows: readonly (typeof changeRequests.$inferSelect)[]) =>
  Effect.gen(function* () {
    const ids = [...new Set(rows.map(row => row.id))]

    const linkedTasks =
      ids.length === 0
        ? []
        : yield* db
            .select({
              changeRequestId: changeRequestTasks.changeRequestId,
              id: tasks.id,
              key: tasks.taskKey,
              title: tasks.title,
              teamId: tasks.teamId
            })
            .from(changeRequestTasks)
            .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
            .where(and(inArray(changeRequestTasks.changeRequestId, ids), linked))
            .orderBy(changeRequestTasks.createdAt, changeRequestTasks.taskId)

    const revertedIn = yield* revertReleases(db, reader, rows)

    return (changeRequest: typeof changeRequests.$inferSelect): ReleaseChangeRequest => ({
      id: changeRequest.id,
      provider: changeRequest.provider,
      number: changeRequest.externalId,
      title: changeRequest.title,
      url: changeRequest.url,
      sourceBranch: changeRequest.sourceBranch,
      targetBranch: changeRequest.targetBranch,
      mergeRevision: changeRequest.mergeRevision ?? '',
      tasks: linkedTasks
        .filter(task => task.changeRequestId === changeRequest.id && visibleTeam(reader, task.teamId))
        .map(task => ({ id: task.id, key: task.key, title: task.title })),
      ...revertOf(changeRequest, revertedIn)
    })
  })

const revertKey = (repoBindingId: string | null, revision: string) => `${repoBindingId ?? ''}:${revision}`

/** The first Release the reader may see that contains each reverted ChangeRequest's revert, by repository and revision. */
const revertReleases = (
  db: Transaction,
  reader: ReleaseReader,
  rows: readonly (typeof changeRequests.$inferSelect)[]
) =>
  Effect.gen(function* () {
    const reverts = rows.flatMap(row =>
      row.revertedByRevision === null || row.repoBindingId === null
        ? []
        : [{ repoBindingId: row.repoBindingId, revision: row.revertedByRevision }]
    )

    const found =
      reverts.length === 0
        ? []
        : yield* db
            .select({
              repoBindingId: releases.repoBindingId,
              revision: releaseCommits.revision,
              teamId: releases.teamId,
              id: releases.id,
              tag: releases.tag,
              version: releases.version
            })
            .from(releaseCommits)
            .innerJoin(releases, eq(releases.id, releaseCommits.releaseId))
            .where(
              and(
                inArray(
                  releaseCommits.revision,
                  reverts.map(revert => revert.revision)
                ),
                inArray(
                  releases.repoBindingId,
                  reverts.map(revert => revert.repoBindingId)
                )
              )
            )
            .orderBy(asc(releases.publishedAt), asc(releases.id))

    const first = new Map<string, { readonly id: string; readonly tag: string; readonly version: string }>()

    for (const { repoBindingId, revision, teamId, ...release } of found) {
      const key = revertKey(repoBindingId, revision)

      if (visibleTeam(reader, teamId) && !first.has(key)) first.set(key, release)
    }

    return first
  })

const revertOf = (
  changeRequest: typeof changeRequests.$inferSelect,
  revertedIn: ReadonlyMap<string, { readonly id: string; readonly tag: string; readonly version: string }>
): Pick<ReleaseChangeRequest, 'reverted'> => {
  if (changeRequest.revertedAt === null) return {}
  const revision = changeRequest.revertedByRevision

  const release = revision === null ? undefined : revertedIn.get(revertKey(changeRequest.repoBindingId, revision))

  return {
    reverted: {
      at: changeRequest.revertedAt.toISOString(),
      ...(revision === null ? undefined : { revision }),
      ...(release === undefined ? undefined : { release })
    }
  }
}

/**
 * The merged ChangeRequests whose merge revision is one of a Release's commits, for each of `releaseIds` of one
 * repository, that the reader may see, with their Tasks.
 */
const contentsOfAll = (
  db: Transaction,
  reader: ReleaseReader,
  repository: { readonly workspaceId: string; readonly repoBindingId: string },
  releaseIds: readonly string[]
) =>
  Effect.gen(function* () {
    const contents = new Map<string, ReleaseChangeRequest[]>(releaseIds.map(releaseId => [releaseId, []]))

    if (releaseIds.length === 0) return contents

    const rows = yield* db
      .select({ releaseId: releaseCommits.releaseId, changeRequest: changeRequests })
      .from(changeRequests)
      .innerJoin(
        releaseCommits,
        and(inArray(releaseCommits.releaseId, releaseIds), eq(releaseCommits.revision, changeRequests.mergeRevision))
      )
      .where(
        and(
          eq(changeRequests.repoBindingId, repository.repoBindingId),
          eq(changeRequests.workspaceId, repository.workspaceId),
          eq(changeRequests.status, 'merged'),
          readableBy(reader, changeRequests.teamId)
        )
      )
      .orderBy(desc(changeRequests.updatedAt), desc(changeRequests.id))

    const shown = yield* withTasks(
      db,
      reader,
      rows.map(row => row.changeRequest)
    )

    for (const row of rows) contents.get(row.releaseId)?.push(shown(row.changeRequest))

    return contents
  })

const contentsOf = (db: Transaction, reader: ReleaseReader, release: ReleaseRow) =>
  Effect.map(contentsOfAll(db, reader, release, [release.id]), contents => contents.get(release.id) ?? [])

/**
 * A Workspace's Releases the reader may see, of repositories they may read, newest first, each with what it contains and
 * where it is deployed; with `repoBindingId`, one repository's; with `tag`, that tag's; with `prereleases: false`, full
 * versions only; with `cursor`, those older than the page that gave it.
 */
export const listReleases = (
  db: Transaction,
  reader: ReleaseReader,
  options: {
    readonly repoBindingId?: string
    readonly tag?: string
    readonly prereleases?: boolean
    readonly cursor?: string
    readonly limit?: number
  } = {}
) =>
  Effect.gen(function* () {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200)
    const after = options.cursor === undefined ? undefined : yield* decodeInstantCursor(options.cursor)

    const found = yield* db
      .select({ release: releases, binding: bindingShown, cursorAt: cursorInstantOf(releases.publishedAt) })
      .from(releases)
      .innerJoin(repoBindings, eq(repoBindings.id, releases.repoBindingId))
      .where(
        and(
          eq(releases.workspaceId, reader.workspaceId),
          options.repoBindingId === undefined ? undefined : eq(releases.repoBindingId, options.repoBindingId),
          options.tag === undefined ? undefined : eq(releases.tag, options.tag),
          options.prereleases === false ? eq(releases.prerelease, false) : undefined,
          readableBy(reader, releases.teamId),
          readableBy(reader, repoBindings.teamId),
          after === undefined
            ? undefined
            : sql`(${releases.publishedAt}, ${releases.id}) < (${after.createdAt}::timestamp, ${after.id})`
        )
      )
      .orderBy(desc(releases.publishedAt), desc(releases.id))
      .limit(limit + 1)

    const rows = found.slice(0, limit)
    const last = found.length > limit ? rows.at(-1) : undefined

    const shown = new Map<string, Release>()
    const contents = new Map<string, readonly ReleaseChangeRequest[]>()
    const deployTargets = new Map<string, readonly ReleaseDeployTarget[]>()

    for (const binding of new Map(rows.map(row => [row.binding.id, row.binding])).values()) {
      const ofRepository = rows.flatMap(({ release }) => (release.repoBindingId === binding.id ? [release] : []))

      for (const [releaseId, changeRequestsIn] of yield* contentsOfAll(
        db,
        reader,
        { workspaceId: reader.workspaceId, repoBindingId: binding.id },
        ofRepository.map(release => release.id)
      ))
        contents.set(releaseId, changeRequestsIn)

      const byTag = yield* deployTargetsByTag(db, reader, binding, ofRepository)

      const show = yield* shownReleases(db, binding, ofRepository)

      for (const release of ofRepository) {
        shown.set(release.id, show(release))
        deployTargets.set(release.id, byTag.get(release.tag) ?? [])
      }
    }

    return {
      items: rows.flatMap(({ release: { id } }): ReleaseListItem[] => {
        const release = shown.get(id)

        return release === undefined
          ? []
          : [{ ...release, changeRequests: contents.get(id) ?? [], deployTargets: deployTargets.get(id) ?? [] }]
      }),
      ...(last === undefined
        ? undefined
        : { nextCursor: encodeInstantCursor({ cursorAt: last.cursorAt, id: last.release.id }) })
    }
  })

/** One Release the reader may see, of a repository they may read, with its repository's name. */
const readableRelease = (db: Transaction, reader: ReleaseReader, releaseId: string) =>
  Effect.map(
    db
      .select({ release: releases, binding: bindingShown })
      .from(releases)
      .innerJoin(repoBindings, eq(repoBindings.id, releases.repoBindingId))
      .where(and(eq(releases.id, releaseId), eq(releases.workspaceId, reader.workspaceId)))
      .limit(1),
    ([row]) =>
      row === undefined || !visibleTeam(reader, row.release.teamId) || !visibleTeam(reader, row.binding.teamId)
        ? undefined
        : row
  )

/**
 * One Release the reader may see, with where it is deployed and the ChangeRequests it contains and their Tasks, leaving
 * out those the reader may not see; a prerelease names the previous prerelease of its version Kitman recorded, and what
 * it adds to it.
 */
export const releaseDetail = (db: Transaction, reader: ReleaseReader, releaseId: string) =>
  Effect.gen(function* () {
    const row = yield* readableRelease(db, reader, releaseId)

    if (row === undefined) return undefined
    const changeRequestsIn = yield* contentsOf(db, reader, row.release)
    const byTag = yield* deployTargetsByTag(db, reader, row.binding, [row.release])
    const show = yield* shownReleases(db, row.binding, [row.release])

    const detail: ReleaseDetail = {
      ...show(row.release),
      changeRequests: changeRequestsIn,
      deployTargets: byTag.get(row.release.tag) ?? []
    }

    if (!row.release.prerelease) return detail

    const siblings = (yield* db
      .select()
      .from(releases)
      .where(
        and(
          eq(releases.repoBindingId, row.release.repoBindingId),
          eq(releases.prerelease, true),
          ne(releases.id, row.release.id)
        )
      )).filter(sibling => visibleTeam(reader, sibling.teamId))

    const previousTag = previousPrereleaseTag(
      row.release.tag,
      siblings.map(sibling => sibling.tag)
    )

    const previous = siblings.find(sibling => sibling.tag === previousTag)

    if (previous === undefined) return detail
    const had = new Set((yield* contentsOf(db, reader, previous)).map(changeRequest => changeRequest.id))

    return {
      ...detail,
      previousPrerelease: previous.tag,
      sincePrerelease: changeRequestsIn.filter(changeRequest => !had.has(changeRequest.id)).map(item => item.id)
    } satisfies ReleaseDetail
  })

/** How many waiting Releases, and how many Deploys, a Deploy Target's view lists. */
const targetViewLimit = 20

/**
 * A repository's Deploy Targets, if the reader may see it, in its order and then any other with a Deploy or Runners: each with
 * the Release it runs and since when, the Releases published after that one which have not reached it with their
 * ChangeRequests and Tasks, and its Deploys newest first.
 */
export const deployTargetsView = (db: Transaction, reader: ReleaseReader, repoBindingId: string) =>
  Effect.gen(function* () {
    const state = yield* deployTargetsOf(db, reader, repoBindingId)

    if (state === undefined) return undefined
    const [binding] = yield* db.select(bindingShown).from(repoBindings).where(eq(repoBindings.id, state.repoBindingId))

    if (binding === undefined) return undefined

    const runningTags = [
      ...new Set(state.targets.flatMap(target => (target.running === undefined ? [] : [target.running.tag])))
    ]

    const runningReleases =
      runningTags.length === 0
        ? []
        : yield* db
            .select()
            .from(releases)
            .where(and(eq(releases.repoBindingId, binding.id), inArray(releases.tag, runningTags)))

    const releaseOfTag = new Map(runningReleases.map(release => [release.tag, release]))

    const listed = yield* Effect.forEach(state.targets, target =>
      Effect.gen(function* () {
        const running = target.running
        const recorded = running === undefined ? undefined : releaseOfTag.get(running.tag)

        // Unfiltered by the reader's Teams, so what waits is the same for everyone.
        const releaseRunning =
          recorded !== undefined && mayBeSameRevision(running?.revision ?? null, recorded.revision)
            ? recorded
            : undefined

        const runningRelease =
          releaseRunning?.teamId === null || releaseRunning?.teamId === undefined
            ? releaseRunning
            : reader.hiddenTeamIds.has(releaseRunning.teamId)
              ? undefined
              : releaseRunning

        const cutAfter = releaseRunning?.publishedAt ?? (running === undefined ? undefined : toDate(running.since))

        const waiting = yield* db
          .select()
          .from(releases)
          .where(
            and(
              eq(releases.repoBindingId, binding.id),
              readableBy(reader, releases.teamId),
              cutAfter === undefined ? undefined : gt(releases.publishedAt, cutAfter),
              releaseRunning === undefined ? undefined : ne(releases.tag, releaseRunning.tag)
            )
          )
          .orderBy(desc(releases.publishedAt), desc(releases.id))
          .limit(targetViewLimit + 1)

        const history = yield* listDeploys(db, reader, {
          repoBindingId: binding.id,
          target: target.target,
          limit: targetViewLimit + 1
        })

        return { target, runningRelease, waiting, history: history.items }
      })
    )

    const waitingRows = [...new Map(listed.flatMap(item => item.waiting).map(row => [row.id, row])).values()]

    const contents = yield* contentsOfAll(
      db,
      reader,
      { workspaceId: reader.workspaceId, repoBindingId: binding.id },
      waitingRows.map(row => row.id)
    )

    const latestDeploys = yield* latestDeploysOfTags(db, reader, binding, waitingRows)

    const show = yield* shownReleases(db, binding, [
      ...waitingRows,
      ...listed.flatMap(({ runningRelease }) => runningRelease ?? [])
    ])

    const targets = listed.map(({ target, runningRelease, waiting, history }): DeployTargetView => ({
      target: target.target,
      listed: target.listed,
      ...(target.runners === undefined ? undefined : { runners: target.runners }),
      ...(target.consent === undefined ? undefined : { consent: target.consent }),
      ...(target.approval === undefined ? undefined : { approval: target.approval }),
      ...(target.running === undefined ? undefined : { running: target.running }),
      ...(runningRelease === undefined ? undefined : { runningRelease: show(runningRelease) }),
      waiting: waiting.slice(0, targetViewLimit).map(row => {
        const latestDeploy = latestDeploys.get(deployKey(target.target, row.tag))

        return {
          ...show(row),
          changeRequests: contents.get(row.id) ?? [],
          ...(latestDeploy === undefined ? undefined : { latestDeploy })
        }
      }),
      waitingTruncated: waiting.length > targetViewLimit,
      history: history.slice(0, targetViewLimit),
      historyTruncated: history.length > targetViewLimit
    }))

    return {
      repoBindingId: binding.id,
      repository: state.repository,
      ...(binding.teamId === null || reader.hiddenTeamIds.has(binding.teamId) ? undefined : { teamId: binding.teamId }),
      targets
    } satisfies DeployTargetsView
  })

/** How many merged ChangeRequests a branch lists as waiting for its next Release. */
const unreleasedLimit = 100

/** A repository's Releases by what follows what: a Release's previous full version, where Kitman recorded it. */
const releaseLines = <Row extends Pick<ReleaseRow, 'tag' | 'previousTag'>>(recorded: readonly Row[]) => {
  const byTag = new Map(recorded.map(release => [release.tag, release]))

  const previousOf = (release: Row) => (release.previousTag === null ? undefined : byTag.get(release.previousTag))

  /** A Release and those it follows by previous full version, newest first. */
  const lineOf = (release: Row) => {
    const line = new Set<Row>()

    for (let next: Row | undefined = release; next !== undefined && !line.has(next); next = previousOf(next))
      line.add(next)

    return [...line]
  }

  return { previousOf, lineOf }
}

/** A repository's Releases, newest first, by what decides which merged ChangeRequests they contain. */
const recordedReleases = (db: Transaction, repoBindingId: string) =>
  db
    .select({
      id: releases.id,
      teamId: releases.teamId,
      tag: releases.tag,
      version: releases.version,
      branch: releases.branch,
      previousTag: releases.previousTag,
      state: releases.state,
      publishedAt: releases.publishedAt,
      createdAt: releases.createdAt
    })
    .from(releases)
    .where(eq(releases.repoBindingId, repoBindingId))
    .orderBy(desc(releases.publishedAt), desc(releases.id))

type RecordedRelease = Effect.Success<ReturnType<typeof recordedReleases>>[number]

type UnreleasedBinding = Pick<typeof repoBindings.$inferSelect, 'id' | 'workspaceId' | 'defaultTargetBranch'>

const mergedAfter = (at: Date) => sql`${changeRequests.mergedAt} > ${at.toISOString()}::timestamp`

/**
 * What holds for a merged ChangeRequest the reader may see that no Release of the repository contains, given its
 * `recorded` Releases. A ChangeRequest that merged before the repository's first recorded Release counts as released.
 * So does one that merged before the branch's newest Release while its own merge revision is unknown, and one that
 * merged by when what Kitman lacks of the Releases cut from the branch, or followed by its newest, was published: a
 * Release it has not read, or a full version it never recorded, published at the latest with the first Release recorded
 * to follow it.
 */
const unreleasedIn = (reader: ReleaseReader, binding: UnreleasedBinding, recorded: readonly RecordedRelease[]) => {
  const firstPublished = recorded.at(-1)?.publishedAt
  const { previousOf, lineOf } = releaseLines(recorded)

  const latestOf = (times: readonly Date[]) => [...times].sort((one, other) => other.getTime() - one.getTime())[0]

  const firstFollowing = new Map(recorded.map(release => [release.previousTag, release.publishedAt]))

  /** By when what Kitman lacks of a Release, or of the full version before it, was published. */
  const gapOf = (release: RecordedRelease) =>
    release.state !== 'read'
      ? release.publishedAt
      : release.previousTag !== null && previousOf(release) === undefined
        ? firstFollowing.get(release.previousTag)
        : undefined

  const newestGap = (among: readonly RecordedRelease[]) => latestOf(among.flatMap(release => gapOf(release) ?? []))

  const cutFrom = new Map<string, RecordedRelease[]>()

  for (const release of recorded) {
    const branch = release.branch ?? binding.defaultTargetBranch
    cutFrom.set(branch, [...(cutFrom.get(branch) ?? []), release])
  }

  const branchesCutFrom = [...cutFrom].flatMap(([branch, [newest, ...older]]) => {
    if (newest === undefined) return []

    return [{ branch, newest, gap: newestGap([newest, ...older, ...lineOf(newest)]) }]
  })

  return {
    cutFrom,
    /** By when what Kitman lacks of any of its Releases was published. */
    repositoryGap: newestGap(recorded),
    unreleased: and(
      eq(changeRequests.repoBindingId, binding.id),
      eq(changeRequests.workspaceId, binding.workspaceId),
      eq(changeRequests.status, 'merged'),
      readableBy(reader, changeRequests.teamId),
      firstPublished === undefined
        ? undefined
        : sql`${changeRequests.mergedAt} >= ${firstPublished.toISOString()}::timestamp`,
      sql`NOT EXISTS (SELECT 1 FROM ${releaseCommits} INNER JOIN ${releases} ON ${releases.id} = ${releaseCommits.releaseId} WHERE ${releases.repoBindingId} = ${binding.id} AND ${releaseCommits.revision} = ${changeRequests.mergeRevision})`,
      ...branchesCutFrom.map(({ branch, newest, gap }) =>
        or(
          ne(changeRequests.targetBranch, branch),
          and(
            gap === undefined ? undefined : mergedAfter(gap),
            or(isNotNull(changeRequests.mergeRevision), mergedAfter(newest.publishedAt))
          )
        )
      )
    )
  }
}

/**
 * Per branch of a repository the reader may read, the merged ChangeRequests no Release contains, as `unreleasedIn`
 * tells. One that merged by when what Kitman lacks of a Release from elsewhere was published, or before the
 * repository's newest Release was published while its own merge revision is unknown, is listed, and its branch says it
 * may be released.
 */
export const unreleasedChanges = (db: Transaction, reader: ReleaseReader, repoBindingId: string) =>
  Effect.gen(function* () {
    const [binding] = yield* db
      .select()
      .from(repoBindings)
      .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, reader.workspaceId)))
      .limit(1)

    if (binding === undefined || !visibleTeam(reader, binding.teamId)) return undefined

    const recorded = yield* recordedReleases(db, binding.id)
    const { cutFrom, repositoryGap, unreleased } = unreleasedIn(reader, binding, recorded)
    const mergedBy = (at: Date) => sql`${changeRequests.mergedAt} <= ${at.toISOString()}::timestamp`
    const newestPublished = recorded[0]?.publishedAt

    const mayBeReleased = or(
      repositoryGap === undefined ? undefined : mergedBy(repositoryGap),
      newestPublished === undefined ? undefined : and(isNull(changeRequests.mergeRevision), mergedBy(newestPublished))
    )

    const waiting = db.$with('waiting').as(
      db
        .select({
          id: changeRequests.id,
          position:
            sql<number>`row_number() OVER (PARTITION BY ${changeRequests.targetBranch} ORDER BY ${changeRequests.mergedAt} DESC, ${changeRequests.id} DESC)`.as(
              'position'
            ),
          mayBeReleased: (mayBeReleased === undefined
            ? sql<boolean>`false`
            : sql<boolean>`bool_or(${mayBeReleased}) OVER (PARTITION BY ${changeRequests.targetBranch})`
          ).as('may_be_released')
        })
        .from(changeRequests)
        .where(unreleased)
    )

    const listed = yield* db
      .with(waiting)
      .select({ changeRequest: changeRequests, mayBeReleased: waiting.mayBeReleased })
      .from(waiting)
      .innerJoin(changeRequests, eq(changeRequests.id, waiting.id))
      .where(lte(waiting.position, unreleasedLimit + 1))
      .orderBy(desc(changeRequests.mergedAt), desc(changeRequests.id))

    const names = [
      ...new Set([
        ...listed.map(row => row.changeRequest.targetBranch),
        ...recorded.flatMap(release =>
          release.branch === null || !visibleTeam(reader, release.teamId) ? [] : [release.branch]
        )
      ])
    ]
      .filter(name => name !== binding.defaultTargetBranch)
      .sort()

    const perBranch = [binding.defaultTargetBranch, ...names].map(branch => ({
      branch,
      newest: cutFrom.get(branch)?.[0],
      merged: listed.filter(row => row.changeRequest.targetBranch === branch)
    }))

    const shown = yield* withTasks(
      db,
      reader,
      perBranch.flatMap(({ merged }) => merged.slice(0, unreleasedLimit).map(row => row.changeRequest))
    )

    return {
      repoBindingId: binding.id,
      repository: `${binding.owner}/${binding.name}`,
      branches: perBranch.map(({ branch, newest, merged }) => {
        const visible = newest !== undefined && visibleTeam(reader, newest.teamId)

        return {
          branch,
          default: branch === binding.defaultTargetBranch,
          ...(visible ? { since: newest.tag } : undefined),
          sinceHidden: newest !== undefined && !visible,
          changeRequests: merged.slice(0, unreleasedLimit).map(row => shown(row.changeRequest)),
          truncated: merged.length > unreleasedLimit,
          mayBeReleased: merged.some(row => row.mayBeReleased)
        }
      })
    } satisfies UnreleasedBranches
  })

/** The earliest of the known times. */
const earliestOf = (times: readonly (Date | null)[]) =>
  times.reduce((earliest, at) => (earliest === null || (at !== null && at < earliest) ? at : earliest), null)

/**
 * The ChangeRequests merged by `mergedBy` into another branch than `branches` whose work no Release contains and which
 * reached a branch to release from: one of `branches`, or a Mission of theirs' own. Each with when it first did.
 */
const reachedSince = (
  db: Transaction,
  reader: ReleaseReader,
  binding: UnreleasedBinding,
  recorded: readonly RecordedRelease[],
  { branches, mergedBy }: { readonly branches: readonly string[]; readonly mergedBy: Date }
) =>
  Effect.gen(function* () {
    const elsewhere = yield* db
      .selectDistinct({
        id: changeRequests.id,
        target: changeRequests.targetBranch,
        mergedAt: changeRequests.mergedAt,
        missionBranch: missions.targetBranch
      })
      .from(changeRequests)
      .leftJoin(changeRequestTasks, and(eq(changeRequestTasks.changeRequestId, changeRequests.id), linked))
      .leftJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
      .leftJoin(missions, eq(missions.id, tasks.missionId))
      .where(
        and(
          unreleasedIn(reader, binding, recorded).unreleased,
          isNull(changeRequests.revertedAt),
          lte(changeRequests.mergedAt, mergedBy),
          notInArray(changeRequests.targetBranch, [...branches])
        )
      )

    const missionBranches = elsewhere.flatMap(({ missionBranch }) => missionBranch ?? [])
    const reached = new Map<string, { readonly at: Date | null; readonly through: readonly string[] }>()

    for (const branch of new Set([...branches, ...missionBranches])) {
      const from = elsewhere.filter(row => branches.includes(branch) || row.missionBranch === branch)

      const deliveries = yield* deliveriesOnto(
        db,
        { workspaceId: binding.workspaceId, repoBindingId: binding.id, branch },
        from.map(row => row.target)
      )

      for (const { id, target, mergedAt } of from) {
        const through = deliveries(target, mergedAt)

        if (through === undefined) continue

        const before = reached.get(id)
        const arrivals = through.length === 0 ? [mergedAt] : through.map(delivery => delivery.mergedAt)

        reached.set(id, {
          at: earliestOf([before?.at ?? null, ...arrivals]),
          through: [...(before?.through ?? []), ...through.map(delivery => delivery.id)]
        })
      }
    }

    const through = [...new Set([...reached.values()].flatMap(row => row.through))]

    // Whoever may see the delivering ChangeRequest, it decides whether a Release has the work.
    const { unreleased } = unreleasedIn({ ...reader, hiddenTeamIds: new Set() }, binding, recorded)

    const waiting = new Set(
      through.length === 0
        ? []
        : (yield* db
            .select({ id: changeRequests.id })
            .from(changeRequests)
            .where(and(unreleased, inArray(changeRequests.id, through)))).map(row => row.id)
    )

    return new Map(
      [...reached].flatMap(([id, row]) =>
        row.through.every(delivery => waiting.has(delivery)) ? [[id, row.at] as const] : []
      )
    )
  })

const waitingLimit = 20

/**
 * What waits for a repository's next Release: the merged ChangeRequests the reader may see that no Release contains and
 * no revert took out, merged after its latest Release, or before it into the default branch or the one it was cut from, or
 * into another whose work is on a branch to release from since (see `reachedSince`); ever, when it was never released.
 */
export const waitingChanges = (db: Transaction, reader: ReleaseReader, binding: UnreleasedBinding) =>
  Effect.gen(function* () {
    const recorded = yield* recordedReleases(db, binding.id)
    const [latest] = recorded

    const branches = [
      ...new Set([
        binding.defaultTargetBranch,
        ...(latest === undefined || latest.branch === null ? [] : [latest.branch])
      ])
    ]

    const reached =
      latest === undefined
        ? new Map<string, Date | null>()
        : yield* reachedSince(db, reader, binding, recorded, { branches, mergedBy: latest.publishedAt })

    const deliveredSince = [...reached.keys()]

    const waiting = and(
      unreleasedIn(reader, binding, recorded).unreleased,
      isNull(changeRequests.revertedAt),
      latest === undefined
        ? undefined
        : or(
            mergedAfter(latest.publishedAt),
            inArray(changeRequests.targetBranch, branches),
            inArray(changeRequests.id, deliveredSince)
          )
    )

    const rows = yield* db
      .select({
        changeRequest: changeRequests,
        count: sql<number>`count(*) OVER ()`.mapWith(Number),
        // Work delivered from another branch waits from its delivery, not from its own merge.
        firstMergedAt:
          sql<Date | null>`min(${changeRequests.mergedAt}) FILTER (WHERE ${notInArray(changeRequests.id, deliveredSince)}) OVER ()`.mapWith(
            changeRequests.mergedAt
          )
      })
      .from(changeRequests)
      .where(waiting)
      .orderBy(desc(changeRequests.mergedAt), desc(changeRequests.id))
      .limit(waitingLimit)

    const listed = rows.map(row => row.changeRequest)
    const shown = yield* withTasks(db, reader, listed)

    return {
      latest,
      latestHidden: latest !== undefined && !visibleTeam(reader, latest.teamId),
      /** Holds for each of them, listed or not. */
      waiting,
      count: rows[0]?.count ?? 0,
      firstWaitingAt: earliestOf([rows[0]?.firstMergedAt ?? null, ...reached.values()]) ?? undefined,
      changeRequests: listed.map(shown)
    }
  })

/** The ids of the merged ChangeRequests whose merge revision is one of some Releases' commits. */
const changeRequestIdsIn = (
  db: Transaction,
  repository: { readonly workspaceId: string; readonly repoBindingId: string },
  releaseIds: readonly string[]
) =>
  releaseIds.length === 0
    ? Effect.succeed(new Set<string>())
    : Effect.map(
        db
          .selectDistinct({ id: changeRequests.id })
          .from(changeRequests)
          .innerJoin(
            releaseCommits,
            and(
              inArray(releaseCommits.releaseId, releaseIds),
              eq(releaseCommits.revision, changeRequests.mergeRevision)
            )
          )
          .where(
            and(
              eq(changeRequests.repoBindingId, repository.repoBindingId),
              eq(changeRequests.workspaceId, repository.workspaceId),
              eq(changeRequests.status, 'merged')
            )
          ),
        rows => new Set(rows.map(row => row.id))
      )

/**
 * Two Releases of one repository the reader may see, the older first, and what the newer has that the older lacks:
 * the ChangeRequests of the newer and the Releases it follows by previous full version, back to where that line meets
 * the older's, less those of the older and the Releases it follows down to there.
 */
export const compareReleases = (db: Transaction, reader: ReleaseReader, oneId: string, otherId: string) =>
  Effect.gen(function* () {
    const one = yield* readableRelease(db, reader, oneId)
    const other = yield* readableRelease(db, reader, otherId)

    if (one === undefined || other === undefined || one.release.repoBindingId !== other.release.repoBindingId)
      return undefined

    const [from, to] =
      one.release.publishedAt.getTime() < other.release.publishedAt.getTime() ||
      (one.release.publishedAt.getTime() === other.release.publishedAt.getTime() && one.release.id < other.release.id)
        ? [one, other]
        : [other, one]

    const recorded = yield* db.select().from(releases).where(eq(releases.repoBindingId, to.release.repoBindingId))
    const { lineOf } = releaseLines(recorded)
    const fromLine = lineOf(recorded.find(release => release.id === from.release.id) ?? from.release)
    const toLine = lineOf(recorded.find(release => release.id === to.release.id) ?? to.release)
    const meeting = toLine.find(release => fromLine.includes(release))
    const fromOnly = meeting === undefined ? fromLine : fromLine.slice(0, fromLine.indexOf(meeting))
    const toOnly = meeting === undefined ? toLine : toLine.slice(0, toLine.indexOf(meeting))
    const meet = meeting !== undefined || fromLine.at(-1)?.previousTag === toLine.at(-1)?.previousTag

    // Releases older than where the lines meet hold only commits older than any of `toOnly` holds.
    const had = yield* changeRequestIdsIn(
      db,
      to.release,
      fromOnly.map(release => release.id)
    )

    const contents = yield* contentsOfAll(
      db,
      reader,
      to.release,
      toOnly.map(release => release.id)
    )

    const added = new Map<string, ReleaseChangeRequest>()

    for (const release of toOnly)
      for (const changeRequest of contents.get(release.id) ?? [])
        if (!had.has(changeRequest.id) && !added.has(changeRequest.id)) added.set(changeRequest.id, changeRequest)

    const show = yield* shownReleases(db, to.binding, [from.release, to.release])

    return {
      from: show(from.release),
      to: show(to.release),
      changeRequests: [...added.values()],
      incomplete: !meet || [...toOnly, ...fromOnly].some(release => release.state !== 'read')
    } satisfies ReleaseComparison
  })

/** The repository a forge's webhook names, for recording a release published there. */
export const repoBindingFor = (
  db: Transaction,
  repository: {
    readonly workspaceId: string
    readonly provider: string
    readonly host: string
    readonly owner: string
    readonly name: string
  }
) =>
  Effect.map(
    db
      .select()
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.workspaceId, repository.workspaceId),
          sql`${repoBindings.provider} = ${repository.provider}`,
          sql`lower(${repoBindings.host}) = lower(${repository.host})`,
          sql`lower(${repoBindings.owner}) = lower(${repository.owner})`,
          sql`lower(${repoBindings.name}) = lower(${repository.name})`
        )
      )
      // A removed binding may stand beside the active one.
      .orderBy(desc(sql`${repoBindings.status} = 'active'`))
      .limit(1),
    ([binding]) => binding
  )

/** Release records: reads their contents from the forge and records the releases a forge's webhook reports. */
export class ReleaseRecords extends Context.Service<
  ReleaseRecords,
  {
    readonly readPending: Effect.Effect<{ readonly read: number; readonly failed: number }, Error>
    readonly record: (facts: ReleaseFacts) => Effect.Effect<Release | undefined, Error>
    /**
     * Records a release a forge's webhook reports published on a repository Kitman binds in the Workspace, with no Run;
     * undefined when Kitman binds no such repository.
     */
    readonly recordPublished: (
      repository: {
        readonly workspaceId: string
        readonly provider: string
        readonly host: string
        readonly owner: string
        readonly name: string
      },
      facts: Omit<ReleaseFacts, 'workspaceId' | 'teamId' | 'repoBindingId' | 'runId' | 'previousTag'>
    ) => Effect.Effect<Release | undefined, Error>
  }
>()('ReleaseRecords') {}

export const ReleaseRecordsLive = Layer.effect(
  ReleaseRecords,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const notifications = yield* Notifications
    const progress = yield* TaskProgress
    const histories = yield* ReleaseHistories

    const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(KitmanDb, db),
        Effect.provideService(Notifications, notifications),
        Effect.provideService(TaskProgress, progress),
        Effect.provideService(ReleaseHistories, histories)
      )

    const record = (facts: ReleaseFacts) =>
      provided(
        Effect.gen(function* () {
          const recorded = yield* db.transaction(tx => recordReleaseIn(tx, facts))

          if (recorded === undefined) return undefined

          const [binding] = yield* db
            .select({ id: repoBindings.id, owner: repoBindings.owner, name: repoBindings.name })
            .from(repoBindings)
            .where(eq(repoBindings.id, recorded.repoBindingId))

          return binding === undefined ? undefined : (yield* shownReleases(db, binding, [recorded]))(recorded)
        })
      )

    const milestoneCatchupIntervalMs = 15 * 60_000
    let lastMilestoneScanMs = (yield* currentDate).getTime()

    return ReleaseRecords.of({
      readPending: provided(
        Effect.tap(readPendingReleases, result =>
          Effect.gen(function* () {
            const nowMs = (yield* currentDate).getTime()

            if (result.read === 0 && nowMs - lastMilestoneScanMs < milestoneCatchupIntervalMs) return
            yield* applyReleasedMilestones
            lastMilestoneScanMs = nowMs
          })
        )
      ),
      record,
      recordPublished: (repository, facts) =>
        Effect.flatMap(repoBindingFor(db, repository), binding =>
          binding === undefined
            ? Effect.undefined
            : record({ ...facts, workspaceId: binding.workspaceId, teamId: binding.teamId, repoBindingId: binding.id })
        )
    })
  })
)
