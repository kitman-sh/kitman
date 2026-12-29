import { createId, type Event } from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import {
  events,
  missionDeliveryGrantActs,
  missionDeliveryGrants,
  missions,
  questions,
  runIntegrationBranches,
  runs,
  stepAttempts
} from '@kitman/db'
import { and, asc, desc, eq, gte, inArray, lte, notInArray, type SQL, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { landingOf } from './change-request-ready'
import { type DeliverySettings, deliverySettingsIn } from './delivery-settings'
import { DeliveryGrantRequired } from './errors'
import type { Transaction } from './program-journal'
import { decodeCatchUp } from './program-run/forge-effects'
import { runSubjectsIn } from './run-events'

type RunRow = typeof runs.$inferSelect

type QuestionRow = typeof questions.$inferSelect

export type DeliveryGrantRow = typeof missionDeliveryGrants.$inferSelect

type ActRow = typeof missionDeliveryGrantActs.$inferSelect

export type DeliveryAct = ActRow['act']

export type DeliveryActOutcome = ActRow['outcome']

/** What allows a merge, tag or deploy; only one under a `grant` is recorded as an act, to settle once it ends. */
export type DeliveryAuthorization =
  | { readonly kind: 'unscoped' | 'auto' | 'non_default_allowed' | 'human' }
  | { readonly kind: 'grant'; readonly grant: DeliveryGrantRow; readonly actId: string }

export type DeliveryActRequest = {
  readonly run: RunRow
  readonly act: DeliveryAct
  readonly stepKey: string
  readonly repoBindingId?: string | undefined
  readonly target?: string | undefined
  readonly tag?: string | undefined
  readonly changeRequestId?: string | undefined
  /** The ChangeRequest's head to merge. */
  readonly head?: string | undefined
  readonly sourceBranch?: string | undefined
  readonly targetBranch?: string | undefined
  readonly defaultBranch?: string | undefined
}

const mergeStep = /(^|\/)merge(#\d+)?$/u

const mergeGrantFallbackStep = /(^|\/)merge-grant-fallback(#\d+)?$/u

const releaseApproveStep = /(^|\/)approve(#\d+)?\/ask(:\d+)?$/u

const releaseSetApproveStep = /(^|\/)setApproved(#\d+)?\/ask$/u

const tagGrantFallbackStep = /(?:^|\/)publish(?:#\d+)?\/grant-fallback:(.+)$/u

const deployGrantFallbackStep = /(?:^|\/)deploy(?:#\d+)?\/grant-fallback:(.+)$/u

const promoteStep = /(?:^|\/)promote:(.+)$/u

export const isMergeQuestion = (stepKey: string) => mergeStep.test(stepKey) || mergeGrantFallbackStep.test(stepKey)

export const isReleaseApproval = (stepKey: string) => releaseApproveStep.test(stepKey)

export const isReleaseSetApproval = (stepKey: string) => releaseSetApproveStep.test(stepKey)

/** The tag a `publish/grant-fallback:<tag>` Question is about. */
export const tagOfGrantFallback = (stepKey: string) => tagGrantFallbackStep.exec(stepKey)?.[1]

/** The Deploy Target a `deploy/grant-fallback:<target>` Question is about. */
export const targetOfGrantFallback = (stepKey: string) => deployGrantFallbackStep.exec(stepKey)?.[1]

/** The Deploy Target a `promote:<target>` Question is about. */
export const targetOfPromotion = (stepKey: string) => promoteStep.exec(stepKey)?.[1]

const inputOf = (run: Pick<RunRow, 'inputJson'>) => (RuntimeType.isJsonObject(run.inputJson) ? run.inputJson : {})

const sameRevision = (left: string | undefined, right: string | undefined) =>
  left !== undefined && left !== '' && left.toLowerCase() === right?.toLowerCase()

/**
 * Whether a person started the Run themselves. A Run their agent started names them as its starter too, so only
 * `inputGivenBy`, which admission sets for a signed-in person alone, tells the two apart.
 */
export const isHumanStartedRun = (
  run: Pick<RunRow, 'parentRunId' | 'startedByRunId' | 'contextJson' | 'triggerJson'>
) =>
  run.parentRunId === null &&
  run.startedByRunId === null &&
  run.contextJson?.startedBy?.kind === 'person' &&
  RuntimeType.isString(run.triggerJson.metadata?.['inputGivenBy'])

/**
 * The Mission's grant that holds at `now`: neither revoked nor expired, of a Mission that has not ended. A revocation
 * under way is waited for, so none that has committed is missed, unless `lock` is false, for a read that allows nothing.
 */
export const liveDeliveryGrantIn = (
  tx: Transaction,
  {
    workspaceId,
    missionId,
    now,
    lock = true
  }: { readonly workspaceId: string; readonly missionId: string; readonly now: Date; readonly lock?: boolean }
) => {
  const live = tx
    .select({ grant: missionDeliveryGrants })
    .from(missionDeliveryGrants)
    .innerJoin(missions, eq(missions.id, missionDeliveryGrants.missionId))
    .where(
      and(
        eq(missionDeliveryGrants.workspaceId, workspaceId),
        eq(missionDeliveryGrants.missionId, missionId),
        sql`${missionDeliveryGrants.revokedAt} IS NULL`,
        sql`(${missionDeliveryGrants.expiresAt} IS NULL OR ${missionDeliveryGrants.expiresAt} > ${now.toISOString()}::timestamptz)`,
        notInArray(missions.status, ['completed', 'canceled'])
      )
    )
    .limit(1)

  return Effect.map(lock ? live.for('share', { of: missionDeliveryGrants }) : live, ([row]) => row?.grant)
}

export const grantCovers = (
  grant: Pick<DeliveryGrantRow, 'ceiling' | 'deployTargetsJson'>,
  { act, target }: { readonly act: DeliveryAct; readonly target?: string | undefined }
) => {
  switch (act) {
    case 'merge':
      return true
    case 'tag':
      return grant.ceiling !== 'merge'
    case 'deploy':
      return grant.ceiling === 'deploy' && target !== undefined && grant.deployTargetsJson.includes(target)
  }
}

/** The Runs above `run` in its Workspace, its parent first, at most `maxDepth` of them. */
export const ancestorRunsIn = (tx: Transaction, run: RunRow, maxDepth = 4) =>
  Effect.gen(function* () {
    const ancestors: RunRow[] = []
    let { parentRunId } = run

    while (parentRunId !== null && ancestors.length < maxDepth) {
      const [parent] = yield* tx
        .select()
        .from(runs)
        .where(and(eq(runs.id, parentRunId), eq(runs.workspaceId, run.workspaceId)))
        .limit(1)

      if (parent === undefined) break
      ancestors.push(parent)
      parentRunId = parent.parentRunId
    }

    return ancestors
  })

/** Whether `candidateHead` is the approved head, or one the Run's own base syncs pushed from it. */
export const isHeadOrOwnCatchUpIn = (tx: Transaction, runId: string, approvedHead: string, candidateHead: string) =>
  Effect.gen(function* () {
    const approved = approvedHead.toLowerCase()
    let at = candidateHead.toLowerCase()

    if (at === approved) return true

    const attempts = yield* tx
      .select({ output: stepAttempts.submittedOutputJson })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, runId),
          eq(stepAttempts.status, 'completed'),
          sql`${stepAttempts.deferredName} like 'sync/%'`
        )
      )

    const startOf = new Map(
      attempts.flatMap(({ output }) =>
        Option.toArray(decodeCatchUp(RuntimeType.isJsonObject(output) ? output.catchUp : undefined)).map(
          ({ head, from }) => [head.toLowerCase(), from.toLowerCase()] as const
        )
      )
    )

    const passed = new Set<string>()

    while (at !== approved) {
      const from = startOf.get(at)

      if (from === undefined || passed.has(at)) return false
      passed.add(at)
      at = from
    }

    return true
  })

const deliversAlone = (settings: readonly DeliverySettings[], act: DeliveryAct) =>
  settings.every(
    ({ delivery, releaseTrigger }) => delivery === 'auto' && (act === 'merge' || releaseTrigger.trigger !== 'manual')
  )

/** A merge into the Mission's own branch or a plan's, or into any but the default branch where releases are not manual. */
const landsBeforeDefaultIn = (
  tx: Transaction,
  { run, repoBindingId, targetBranch, defaultBranch }: DeliveryActRequest,
  missionId: string,
  ancestors: readonly RunRow[],
  settings: readonly DeliverySettings[]
) =>
  Effect.gen(function* () {
    if (targetBranch === undefined || defaultBranch === undefined || targetBranch === defaultBranch) return false

    if (settings.every(({ releaseTrigger }) => releaseTrigger.trigger !== 'manual')) return true

    const [mission] = yield* tx
      .select({ targetBranch: missions.targetBranch })
      .from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, run.workspaceId)))
      .limit(1)

    if (mission?.targetBranch === targetBranch) return true

    if (repoBindingId === undefined) return false

    const [integration] = yield* tx
      .select({ id: runIntegrationBranches.id })
      .from(runIntegrationBranches)
      .where(
        and(
          eq(runIntegrationBranches.workspaceId, run.workspaceId),
          eq(runIntegrationBranches.repoBindingId, repoBindingId),
          eq(runIntegrationBranches.branch, targetBranch),
          inArray(
            runIntegrationBranches.runId,
            [run, ...ancestors].map(({ id }) => id)
          )
        )
      )
      .limit(1)

    return integration !== undefined
  })

const landingLoops = new Set(['backport', 'conductor', 'land', 'land-epic'])

/** Whether a person started the Conductor to merge, itself or through Loops that each passed `merge` on. */
const toldToMerge = (run: RunRow, ancestors: readonly RunRow[]) => {
  const chain = [run, ...ancestors]
  const root = chain.at(-1)

  return (
    run.loopId === 'conductor' &&
    root !== undefined &&
    isHumanStartedRun(root) &&
    chain.every(link => landingLoops.has(link.loopId) && inputOf(link).merge === true)
  )
}

const answeredByPerson = ({ answerJson }: QuestionRow, value: string) =>
  answerJson !== null &&
  answerJson.value === value &&
  answerJson.answeredByUserId !== undefined &&
  answerJson.answeredByAgent === undefined &&
  answerJson.byAuto !== true &&
  answerJson.byDefault !== true

/** The Run's Questions a person, and no agent, default or full auto, answered with `value`. */
const personsAnswersIn = (tx: Transaction, run: Pick<RunRow, 'workspaceId'>, runId: string, value: string) =>
  Effect.map(
    tx
      .select()
      .from(questions)
      .where(
        and(
          eq(questions.runId, runId),
          eq(questions.workspaceId, run.workspaceId),
          eq(questions.status, 'answered'),
          sql`${questions.answerJson}->>'value' = ${value}`
        )
      ),
    rows => rows.filter(row => answeredByPerson(row, value))
  )

/** A person's `Merge` on the Run's own Question, which holds for the head it showed alone. */
const approvedHereIn = (tx: Transaction, { run, changeRequestId, head }: DeliveryActRequest) =>
  Effect.gen(function* () {
    if (changeRequestId === undefined || head === undefined || inputOf(run).changeRequestId !== changeRequestId)
      return false

    return (yield* personsAnswersIn(tx, run, run.id, 'Merge')).some(
      ({ stepKey, evidenceJson }) => isMergeQuestion(stepKey) && sameRevision(evidenceJson?.head, head)
    )
  })

/** A person's `Merge it` on the PM's Question about a stuck landing, which the PM then started this Run to carry out. */
const agreedWithPmIn = (tx: Transaction, { run, changeRequestId, head }: DeliveryActRequest) =>
  Effect.gen(function* () {
    const { merge, head: approvedHead } = inputOf(run)

    if (
      run.startedByRunId === null ||
      changeRequestId === undefined ||
      head === undefined ||
      merge !== true ||
      !RuntimeType.isString(approvedHead) ||
      approvedHead === ''
    )
      return false

    const named = changeRequestId.toLowerCase()
    const merges = `It merges ChangeRequest ${changeRequestId} at ${approvedHead}`.toLowerCase()

    const agreed = (yield* personsAnswersIn(tx, run, run.startedByRunId, 'Merge it')).some(
      ({ prompt, evidenceJson }) => {
        const asked = prompt.toLowerCase()

        return asked.includes(merges) || (sameRevision(evidenceJson?.head, approvedHead) && asked.includes(named))
      }
    )

    return agreed && (yield* isHeadOrOwnCatchUpIn(tx, run.id, approvedHead, head))
  })

const DraftedLanding = Schema.Struct({
  drafted: Schema.Struct({ lands: Schema.Struct({ source: Schema.String, target: Schema.String }) })
})

const decodeDraftedLanding = Schema.decodeUnknownOption(DraftedLanding)

/** The branch a Release lands and where, as it was drafted with or as its Input and base branch say. */
const releaseLanding = (release: RunRow, defaultBranch: string) =>
  Option.match(decodeDraftedLanding(release.inputJson), {
    onNone: () => landingOf({ input: release.inputJson, baseBranch: release.baseBranch }, defaultBranch),
    onSome: ({ drafted }) => drafted.lands
  })

const shipsRepository = (releaseSet: RunRow, repoBindingId: string) => {
  const { repositories } = inputOf(releaseSet)

  return (
    Array.isArray(repositories) &&
    repositories.some(entry => RuntimeType.isJsonObject(entry) && entry.repoBindingId === repoBindingId)
  )
}

/** A person's `Approve` of a Release above the Run that lands this ChangeRequest, or of the Release Set it is part of. */
const releaseApprovedIn = (
  tx: Transaction,
  { run, repoBindingId, sourceBranch, targetBranch, defaultBranch }: DeliveryActRequest,
  ancestors: readonly RunRow[]
) =>
  Effect.gen(function* () {
    if (repoBindingId === undefined || defaultBranch === undefined) return false

    for (const [index, release] of ancestors.entries()) {
      if (release.loopId !== 'release') continue

      const landing = releaseLanding(release, defaultBranch)

      if (
        (release.repoBindingId ?? inputOf(release).repoBindingId) !== repoBindingId ||
        landing === undefined ||
        landing.source !== sourceBranch ||
        landing.target !== targetBranch
      )
        continue

      if ((yield* personsAnswersIn(tx, run, release.id, 'Approve')).some(({ stepKey }) => isReleaseApproval(stepKey)))
        return true

      const releaseSet = ancestors[index + 1]

      if (
        releaseSet?.loopId === 'release-set' &&
        shipsRepository(releaseSet, repoBindingId) &&
        (yield* personsAnswersIn(tx, run, releaseSet.id, 'Approve')).some(({ stepKey }) =>
          isReleaseSetApproval(stepKey)
        )
      )
        return true
    }

    return false
  })

/** Why no grant covers the act, for its refusal. */
const shortfallIn = (
  tx: Transaction,
  missionId: string,
  live: DeliveryGrantRow | undefined,
  { act, target }: DeliveryActRequest
) =>
  Effect.gen(function* () {
    if (live !== undefined)
      return act === 'deploy' && live.ceiling === 'deploy'
        ? `the Mission's delivery grant does not cover the Deploy Target ${target ?? 'it deploys to'}`
        : `the Mission's delivery grant goes up to ${live.ceiling}, not ${act}`

    const [mission] = yield* tx
      .select({ status: missions.status })
      .from(missions)
      .where(eq(missions.id, missionId))
      .limit(1)

    if (mission?.status === 'completed' || mission?.status === 'canceled') return `the Mission is ${mission.status}`

    const [latest] = yield* tx
      .select({ revokedAt: missionDeliveryGrants.revokedAt })
      .from(missionDeliveryGrants)
      .where(eq(missionDeliveryGrants.missionId, missionId))
      .orderBy(desc(missionDeliveryGrants.grantedAt), desc(missionDeliveryGrants.id))
      .limit(1)

    if (latest === undefined) return 'the Mission has no delivery grant'

    return latest.revokedAt === null
      ? "the Mission's delivery grant has expired"
      : "the Mission's delivery grant was revoked"
  })

const detailLimit = 1_000

const storedDetail = (detail: string | undefined) =>
  detail === undefined ? null : redactCredentials(detail).slice(0, detailLimit)

/** Outcomes of an earlier attempt that acted, or may have: a new one never writes over them. */
const actedOutcomes: ReadonlySet<DeliveryActOutcome> = new Set(['started', 'enqueued', 'merged'])

const recordedActIn = (tx: Transaction, { run, stepKey, act }: DeliveryActRequest) =>
  Effect.map(
    tx
      .select()
      .from(missionDeliveryGrantActs)
      .where(
        and(
          eq(missionDeliveryGrantActs.runId, run.id),
          eq(missionDeliveryGrantActs.stepKey, stepKey),
          eq(missionDeliveryGrantActs.act, act)
        )
      )
      .for('update')
      .limit(1),
    ([row]) => row
  )

/** Records the act once per Run, Step and kind; a later attempt takes the place of one that ended without acting. */
const recordActIn = (
  tx: Transaction,
  request: DeliveryActRequest,
  missionId: string,
  recorded: Pick<ActRow, 'grantId' | 'outcome' | 'detail'>,
  now: Date
) =>
  Effect.gen(function* () {
    const attempt = {
      ...recorded,
      repoBindingId: request.repoBindingId ?? null,
      changeRequestId: request.changeRequestId ?? null,
      tag: request.tag ?? null,
      deployTarget: request.target ?? null,
      revision: null,
      actedAt: now,
      updatedAt: now
    }

    const [row] = yield* tx
      .insert(missionDeliveryGrantActs)
      .values({
        id: createId(),
        workspaceId: request.run.workspaceId,
        missionId,
        runId: request.run.id,
        stepKey: request.stepKey,
        act: request.act,
        ...attempt
      })
      .onConflictDoUpdate({
        target: [missionDeliveryGrantActs.runId, missionDeliveryGrantActs.stepKey, missionDeliveryGrantActs.act],
        targetWhere: sql`${missionDeliveryGrantActs.runId} IS NOT NULL`,
        set: attempt
      })
      .returning({ id: missionDeliveryGrantActs.id })

    if (row === undefined) return yield* Effect.die(new Error('The delivery grant act was not recorded'))

    return row.id
  })

const underGrantIn = (tx: Transaction, request: DeliveryActRequest, missionId: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const grant = yield* liveDeliveryGrantIn(tx, { workspaceId: request.run.workspaceId, missionId, now })
    const earlier = yield* recordedActIn(tx, request)
    const acted = earlier !== undefined && actedOutcomes.has(earlier.outcome)

    if (grant !== undefined && grantCovers(grant, request)) {
      const actId =
        acted && earlier.outcome !== 'started'
          ? earlier.id
          : yield* recordActIn(tx, request, missionId, { grantId: grant.id, outcome: 'started', detail: null }, now)

      return { kind: 'grant', grant, actId } as const
    }

    const why = yield* shortfallIn(tx, missionId, grant, request)
    const message = `This ${request.act} needs a person's approval or a live delivery grant: ${why}`

    if (!acted)
      yield* recordActIn(
        tx,
        request,
        missionId,
        { grantId: grant?.id ?? null, outcome: 'refused', detail: storedDetail(message) },
        now
      )

    return yield* new DeliveryGrantRequired({ message, acted })
  })

/**
 * Allows a merge, tag or deploy in a Mission: one that needs no grant, one a person approved, or one the Mission's live
 * delivery grant covers, whose `started` act this records. Otherwise it records the refusal and fails with
 * `DeliveryGrantRequired`, which the caller must catch within the transaction to keep that record.
 */
export const authorizeDeliveryActIn = (
  tx: Transaction,
  request: DeliveryActRequest
): Effect.Effect<DeliveryAuthorization, Error> =>
  Effect.gen(function* () {
    const { run, act } = request
    const { missionId } = yield* runSubjectsIn(tx, run)

    if (missionId === undefined) return { kind: 'unscoped' }

    const settings = yield* deliverySettingsIn(tx, run, missionId)

    if (deliversAlone(settings, act)) return { kind: 'auto' }

    if (act === 'merge') {
      const ancestors = yield* ancestorRunsIn(tx, run)

      if (yield* landsBeforeDefaultIn(tx, request, missionId, ancestors, settings))
        return { kind: 'non_default_allowed' }

      if (
        toldToMerge(run, ancestors) ||
        (yield* approvedHereIn(tx, request)) ||
        (yield* agreedWithPmIn(tx, request)) ||
        (yield* releaseApprovedIn(tx, request, ancestors))
      )
        return { kind: 'human' }
    }

    return yield* underGrantIn(tx, request, missionId)
  })

type Settled = {
  readonly outcome: DeliveryActOutcome
  readonly revision?: string | undefined
  readonly detail?: string | undefined
}

const settleWhere = (tx: Transaction, where: SQL | undefined, { outcome, revision, detail }: Settled) =>
  Effect.gen(function* () {
    return yield* tx
      .update(missionDeliveryGrantActs)
      .set({
        outcome,
        ...(revision === undefined ? undefined : { revision }),
        detail: storedDetail(detail),
        updatedAt: yield* currentDate
      })
      .where(where)
      .returning()
  })

const unsettled = inArray(missionDeliveryGrantActs.outcome, ['started', 'enqueued'])

const mergeOf = (changeRequestId: string) =>
  and(eq(missionDeliveryGrantActs.changeRequestId, changeRequestId), eq(missionDeliveryGrantActs.act, 'merge'))

const enqueuedMerge = (changeRequestId: string) =>
  and(mergeOf(changeRequestId), eq(missionDeliveryGrantActs.outcome, 'enqueued'))

/** Settles the merge the Run put in the forge's merge queue, once it records the ChangeRequest as merged. */
export const settleEnqueuedMergeIn = (
  tx: Transaction,
  { runId, changeRequestId, revision }: Record<'runId' | 'changeRequestId' | 'revision', string>
) =>
  settleWhere(tx, and(eq(missionDeliveryGrantActs.runId, runId), enqueuedMerge(changeRequestId)), {
    outcome: 'merged',
    revision
  })

/** GitHub's reasons for an entry that left its merge queue because it merged, which its closing settles. */
const mergedReasons = new Set<JsonValue | undefined>(['MERGE', 'ALREADY_MERGED'])

const queueEvents = ['change_request.dequeued', 'change_request.closed']

type QueueEvent = {
  readonly workspaceId: string
  readonly eventType: string
  readonly receivedAt: Date
  readonly data: JsonValue
}

const queueOutcomeOf = ({ eventType, data }: QueueEvent): Settled | undefined => {
  if (!RuntimeType.isJsonObject(data)) return undefined

  if (eventType === 'change_request.dequeued')
    return mergedReasons.has(data.reason)
      ? undefined
      : {
          outcome: 'evicted',
          detail: RuntimeType.isString(data.reason) ? data.reason : 'Removed from the merge queue'
        }

  if (eventType !== 'change_request.closed') return undefined

  return data.merged === true
    ? { outcome: 'merged', revision: RuntimeType.isString(data.revision) ? data.revision : undefined }
    : { outcome: 'failed', detail: 'The ChangeRequest was closed' }
}

const settleQueueEntryIn = (tx: Transaction, event: QueueEvent) =>
  Effect.gen(function* () {
    const settled = queueOutcomeOf(event)
    const { data } = event

    if (settled === undefined || !RuntimeType.isJsonObject(data) || !RuntimeType.isString(data.changeRequestId)) return

    const ofEvent = and(
      eq(missionDeliveryGrantActs.workspaceId, event.workspaceId),
      lte(missionDeliveryGrantActs.actedAt, event.receivedAt)
    )

    // Locked while still `started` too, so the enqueue settling it finds this Event or is waited for.
    yield* tx
      .select({ id: missionDeliveryGrantActs.id })
      .from(missionDeliveryGrantActs)
      .where(and(ofEvent, mergeOf(data.changeRequestId), unsettled))
      .orderBy(missionDeliveryGrantActs.id)
      .for('update')

    yield* settleWhere(tx, and(ofEvent, enqueuedMerge(data.changeRequestId)), settled)
  })

/**
 * Settles the merges the forge's merge queue holds for a ChangeRequest as the forge's own Event says it left the queue
 * or closed; anyone in the Workspace may post the others. One enqueued after Kitman received the Event is left alone, as
 * a queued Event may be dispatched much later.
 */
export const settleEnqueuedGrantActOfEventIn = (tx: Transaction, event: Event) =>
  event.source.kind === 'webhook'
    ? settleQueueEntryIn(tx, {
        workspaceId: event.workspaceId,
        eventType: event.eventType,
        receivedAt: toDate(event.receivedAt),
        data: event.payload.data
      })
    : Effect.void

/** Settles an act just recorded as enqueued by the forge's Events that arrived before it was. */
const settleByEarlierEventsIn = (tx: Transaction, { workspaceId, changeRequestId, actedAt }: ActRow) =>
  Effect.gen(function* () {
    const received = yield* tx
      .select({
        workspaceId: events.workspaceId,
        eventType: events.eventType,
        receivedAt: events.receivedAt,
        data: events.payloadJson
      })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.sourceKind, 'webhook'),
          inArray(events.eventType, queueEvents),
          gte(events.receivedAt, actedAt),
          sql`${events.payloadJson}->>'changeRequestId' = ${changeRequestId}`
        )
      )
      .orderBy(asc(events.sequence))

    yield* Effect.forEach(received, event => settleQueueEntryIn(tx, event), { discard: true })
  })

/** Settles the act a grant allowed; one that already ended stays as it is. */
export const settleGrantActIn = (
  tx: Transaction,
  {
    runId,
    stepKey,
    act,
    ...settled
  }: Settled & { readonly runId: string; readonly stepKey: string; readonly act: DeliveryAct }
) =>
  Effect.gen(function* () {
    const acts = yield* settleWhere(
      tx,
      and(
        eq(missionDeliveryGrantActs.runId, runId),
        eq(missionDeliveryGrantActs.stepKey, stepKey),
        eq(missionDeliveryGrantActs.act, act),
        unsettled
      ),
      settled
    )

    if (settled.outcome === 'enqueued')
      yield* Effect.forEach(acts, recorded => settleByEarlierEventsIn(tx, recorded), { discard: true })
  })
