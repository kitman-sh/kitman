import {
  journalEntryBytes,
  type CommitHistory,
  type ComparedChange,
  type ComparedSide,
  type Comparison,
  type HistorySide
} from '@kitman/core'
import { changeRequests, changeRequestTasks, taskLabelNames, tasks, taskTypeOfTask } from '@kitman/db'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type * as Schema from 'effect/Schema'
import type { Transaction } from '../program-journal'
import { allRead, readersOf } from '../release-trigger'

/** The most bytes a comparison takes in the journal, under its 256 KiB entry with room for the entry's own wrapping. */
export const comparisonMaxBytes = 192 * 1024

/** What a commit merged as: a ChangeRequest the Run may show, or one in a Team its readers may not see. */
export type MergedAs = ComparedChange | 'hidden'

/** A list a comparison fills as far as its room goes. */
type Filling<T> = { readonly found: readonly T[]; readonly listed: T[] }

/** Fills `lists` from `room` bytes, taking turns so none starves; gives the room left. */
const fill = (lists: readonly Filling<Schema.Json>[], room: number) => {
  const open = new Set(lists)

  for (let index = 0; open.size > 0; index++)
    for (const entry of lists) {
      if (!open.has(entry)) continue

      const next = entry.found[index]

      if (next === undefined) {
        open.delete(entry)
        continue
      }

      // A comma before every entry but the first.
      const bytes = journalEntryBytes(next) + (index === 0 ? 0 : 1)

      if (bytes > room) {
        open.delete(entry)
        continue
      }

      room -= bytes
      entry.listed.push(next)
    }

  return room
}

/**
 * The ChangeRequests each side's commits merged as, in their history order, the commits of its first-parent line no
 * ChangeRequest merged as, and its commits' messages the Runner reported. Past `maxBytes` the lists stop, the
 * ChangeRequests first, taking turns so neither side starves. `truncated` says a ChangeRequest list stops short; a
 * side with fewer messages than commits says the messages do.
 */
export const comparisonOf = (
  history: CommitHistory,
  mergedAs: ReadonlyMap<string, readonly MergedAs[]>,
  maxBytes = comparisonMaxBytes
): Comparison => {
  const found = (side: HistorySide) =>
    side.commits.flatMap(commit => (mergedAs.get(commit) ?? []).filter(merged => merged !== 'hidden'))

  const unlinked = (side: HistorySide) => side.firstParent.filter(commit => !mergedAs.has(commit)).length

  type Listing = {
    readonly side: HistorySide
    readonly changes: Filling<ComparedChange>
    readonly messages: Filling<string>
  }

  const listing = (side: HistorySide): Listing => ({
    side,
    changes: { found: found(side), listed: [] },
    messages: { found: side.messages ?? [], listed: [] }
  })

  const ahead = listing(history.ahead)
  const behind = listing(history.behind)
  const sides = [ahead, behind]

  const sideOf = (entry: Listing): ComparedSide => ({
    commits: entry.side.commits.length,
    changeRequests: entry.changes.listed,
    unlinked: unlinked(entry.side),
    ...(entry.side.messages === undefined ? undefined : { messages: entry.messages.listed })
  })

  const comparison = (truncated: boolean): Comparison => ({
    base: history.base,
    head: history.head,
    mergeBase: history.mergeBase,
    ahead: sideOf(ahead),
    behind: sideOf(behind),
    ...(truncated ? { truncated: true as const } : undefined)
  })

  const room = fill(
    sides.map(entry => entry.changes),
    maxBytes - journalEntryBytes(comparison(true))
  )

  fill(
    sides.map(entry => entry.messages),
    room
  )

  return comparison(sides.some(entry => entry.changes.listed.length < entry.changes.found.length))
}

const lookupChunk = 5_000

/**
 * What each of `commits` merged as among the repository's merged ChangeRequests, latest merged first, with the Tasks each
 * delivers that all of the Run's readers may see, with their labels. A ChangeRequest of a Team they may not all see is `hidden`. Several
 * merge as one commit when one fast-forwards onto another's merge.
 */
export const mergedAsIn = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly repoBindingId: string; readonly teamId: string | null },
  commits: readonly string[]
) =>
  Effect.gen(function* () {
    const readers: readonly TeamReaderValue[] =
      scope.teamId === null ? [{ person: undefined }] : yield* readersOf(tx, scope.teamId)

    const mergedAs = new Map<string, MergedAs[]>()
    const unique = [...new Set(commits)]

    for (let start = 0; start < unique.length; start += lookupChunk) {
      const found = yield* tx
        .select({
          id: changeRequests.id,
          number: changeRequests.externalId,
          title: changeRequests.title,
          url: changeRequests.url,
          mergeRevision: changeRequests.mergeRevision,
          mergedAt: changeRequests.mergedAt,
          readable: sql<boolean>`${allRead(readers, reader => readableTeam(changeRequests.teamId, reader)) ?? sql`true`}`
        })
        .from(changeRequests)
        .where(
          and(
            eq(changeRequests.workspaceId, scope.workspaceId),
            eq(changeRequests.repoBindingId, scope.repoBindingId),
            eq(changeRequests.status, 'merged'),
            inArray(changeRequests.mergeRevision, unique.slice(start, start + lookupChunk))
          )
        )

      // A trigger keeps merged_at on every merged ChangeRequest.
      const rows = found.flatMap(row => (row.mergedAt === null ? [] : [{ ...row, mergedAt: row.mergedAt }]))

      const shown = rows.filter(row => row.readable)

      const delivered =
        shown.length === 0
          ? []
          : yield* tx
              .select({
                changeRequestId: changeRequestTasks.changeRequestId,
                id: tasks.id,
                key: tasks.taskKey,
                title: tasks.title,
                type: taskTypeOfTask,
                labels: taskLabelNames
              })
              .from(changeRequestTasks)
              .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
              .where(
                and(
                  inArray(
                    changeRequestTasks.changeRequestId,
                    shown.map(row => row.id)
                  ),
                  isNull(changeRequestTasks.unlinkedAt),
                  allRead(readers, reader => readableTeam(tasks.teamId, reader))
                )
              )
              .orderBy(asc(tasks.taskKey))

      const newestFirst = rows.toSorted(
        (a, b) => b.mergedAt.getTime() - a.mergedAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
      )

      for (const row of newestFirst) {
        if (row.mergeRevision === null) continue

        const merged = mergedAs.get(row.mergeRevision) ?? []
        mergedAs.set(row.mergeRevision, merged)

        if (!row.readable) {
          merged.push('hidden')
          continue
        }

        merged.push({
          id: row.id,
          number: row.number,
          title: row.title,
          url: row.url,
          mergedAt: row.mergedAt.toISOString(),
          tasks: delivered
            .filter(task => task.changeRequestId === row.id)
            .map(task => ({
              id: task.id,
              key: task.key,
              title: task.title,
              ...(task.type?.outcome == null ? undefined : { outcome: task.type.outcome }),
              ...(task.labels.length === 0 ? undefined : { labels: task.labels })
            }))
        })
      }
    }

    return mergedAs
  })
