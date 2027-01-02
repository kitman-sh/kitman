import {
  LoopLayers,
  releaseDueEvent,
  resolveLayered,
  type AutomaticStart,
  type Event,
  type LoopLayer
} from '@kitman/core'
import type { LoopRole } from '@kitman/core/kit-declarations'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import {
  eventLoopStarts,
  events,
  members,
  organizations,
  scheduleVersions,
  tasks,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { currentDate } from '@kitman/core/time'
import { and, desc, eq, isNull, or } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { admissionGateIn, lockedDispatchIn, markDispatchedIn, queueDispatchIn } from './admission-hold'
import { ApplicationError } from './errors'
import { eventSeenIn } from './event-audience'
import { KitmanDb } from './db'
import { filterMatches, resolveEventWaits, valueAt } from './event-waits'
import { loopListings, type LoopListing, type resolveProgramLoop } from './loop-catalog'
import { settleEnqueuedGrantActOfEventIn } from './mission-delivery-grant'
import type { Transaction } from './program-journal'
import { roleOf } from './program-run/admission'
import { admitIn, namedTask, worksOnRepository } from './program-run.store'
import { taskSimilarIn } from './similar-task'
import { Notifications } from '@kitman/tasks/application'
import { teamWhenClauseSwitches, whenClausesOff } from './when-clause-switches'
import { whenClauses } from './when-clauses'
import { legacyReleaseDue } from './release-trigger'

/** What an Event did to one program Loop: the Run it started, or why it started none. */
export type ProgramStart =
  | { readonly loop: string; readonly runId: string }
  | { readonly loop: string; readonly rejection: string }

const boundInput = (bindings: JsonObject, data: JsonValue): JsonObject =>
  Object.fromEntries(
    Object.entries(bindings).flatMap(([field, path]) => {
      const value = RuntimeType.isString(path) ? valueAt(data, path) : undefined

      return value === undefined ? [] : [[field, value]]
    })
  )

type Candidate = {
  readonly loop: string
  readonly layer: LoopLayer
  readonly digest: string
  readonly manifest: JsonValue
  readonly input: JsonValue
  /** The When Clause that matched, and the values its Kit gives the Runs it starts. */
  readonly when?: { readonly name: string; readonly values: JsonObject; readonly formerly?: string }
  /** Why it starts no Run, though its When Clause matched. */
  readonly refusal?: string
  readonly deployed: LoopListing['kitVersion']
  readonly resolved: NonNullable<Effect.Success<ReturnType<typeof resolveProgramLoop>>>
  /** The person who published the Schedule version that fired. */
  readonly scheduledBy?: string
  /** The repository the Schedule that fired was turned on for. */
  readonly scheduledRepoBindingId?: string
}

/** One transaction's Loop listings by Workspace and Team; nothing that takes in Events deploys a Kit. */
export type ListingsRead = Map<string, Effect.Success<ReturnType<typeof loopListings>>>

const listingsFor = (tx: Transaction, event: Event, read: ListingsRead) =>
  Effect.gen(function* () {
    const key = `${event.workspaceId}/${event.teamId ?? ''}`
    const known = read.get(key)

    if (known !== undefined) return known

    const listings = yield* loopListings(tx, {
      workspaceId: event.workspaceId,
      teamId: event.teamId ?? undefined
    })

    read.set(key, listings)

    return listings
  })

/** Each Loop as it resolves for the Event's Workspace and Team, the version `admitIn` would run. */
const resolvedLoops = (tx: Transaction, event: Event, read: ListingsRead) =>
  Effect.map(listingsFor(tx, event, read), listings =>
    [...new Set(LoopLayers.flatMap(layer => listings[layer].map(listing => listing.id)))].flatMap(id => {
      const resolved = resolveLayered(id, listings)

      return resolved === undefined
        ? []
        : [
            {
              loop: id,
              layer: resolved.layer,
              digest: resolved.entry.digest,
              manifest: resolved.entry.manifest,
              deployed: resolved.entry.kitVersion,
              resolved
            }
          ]
    })
  )

/** Roles a Team runs one Loop of per Event: two release-role Loops would each cut and tag a version. */
const oneLoopRoles: ReadonlySet<LoopRole> = new Set(['release'])

const moreThanOneOfRole = (role: LoopRole, eventType: string, loops: readonly string[]) =>
  `More than one Loop of the ${role} role has a When Clause on ${eventType} its Team has on: ${loops.join(' and ')}; keep one`

/** Whether a When Clause of `loop` starts on the Event: it matches, and the Team has it on and no layer turned it off. */
const clauseStarts = (tx: Transaction, event: Event) =>
  Effect.gen(function* () {
    const isOn = yield* teamWhenClauseSwitches(tx, event.teamId)
    const isOff = yield* whenClausesOff(tx, { workspaceId: event.workspaceId, teamId: event.teamId })

    return (loop: string, when: ReturnType<typeof whenClauses>[number]) =>
      when.event === event.eventType &&
      filterMatches(when.filter, event.payload.data) &&
      isOn({ loop, event: when.event, optIn: when.optIn }) &&
      !isOff(loop, when.name, when.formerly)
  })

/** Why each Loop starts nothing because another of its role would start on the Event too, by Loop. */
const roleRefusals = (matched: readonly { readonly loop: string; readonly manifest: JsonValue }[], eventType: string) =>
  new Map(
    [...oneLoopRoles].flatMap(role => {
      const loops = matched.flatMap(entry => (roleOf(entry.manifest, entry.loop) === role ? [entry.loop] : []))

      return loops.length > 1 ? loops.map(loop => [loop, moreThanOneOfRole(role, eventType, loops)] as const) : []
    })
  )

/**
 * A Schedule's fire starts its Loop with the Schedule's Input; any other Event starts each Loop a When Clause matches
 * that the Event's Team has on.
 */
const candidatesFor = (tx: Transaction, event: Event, read: ListingsRead) =>
  Effect.gen(function* () {
    if (event.source.kind === 'schedule') {
      if (event.subject?.kind !== 'loop') return []

      const loop = event.subject.id
      const bundle = (yield* resolvedLoops(tx, event, read)).find(entry => entry.loop === loop)

      if (bundle === undefined) return []

      const [schedule] = yield* tx
        .select({
          input: scheduleVersions.inputJson,
          createdByActorType: scheduleVersions.createdByActorType,
          createdByActorId: scheduleVersions.createdByActorId,
          repoBindingId: scheduleVersions.repoBindingId
        })
        .from(scheduleVersions)
        .where(
          and(
            eq(scheduleVersions.workspaceId, event.workspaceId),
            eq(scheduleVersions.scheduleId, event.source.scheduleId),
            eq(scheduleVersions.version, event.source.scheduleVersion)
          )
        )
        .limit(1)

      return [
        {
          ...bundle,
          input: schedule?.input ?? {},
          ...(schedule?.createdByActorType === 'human' ? { scheduledBy: schedule.createdByActorId } : undefined),
          ...(schedule?.repoBindingId == null ? undefined : { scheduledRepoBindingId: schedule.repoBindingId })
        }
      ]
    }

    const starts = yield* clauseStarts(tx, event)

    const matched = (yield* resolvedLoops(tx, event, read)).flatMap(resolved => {
      const clause = whenClauses(resolved.manifest).find(when => starts(resolved.loop, when))

      return clause === undefined ? [] : [{ resolved, clause }]
    })

    const refusedByRole = roleRefusals(
      matched.map(({ resolved }) => resolved),
      event.eventType
    )

    return yield* Effect.forEach(matched, ({ resolved, clause }) =>
      Effect.gen(function* () {
        const bound =
          event.eventType === releaseDueEvent
            ? yield* legacyReleaseDue(tx, Object.values(clause.input).filter(RuntimeType.isString), event.payload.data)
            : { data: event.payload.data }

        const refusal = refusedByRole.get(resolved.loop) ?? ('refusal' in bound ? bound.refusal : undefined)

        const candidate: Candidate = {
          ...resolved,
          input: boundInput(clause.input, 'data' in bound ? bound.data : event.payload.data),
          ...(refusal === undefined ? undefined : { refusal }),
          when: {
            name: clause.name,
            values: clause.values,
            ...(clause.formerly === undefined ? undefined : { formerly: clause.formerly })
          }
        }

        return candidate
      })
    )
  })

/** A Task's assignee, the Delivery Owner of the Runs Events and Schedules start for it. */
const assigneeOf = (tx: Transaction, taskId: string | undefined) =>
  taskId === undefined
    ? Effect.undefined
    : Effect.map(
        tx.select({ assigneeId: tasks.assigneeId }).from(tasks).where(eq(tasks.id, taskId)).limit(1),
        ([task]) => task?.assigneeId ?? undefined
      )

/** Who an automatic start acts for: the person who published the Schedule version that fired, else who deployed its Kit. */
type Starter = { readonly actsFor: string } | { readonly rejection: string }

const admitAutomatically = (tx: Transaction, event: Event, candidate: Candidate, starter: Starter) =>
  Effect.gen(function* () {
    if ('rejection' in starter) return starter.rejection

    if (candidate.refusal !== undefined) return candidate.refusal

    const { teamId } = event

    if (teamId === undefined && worksOnRepository(candidate.manifest))
      return 'The Loop works on a repository, and the Event names no Team to find one in'

    return yield* Effect.gen(function* () {
      const taskId = yield* namedTask(tx, event.workspaceId, candidate.input)

      return yield* admitIn(
        tx,
        {
          workspaceId: event.workspaceId,
          ...(teamId === undefined ? undefined : { teamId }),
          ...(taskId === undefined ? undefined : { taskId }),
          ...(candidate.scheduledRepoBindingId === undefined
            ? undefined
            : { scheduledRepoBindingId: candidate.scheduledRepoBindingId }),
          loop: candidate.loop,
          input: candidate.input,
          actor: { actorType: 'human', actorId: starter.actsFor },
          requestedByUserId: (yield* assigneeOf(tx, taskId)) ?? starter.actsFor,
          automatic: { event, ...(candidate.when === undefined ? undefined : { when: candidate.when }) },
          resolved: candidate.resolved
        },
        { similar: taskSimilarIn(tx) }
      )
    }).pipe(
      Effect.map(run => ({ runId: run.id })),
      Effect.catchIf(
        error => error instanceof ApplicationError,
        error => Effect.succeed(error.message)
      )
    )
  })

/** A Loop no one deployed, as a release ships it, starts only by hand; a Schedule naming it records why. */
const undeployedStarter = (event: Event, candidate: Candidate): Starter | undefined =>
  event.source.kind === 'schedule'
    ? {
        rejection: `Loop "${candidate.loop}" starts automatically only once a Kit deployed to this Workspace or Team declares it`
      }
    : undefined

/** An installed Kit's start acts for the person who added it only while they are in the Owner that holds it. */
const installStarter = (tx: Transaction, event: Event, candidate: Candidate, actsFor: string) =>
  Effect.gen(function* () {
    const inTeam = candidate.layer === 'team' && event.teamId !== undefined

    const [member] = inTeam
      ? yield* tx
          .select({ id: teamMembers.id })
          .from(teamMembers)
          .where(and(eq(teamMembers.teamId, event.teamId ?? ''), eq(teamMembers.userId, actsFor)))
          .limit(1)
      : yield* tx
          .select({ id: members.id })
          .from(members)
          .where(and(eq(members.organizationId, event.workspaceId), eq(members.userId, actsFor)))
          .limit(1)

    if (member !== undefined) return { actsFor }

    const [owner] = inTeam
      ? yield* tx
          .select({ name: teams.name })
          .from(teams)
          .where(eq(teams.id, event.teamId ?? ''))
      : yield* tx
          .select({ name: organizations.name })
          .from(organizations)
          .where(eq(organizations.id, event.workspaceId))

    const [person] = yield* tx.select({ name: users.name }).from(users).where(eq(users.id, actsFor))

    return {
      rejection: `${candidate.resolved.entry.kit} acts for ${person?.name ?? actsFor}, who is no longer in ${owner?.name ?? 'its Owner'}; Add it again to act for you`
    }
  })

const startFromRow = (row: typeof eventLoopStarts.$inferSelect): ProgramStart =>
  row.runId === null
    ? { loop: row.loopSlug, rejection: row.rejection ?? 'Not started' }
    : { loop: row.loopSlug, runId: row.runId }

/**
 * Starts each program Loop the Event matches, once per Event, and records why where it could not. A When Clause
 * counts only for a Loop someone deployed; a Schedule names its Loop, so it records that too.
 */
export const startProgramLoops = (tx: Transaction, event: Event, read: ListingsRead = new Map()) =>
  Effect.gen(function* () {
    const starts: ProgramStart[] = []

    // Its Runs would show what it carries to everyone who can see them.
    if (!(yield* eventSeenIn(tx, event, event.teamId))) return starts

    for (const candidate of yield* candidatesFor(tx, event, read)) {
      const actsFor = candidate.scheduledBy ?? candidate.deployed.deployedForUserId

      const starter =
        actsFor === undefined
          ? undeployedStarter(event, candidate)
          : candidate.scheduledBy === undefined && candidate.deployed.installed === true
            ? yield* installStarter(tx, event, candidate, actsFor)
            : { actsFor }

      if (starter === undefined) continue

      const claimed = yield* tx
        .insert(eventLoopStarts)
        .values({
          eventId: event.id,
          workspaceId: event.workspaceId,
          teamId: event.teamId ?? null,
          loopSlug: candidate.loop
        })
        .onConflictDoNothing()
        .returning()

      if (claimed.length === 0) {
        const [recorded] = yield* tx
          .select()
          .from(eventLoopStarts)
          .where(and(eq(eventLoopStarts.eventId, event.id), eq(eventLoopStarts.loopSlug, candidate.loop)))
          .limit(1)

        if (recorded !== undefined) starts.push(startFromRow(recorded))
        continue
      }

      const outcome = yield* admitAutomatically(tx, event, candidate, starter)

      const [recorded] = yield* tx
        .update(eventLoopStarts)
        .set(RuntimeType.isString(outcome) ? { rejection: outcome } : { runId: outcome.runId })
        .where(and(eq(eventLoopStarts.eventId, event.id), eq(eventLoopStarts.loopSlug, candidate.loop)))
        .returning()

      if (recorded !== undefined) starts.push(startFromRow(recorded))
    }

    return starts
  })

/**
 * The Loop of `role` with a When Clause on the Event's type that resolves in its Team, with the clauses the Event would
 * start, each with the Input it binds, as `candidatesFor` reads them. Refused, naming each, when the Event would start
 * more than one such Loop, as intake refuses them.
 */
export const roleWhenClausesMatching = (tx: Transaction, event: Event, role: LoopRole) =>
  Effect.gen(function* () {
    const ofRole = (yield* resolvedLoops(tx, event, new Map())).filter(
      entry =>
        roleOf(entry.manifest, entry.loop) === role &&
        whenClauses(entry.manifest).some(when => when.event === event.eventType)
    )

    const matching = yield* Effect.forEach(ofRole, entry =>
      Effect.map(clausesMatching(tx, event, entry), clauses => ({ loop: entry.loop, ...clauses }))
    )

    const starting = matching.filter(entry => entry.clauses.length > 0)

    if (starting.length > 1)
      return {
        refused: moreThanOneOfRole(
          role,
          event.eventType,
          starting.map(entry => entry.loop)
        )
      }

    return starting[0] ?? matching[0]
  })

const clausesMatching = (
  tx: Transaction,
  event: Event,
  resolved: Effect.Success<ReturnType<typeof resolvedLoops>>[number]
) =>
  Effect.gen(function* () {
    const starts = yield* clauseStarts(tx, event)
    const clauses = whenClauses(resolved.manifest).filter(when => starts(resolved.loop, when))

    return {
      resolved: resolved.resolved,
      manifest: resolved.manifest,
      clauses: clauses.map(clause => ({
        when: { name: clause.name, values: clause.values },
        input: boundInput(clause.input, event.payload.data)
      }))
    }
  })

/** Records that the Event started `loop` as `runId`, so taking the Event in again starts it no second time. */
export const recordLoopStartIn = (tx: Transaction, event: Event, loop: string, runId: string) =>
  tx
    .insert(eventLoopStarts)
    .values({ eventId: event.id, workspaceId: event.workspaceId, teamId: event.teamId ?? null, loopSlug: loop, runId })
    .onConflictDoNothing()

const recordedStartsIn = (tx: Transaction, event: Event) =>
  Effect.map(tx.select().from(eventLoopStarts).where(eq(eventLoopStarts.eventId, event.id)), rows =>
    rows.map(startFromRow)
  )

/**
 * Resumes the `waitFor`s an Event matches and starts the program Loops it matches, in the caller's transaction. While
 * the admission gate is closed it starts none: it leaves the Event queued for the worker, or gives back what a dispatch
 * already started.
 */
export const intakeIn = (tx: Transaction, event: Event, read: ListingsRead = new Map()) =>
  Effect.gen(function* () {
    yield* settleEnqueuedGrantActOfEventIn(tx, event)

    // The gate, then the dispatch, then the waits: the order the worker dispatching a queued Event takes them.
    const closed = yield* admissionGateIn(tx)
    const dispatch = yield* lockedDispatchIn(tx, event.id)

    yield* resolveEventWaits(tx, event, yield* currentDate)

    if (dispatch?.queuedAt != null && dispatch.dispatchedAt === null) return []

    if (closed !== undefined) {
      if (dispatch?.dispatchedAt != null) return yield* recordedStartsIn(tx, event)

      yield* queueDispatchIn(tx, event.id)

      return []
    }

    const starts = yield* startProgramLoops(tx, event, read)

    yield* markDispatchedIn(tx, event.id)

    return starts
  })

/** How Events reach program Loops: they start the Loops they match and resume the `waitFor`s they match. */
export class ProgramEvents extends Context.Service<
  ProgramEvents,
  {
    readonly intake: (event: Event) => Effect.Effect<readonly ProgramStart[], Error>
    /** The newest automatic starts in a Team, and in its Workspace's Events that name no Team, rejections included. */
    readonly starts: (scope: {
      readonly workspaceId: string
      readonly teamId: string
      readonly limit?: number
    }) => Effect.Effect<readonly AutomaticStart[], Error>
  }
>()('ProgramEvents') {}

export const ProgramEventsLive = Layer.effect(
  ProgramEvents,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const noticed = Effect.provideService(Notifications, yield* Notifications)

    return ProgramEvents.of({
      intake: event => db.transaction(tx => intakeIn(tx, event)).pipe(noticed),
      starts: scope =>
        db
          .select({ start: eventLoopStarts, eventType: events.eventType })
          .from(eventLoopStarts)
          .innerJoin(events, eq(events.id, eventLoopStarts.eventId))
          .where(
            and(
              eq(eventLoopStarts.workspaceId, scope.workspaceId),
              or(eq(eventLoopStarts.teamId, scope.teamId), isNull(eventLoopStarts.teamId))
            )
          )
          .orderBy(desc(eventLoopStarts.createdAt))
          .limit(Math.min(scope.limit ?? 50, 200))
          .pipe(
            Effect.map(rows =>
              rows.map(row => ({
                ...startFromRow(row.start),
                eventId: row.start.eventId,
                eventType: row.eventType,
                teamId: row.start.teamId,
                at: row.start.createdAt.toISOString()
              }))
            )
          )
    })
  })
)
