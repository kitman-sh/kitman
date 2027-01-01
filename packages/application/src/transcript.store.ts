import { encodeJsonStringSync } from '@kitman/core/json'
import { currentDate } from '@kitman/core/time'
import {
  createId,
  type LiveEventPayload,
  LiveEventTypes,
  removedText,
  type AgentEvent,
  type RunActorRef,
  type TranscriptAppendEntry,
  transcriptExcerpt,
  type TranscriptPage,
  type TranscriptRetention,
  type TranscriptSearchResult
} from '@kitman/core'
import {
  liveEventFanoutChannel,
  liveEvents,
  liveEventsCommitLock,
  questions,
  runMessages,
  runs,
  stepAttempts,
  tasks,
  transcriptEntries,
  workspaceTranscriptSettings
} from '@kitman/db'
import { beforeCommit } from '@kitman/db/pg'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { Notifications } from '@kitman/tasks/application'
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationNotFoundError } from './errors'
import { stepNode, type Transaction } from './program-journal'
import { tellOfFoundLogin } from './runner-people'
import { SecretStore } from './secret.store'

export interface TranscriptStoreValue {
  /** Stores each entry once, redacted of the Run's Secrets; a sequence number already stored changes nothing. */
  readonly append: (input: {
    readonly stepAttemptId: string
    readonly entries: readonly TranscriptAppendEntry[]
  }) => Effect.Effect<void, Error>
  /** Appends one server-recorded entry at the next sequence number for `stepAttemptId`, returning that sequence. */
  readonly appendNext: (input: {
    readonly stepAttemptId: string
    readonly event: AgentEvent
    readonly authorUserId?: string
  }) => Effect.Effect<number, Error>
  /** A StepAttempt's entries after `after`, or the newest before `before`, oldest first. */
  readonly page: (input: {
    readonly runId: string
    readonly stepAttemptId: string
    readonly after?: number
    readonly before?: number
    readonly limit?: number
  }) => Effect.Effect<TranscriptPage, Error>
  /** The Workspace's Transcripts that mention `query`, among the Runs the TeamReader reads whose repositories `readable` admits. */
  readonly search: (input: {
    readonly workspaceId: string
    readonly query: string
    readonly limit?: number
    readonly readable: (scope: { readonly teamId?: string }) => Effect.Effect<boolean, Error>
  }) => Effect.Effect<TranscriptSearchResult, Error>
  readonly retention: (workspaceId: string) => Effect.Effect<TranscriptRetention, Error>
  readonly setRetention: (workspaceId: string, days: number | null) => Effect.Effect<TranscriptRetention, Error>
  /** Deletes the Transcripts of the Runs `userId` started, and replaces their steers and answers elsewhere. */
  readonly erasePerson: (userId: string) => Effect.Effect<void, Error>
}

export class TranscriptStore extends Context.Service<TranscriptStore, TranscriptStoreValue>()('TranscriptStore') {}

/** The person behind a steer, or the one an agent sent it for. */
const personOf = (sender: RunActorRef | { readonly kind: string }) =>
  'actorType' in sender ? (sender.actorType === 'human' ? sender.actorId : sender.delegatedByUserId) : undefined

const isWords = (event: AgentEvent) => event.kind === 'steer' || event.kind === 'answer'

const searchedText = sql<string>`coalesce(${transcriptEntries.eventJson}->>'text', ${transcriptEntries.eventJson}->>'output')`

const searchedEvent = (event: AgentEvent) =>
  'text' in event ? event.text : event.kind === 'tool_result' ? event.output : ''

/** Each of a Run's Steps' Runners sends its own of these, and the Run keeps the first. */
const saidOnce = ['open_network_ignored', 'login_removed'] as const

/** `entries` without those of `kind` that the Run already has. */
const unsaid = (
  tx: Transaction,
  runId: string,
  entries: readonly TranscriptAppendEntry[],
  kind: (typeof saidOnce)[number]
) =>
  Effect.gen(function* () {
    const first = entries.find(({ event }) => event.kind === kind)

    if (first === undefined) return entries

    // Two Steps of the Run may start at once.
    yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${kind}:${runId}`}, 0))`)

    const said = yield* tx
      .select({ sequence: transcriptEntries.sequence })
      .from(transcriptEntries)
      .where(and(eq(transcriptEntries.runId, runId), sql`${transcriptEntries.eventJson}->>'kind' = ${kind}`))
      .limit(1)

    return entries.filter(entry => entry.event.kind !== kind || (said.length === 0 && entry === first))
  })

export const TranscriptStoreLive = Layer.effect(
  TranscriptStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const secretStore = yield* SecretStore
    const noticed = Effect.provideService(Notifications, yield* Notifications)

    const authorsOf = (
      attempt: { readonly id: string; readonly runId: string },
      entries: readonly TranscriptAppendEntry[]
    ) =>
      Effect.gen(function* () {
        const authors = new Map<number, string>()
        const steers = entries.flatMap(entry => (entry.event.kind === 'steer' ? [entry.event.messageId] : []))

        const senders =
          steers.length === 0
            ? []
            : yield* db
                .select({ id: runMessages.id, sender: runMessages.senderJson })
                .from(runMessages)
                .where(and(eq(runMessages.rootRunId, attempt.runId), inArray(runMessages.id, steers)))

        const asked = entries.flatMap(entry =>
          entry.event.kind === 'answer' && entry.event.questionId !== undefined ? [entry.event.questionId] : []
        )

        const answered =
          asked.length === 0
            ? []
            : yield* db
                .select({ id: questions.id, answer: questions.answerJson })
                .from(questions)
                .where(and(eq(questions.stepAttemptId, attempt.id), inArray(questions.id, asked)))

        const authorOf = (event: AgentEvent) => {
          switch (event.kind) {
            case 'steer':
              return personOf(senders.find(row => row.id === event.messageId)?.sender ?? { kind: 'unknown' })
            case 'answer':
              return answered.find(row => row.id === event.questionId)?.answer?.answeredByUserId
            default:
              return undefined
          }
        }

        for (const { sequence, event } of entries) {
          const author = authorOf(event)

          if (author !== undefined) authors.set(sequence, author)
        }

        return authors
      })

    /** Tells the Run's live subscribers how far a StepAttempt's Transcript reaches; its content stays in the read. */
    const announce = (
      attempt: {
        readonly id: string
        readonly runId: string
        readonly workspaceId: string
        readonly teamId: string | null
        readonly taskId: string | null
      },
      sequence: number,
      createdAt: Date
    ) =>
      beforeCommit(
        Effect.gen(function* () {
          yield* db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

          const id = createId()

          const announced = db.insert(liveEvents).values({
            id,
            workspaceId: attempt.workspaceId,
            ...(attempt.teamId === null ? undefined : { teamId: attempt.teamId }),
            ...(attempt.taskId === null ? undefined : { taskId: attempt.taskId }),
            stepAttemptId: attempt.id,
            type: LiveEventTypes.RunTranscriptAppended,
            source: 'kitman.program_run',
            subject: `run:${attempt.runId}`,
            dataJson: {
              kind: 'run',
              operation: 'created',
              workspaceId: attempt.workspaceId,
              ...(attempt.teamId === null ? undefined : { teamId: attempt.teamId }),
              runId: attempt.runId,
              stepAttemptId: attempt.id,
              sequence
            } satisfies LiveEventPayload,
            createdAt
          })

          yield* db.execute(
            sql`with announced as ${announced} select pg_notify(${liveEventFanoutChannel}, ${encodeJsonStringSync({ eventId: id, workspaceId: attempt.workspaceId })})`
          )
        }).pipe(Effect.orDie)
      )

    const retention = (workspaceId: string) =>
      Effect.map(
        db
          .select({ days: workspaceTranscriptSettings.retentionDays })
          .from(workspaceTranscriptSettings)
          .where(eq(workspaceTranscriptSettings.workspaceId, workspaceId)),
        ([row]) => ({ days: row?.days ?? null }) satisfies TranscriptRetention
      )

    return TranscriptStore.of({
      append: input =>
        Effect.gen(function* () {
          if (input.entries.length === 0) return

          const [attempt] = yield* db
            .select({
              id: stepAttempts.id,
              runId: stepAttempts.runId,
              workspaceId: stepAttempts.workspaceId,
              teamId: stepAttempts.teamId,
              taskId: stepAttempts.taskId
            })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, input.stepAttemptId))
            .limit(1)

          if (attempt === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

          const redact = yield* secretStore.redactor(attempt.runId)
          const authors = yield* authorsOf(attempt, input.entries)
          const createdAt = yield* currentDate

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              // Each Runner has its own login, so its people are told even where the Run's Transcript says it already.
              if (input.entries.some(({ event }) => event.kind === 'login_removed'))
                yield* noticed(tellOfFoundLogin(tx, attempt))

              const seen = new Set<number>()

              let entries: readonly TranscriptAppendEntry[] = input.entries.filter(entry => {
                if (seen.has(entry.sequence)) return false

                seen.add(entry.sequence)

                return true
              })

              for (const kind of saidOnce) entries = yield* unsaid(tx, attempt.runId, entries, kind)

              if (entries.length === 0) return

              // Coordinate with appendNext so neither steals a sequence number or drops an event.
              yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`transcript:${attempt.id}`}, 0))`)

              const existing = yield* tx
                .select({ runnerSequence: transcriptEntries.runnerSequence })
                .from(transcriptEntries)
                .where(
                  and(
                    eq(transcriptEntries.stepAttemptId, attempt.id),
                    inArray(
                      transcriptEntries.runnerSequence,
                      entries.map(entry => entry.sequence)
                    )
                  )
                )

              const storedRunnerSequences = new Set(
                existing.flatMap(row => (row.runnerSequence === null ? [] : [row.runnerSequence]))
              )

              const fresh = entries
                .filter(entry => !storedRunnerSequences.has(entry.sequence))
                .sort((a, b) => a.sequence - b.sequence)

              if (fresh.length === 0) return

              const takenRows = yield* tx
                .select({ sequence: transcriptEntries.sequence })
                .from(transcriptEntries)
                .where(
                  and(
                    eq(transcriptEntries.stepAttemptId, attempt.id),
                    inArray(
                      transcriptEntries.sequence,
                      fresh.map(entry => entry.sequence)
                    )
                  )
                )

              const taken = new Set(takenRows.map(row => row.sequence))

              const [latest] = yield* tx
                .select({ sequence: transcriptEntries.sequence })
                .from(transcriptEntries)
                .where(eq(transcriptEntries.stepAttemptId, attempt.id))
                .orderBy(desc(transcriptEntries.sequence))
                .limit(1)

              let nextFree = latest?.sequence ?? 0

              const values = fresh.map(entry => {
                let sequence = entry.sequence

                if (taken.has(sequence)) {
                  nextFree += 1

                  while (taken.has(nextFree)) nextFree += 1

                  sequence = nextFree
                } else if (sequence > nextFree) nextFree = sequence

                taken.add(sequence)

                return {
                  stepAttemptId: attempt.id,
                  sequence,
                  runnerSequence: entry.sequence,
                  runId: attempt.runId,
                  workspaceId: attempt.workspaceId,
                  eventJson: redact(entry.event),
                  authorUserId: authors.get(entry.sequence) ?? null,
                  createdAt
                }
              })

              const stored = yield* tx
                .insert(transcriptEntries)
                .values(values)
                .onConflictDoNothing()
                .returning({ sequence: transcriptEntries.sequence })

              if (stored.length > 0) yield* announce(attempt, Math.max(...stored.map(row => row.sequence)), createdAt)
            })
          )
        }),
      appendNext: input =>
        Effect.gen(function* () {
          const [attempt] = yield* db
            .select({
              id: stepAttempts.id,
              runId: stepAttempts.runId,
              workspaceId: stepAttempts.workspaceId,
              teamId: stepAttempts.teamId,
              taskId: stepAttempts.taskId
            })
            .from(stepAttempts)
            .where(eq(stepAttempts.id, input.stepAttemptId))
            .limit(1)

          if (attempt === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

          const redact = yield* secretStore.redactor(attempt.runId)
          const createdAt = yield* currentDate

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`transcript:${attempt.id}`}, 0))`)

              const [latest] = yield* tx
                .select({ sequence: transcriptEntries.sequence })
                .from(transcriptEntries)
                .where(eq(transcriptEntries.stepAttemptId, attempt.id))
                .orderBy(desc(transcriptEntries.sequence))
                .limit(1)

              const sequence = (latest?.sequence ?? 0) + 1

              yield* tx.insert(transcriptEntries).values({
                stepAttemptId: attempt.id,
                sequence,
                runId: attempt.runId,
                workspaceId: attempt.workspaceId,
                eventJson: redact(input.event),
                authorUserId: input.authorUserId ?? null,
                createdAt
              })

              yield* announce(attempt, sequence, createdAt)

              return sequence
            })
          )
        }),
      page: input =>
        Effect.gen(function* () {
          const limit = input.limit ?? 100

          const [attempt] = yield* db
            .select({ id: stepAttempts.id })
            .from(stepAttempts)
            .where(and(eq(stepAttempts.id, input.stepAttemptId), eq(stepAttempts.runId, input.runId)))
            .limit(1)

          if (attempt === undefined) return yield* new ApplicationNotFoundError('StepAttempt not found')

          const backward = input.before !== undefined

          const rows = yield* db
            .select()
            .from(transcriptEntries)
            .where(
              and(
                eq(transcriptEntries.stepAttemptId, attempt.id),
                gt(transcriptEntries.sequence, input.after ?? 0),
                input.before === undefined ? undefined : lt(transcriptEntries.sequence, input.before)
              )
            )
            .orderBy(backward ? desc(transcriptEntries.sequence) : asc(transcriptEntries.sequence))
            .limit(limit + 1)

          const items = backward ? rows.slice(0, limit).reverse() : rows.slice(0, limit)
          const more = rows.length > limit
          const first = items.at(0)
          const last = items.at(-1)

          return {
            items: items.map(row => ({
              stepAttemptId: row.stepAttemptId,
              sequence: row.sequence,
              event: row.eventJson,
              createdAt: row.createdAt.toISOString()
            })),
            ...(more && !backward && last !== undefined ? { next: last.sequence } : undefined),
            ...(more && backward && first !== undefined ? { previous: first.sequence } : undefined)
          }
        }),
      search: input =>
        Effect.gen(function* () {
          const query = input.query.trim()

          if (query === '') return { items: [], total: 0 }

          // ponytail: a scan of the Workspace's entries; add a trigram index when search gets slow.
          const matching = and(
            eq(transcriptEntries.workspaceId, input.workspaceId),
            sql`strpos(lower(${searchedText}), lower(${query})) > 0`
          )

          const scopes = yield* db
            .selectDistinct({ teamId: runs.teamId })
            .from(transcriptEntries)
            .innerJoin(runs, eq(runs.id, transcriptEntries.runId))
            .where(matching)

          const allowed = yield* Effect.filter(scopes, ({ teamId }) =>
            input.readable(teamId === null ? {} : { teamId })
          )

          const teamIds = allowed.flatMap(({ teamId }) => (teamId === null ? [] : [teamId]))

          const readableRuns = or(
            teamIds.length === 0 ? undefined : inArray(runs.teamId, teamIds),
            allowed.some(({ teamId }) => teamId === null) ? isNull(runs.teamId) : undefined
          )

          if (readableRuns === undefined) return { items: [], total: 0 }

          const readableByReader = readableRun(yield* TeamReader)

          const hits = yield* db
            .select({
              stepAttemptId: transcriptEntries.stepAttemptId,
              sequence: sql<number>`min(${transcriptEntries.sequence})`.mapWith(Number),
              matches: sql<number>`count(*)`.mapWith(Number),
              total: sql<number>`count(*) over ()`.mapWith(Number)
            })
            .from(transcriptEntries)
            .innerJoin(runs, eq(runs.id, transcriptEntries.runId))
            .where(and(matching, readableRuns, readableByReader))
            .groupBy(transcriptEntries.stepAttemptId)
            .orderBy(desc(sql`max(${transcriptEntries.createdAt})`), transcriptEntries.stepAttemptId)
            .limit(input.limit ?? 20)

          if (hits.length === 0) return { items: [], total: 0 }

          const rows = yield* db
            .select({
              stepAttemptId: transcriptEntries.stepAttemptId,
              sequence: transcriptEntries.sequence,
              event: transcriptEntries.eventJson,
              runId: runs.id,
              loop: runs.loopId,
              taskId: tasks.id,
              taskKey: tasks.taskKey,
              taskTitle: tasks.title,
              node: stepAttempts.deferredName,
              step: stepAttempts.stepKey,
              attempt: stepAttempts.attempt,
              agent: sql<
                string | null
              >`coalesce(${stepAttempts.launchJson}->>'agentId', ${stepAttempts.executionJson}->'agent'->>'id')`,
              ranAt: stepAttempts.createdAt
            })
            .from(transcriptEntries)
            .innerJoin(runs, eq(runs.id, transcriptEntries.runId))
            .innerJoin(stepAttempts, eq(stepAttempts.id, transcriptEntries.stepAttemptId))
            .leftJoin(tasks, eq(tasks.id, runs.taskId))
            .where(
              and(
                readableByReader,
                or(
                  ...hits.map(hit =>
                    and(
                      eq(transcriptEntries.stepAttemptId, hit.stepAttemptId),
                      eq(transcriptEntries.sequence, hit.sequence)
                    )
                  )
                )
              )
            )

          const rowOf = new Map(rows.map(row => [row.stepAttemptId, row]))

          return {
            total: hits[0]?.total ?? 0,
            items: hits.flatMap(hit => {
              const row = rowOf.get(hit.stepAttemptId)

              if (row === undefined) return []

              return [
                {
                  runId: row.runId,
                  loop: row.loop,
                  ...(row.taskId === null || row.taskKey === null || row.taskTitle === null
                    ? undefined
                    : { task: { id: row.taskId, key: row.taskKey, title: row.taskTitle } }),
                  stepAttemptId: row.stepAttemptId,
                  ...(row.node === null ? undefined : { node: stepNode(row.node) }),
                  step: row.step,
                  attempt: row.attempt,
                  ...(row.agent === null ? undefined : { agent: row.agent }),
                  ranAt: row.ranAt.toISOString(),
                  sequence: hit.sequence,
                  matches: hit.matches,
                  excerpt: transcriptExcerpt(searchedEvent(row.event), query)
                }
              ]
            })
          }
        }),
      retention,
      setRetention: (workspaceId, days) =>
        Effect.gen(function* () {
          if (days === null)
            yield* db
              .delete(workspaceTranscriptSettings)
              .where(eq(workspaceTranscriptSettings.workspaceId, workspaceId))
          else {
            const updatedAt = yield* currentDate

            yield* db
              .insert(workspaceTranscriptSettings)
              .values({ workspaceId, retentionDays: days, updatedAt })
              .onConflictDoUpdate({
                target: workspaceTranscriptSettings.workspaceId,
                set: { retentionDays: days, updatedAt }
              })
          }

          return yield* retention(workspaceId)
        }),
      erasePerson: userId =>
        db.transaction(tx =>
          Effect.gen(function* () {
            yield* tx.delete(transcriptEntries).where(
              inArray(
                transcriptEntries.runId,
                tx
                  .select({ id: runs.id })
                  .from(runs)
                  .where(sql`${runs.triggerJson}->'metadata'->>'requestedByUserId' = ${userId}`)
              )
            )

            const theirs = yield* tx
              .select({
                stepAttemptId: transcriptEntries.stepAttemptId,
                sequence: transcriptEntries.sequence,
                event: transcriptEntries.eventJson
              })
              .from(transcriptEntries)
              .where(eq(transcriptEntries.authorUserId, userId))

            for (const row of theirs) {
              if (!isWords(row.event)) continue

              yield* tx
                .update(transcriptEntries)
                .set({ eventJson: { ...row.event, text: removedText }, authorUserId: null })
                .where(
                  and(
                    eq(transcriptEntries.stepAttemptId, row.stepAttemptId),
                    eq(transcriptEntries.sequence, row.sequence)
                  )
                )

              if (row.event.kind === 'answer' && row.event.callId !== undefined)
                yield* tx
                  .update(transcriptEntries)
                  .set({
                    eventJson: sql`jsonb_set(${transcriptEntries.eventJson}, '{output}', to_jsonb(${removedText}::text))`
                  })
                  .where(
                    and(
                      eq(transcriptEntries.stepAttemptId, row.stepAttemptId),
                      sql`${transcriptEntries.eventJson}->>'kind' = 'tool_result'`,
                      sql`${transcriptEntries.eventJson}->>'callId' = ${row.event.callId}`
                    )
                  )
            }
          })
        )
    })
  })
)

const transcriptPruneBatchSize = 5000

/** Deletes the entries older than their Workspace's retention; returns how many it deleted. */
export const pruneExpiredTranscripts = Effect.gen(function* () {
  const db = yield* KitmanDb

  const settings = yield* db
    .select({
      workspaceId: workspaceTranscriptSettings.workspaceId,
      retentionDays: workspaceTranscriptSettings.retentionDays
    })
    .from(workspaceTranscriptSettings)

  if (settings.length === 0) return 0

  const now = (yield* currentDate).toISOString()
  let total = 0

  for (const { workspaceId, retentionDays } of settings) {
    while (true) {
      const deleted = yield* db
        .delete(transcriptEntries)
        .where(
          sql`ctid IN (SELECT te.ctid FROM ${transcriptEntries} AS te WHERE te.workspace_id = ${workspaceId} AND te.created_at < ${now}::timestamp - make_interval(days => ${retentionDays}) LIMIT ${transcriptPruneBatchSize})`
        )
        .returning({ sequence: transcriptEntries.sequence })

      total += deleted.length

      if (deleted.length < transcriptPruneBatchSize) break
    }
  }

  return total
})
