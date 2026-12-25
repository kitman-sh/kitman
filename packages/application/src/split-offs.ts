import { tasks, teams, workflowStates } from '@kitman/db'
import { and, asc, eq, notInArray, sql } from 'drizzle-orm'
import type { Transaction } from './program-journal'

/** The follow-up kind of a Task the splitOff Step files. */
export const splitKind = 'split'

/** The follow-up kind of a Task the narrowTask Step files. */
export const narrowedKind = 'narrowed'

/** The follow-up kind of the blocker Task the fileKitmanBug Step files. */
export const kitmanFaultKind = 'kitman-fault'

/** The follow-up kinds that are a Step's own, by the Step. */
export const reservedFollowUpKinds: ReadonlyMap<string, string> = new Map([
  [splitKind, 'splitOff'],
  [narrowedKind, 'narrowTask'],
  [kitmanFaultKind, 'fileKitmanBug']
])

/** The source Task's split-off Tasks that still hold their criteria: every one but the canceled and duplicate. */
export const splitOffsOf = (tx: Pick<Transaction, 'select'>, workspaceId: string, sourceTaskId: string) =>
  tx
    .select({
      id: tasks.id,
      taskKey: tasks.taskKey,
      digest: sql<string>`${tasks.originJson} ->> 'digest'`,
      holds: sql<readonly string[]>`${tasks.originJson} -> 'split' -> 'criteria'`,
      pickup: workflowStates.agentPickup,
      visibility: teams.visibility
    })
    .from(tasks)
    .innerJoin(teams, eq(teams.id, tasks.teamId))
    .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        sql`${tasks.originJson} ->> 'kind' = 'follow_up'`,
        sql`${tasks.originJson} ->> 'sourceTaskId' = ${sourceTaskId}`,
        sql`${tasks.originJson} ->> 'followUpKind' = ${splitKind}`,
        sql`jsonb_typeof(${tasks.originJson} -> 'split' -> 'criteria') = 'array'`,
        notInArray(tasks.stateCategory, ['canceled', 'duplicate'])
      )
    )
    .orderBy(asc(tasks.createdAt), asc(tasks.id))
