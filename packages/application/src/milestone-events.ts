import { closesScope, type Event } from '@kitman/core'
import { missions, tasks } from '@kitman/db'
import { eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { pmEventKeys } from './mission-event-names'
import { missionCorrelation, pmEvent } from './pm-event-envelope'
import type { Transaction } from './program-journal'

export const milestoneClosedEvent = 'milestone.closed'

const doneCategories = new Set(['completed', 'canceled', 'duplicate'])

/** A Task that moved into a done state from an open one. */
export type MilestoneClosing = {
  readonly task: {
    readonly id: string
    readonly workspaceId: string
    readonly stateCategory: string
    readonly milestoneId?: string | undefined
  }
  readonly fromCategory: string
  /** The Task's revision the close made. */
  readonly revision: number
  readonly at: Date
}

/**
 * `milestone.closed` for each Milestone whose last open Task these closings closed, with one of its Tasks completed,
 * whatever its release trigger. Its occurrence is the closing Task's revision, so a Milestone a Task reopened closes
 * again.
 */
export const milestoneClosedIn = (tx: Transaction, closings: readonly MilestoneClosing[]) =>
  Effect.gen(function* () {
    const last = new Map<string, MilestoneClosing>()

    for (const closing of closings)
      if (
        closing.task.milestoneId !== undefined &&
        doneCategories.has(closing.task.stateCategory) &&
        !doneCategories.has(closing.fromCategory)
      )
        last.set(closing.task.milestoneId, closing)

    if (last.size === 0) return []

    const rows = yield* tx
      .select({
        milestoneId: tasks.milestoneId,
        category: tasks.stateCategory,
        missionId: tasks.missionId,
        visionId: missions.visionId
      })
      .from(tasks)
      .leftJoin(missions, eq(missions.id, tasks.missionId))
      .where(inArray(tasks.milestoneId, [...last.keys()]))

    return [...last].flatMap(([milestoneId, closing]): Event[] => {
      const inMilestone = rows.filter(row => row.milestoneId === milestoneId)
      const missionId = inMilestone.find(row => row.missionId !== null)?.missionId

      if (missionId === undefined || missionId === null || !closesScope(inMilestone.map(row => row.category))) return []

      const visionId = inMilestone.find(row => row.missionId === missionId)?.visionId
      const occurrence = `${closing.task.id}:${closing.revision}`
      const { scope, id } = pmEventKeys(milestoneClosedEvent, milestoneId, occurrence)

      return [
        pmEvent({
          eventType: milestoneClosedEvent,
          workspaceId: closing.task.workspaceId,
          producer: 'task_management',
          subject: { kind: 'mission', id: missionId },
          version: closing.at.getTime(),
          at: closing.at,
          id,
          scope,
          occurrence,
          correlation: {
            ...missionCorrelation(missionId, visionId),
            milestoneId
          },
          data: { ...missionCorrelation(missionId, visionId), milestoneId }
        })
      ]
    })
  })
