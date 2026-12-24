import type { HeldTasks, Question, ReadQuestion } from '@kitman/core'
import { questions, runs, taskRelations, tasks } from '@kitman/db'
import { readableMission, readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Struct from 'effect/Struct'
import type { KitmanDb } from './db'
import type { Transaction } from './program-journal'

type HeldTask = HeldTasks['heldTasks'][number]

const holdsNothing: HeldTasks = { heldTasks: [], heldCount: 0 }

const open = notInArray(tasks.stateCategory, ['completed', 'canceled', 'duplicate'])

/**
 * What each Question holds as `viewer` sees it, in one query: while it is open, its Run's Task, the Tasks that one
 * blocks at any depth and the Tasks its asker named, each while open. A closed Task ends the chain through it; a
 * hidden one does not, but is left out.
 */
export const heldTasks = (
  db: KitmanDb['Service'] | Transaction,
  questionIds: readonly string[],
  viewer: TeamReaderValue | undefined
) =>
  Effect.gen(function* () {
    const found = new Map<string, HeldTask[]>(questionIds.map(id => [id, []]))

    if (found.size > 0) {
      const asked = and(inArray(questions.id, [...found.keys()]), eq(questions.status, 'open'))

      const held = sql`(with recursive waiting(question_id, task_id) as (
        select ${questions.id}, ${tasks.id} from ${questions}
          join ${runs} on ${runs.id} = ${questions.runId}
          join ${tasks} on ${tasks.id} = ${runs.taskId}
          where ${asked} and ${open}
        union
        select waiting.question_id, ${tasks.id} from waiting
          join ${taskRelations} on ${taskRelations.taskId} = waiting.task_id and ${taskRelations.kind} = 'blocks'
          join ${tasks} on ${tasks.id} = ${taskRelations.relatedTaskId}
          where ${open}
      )
      select question_id, task_id from waiting
      union
      select ${questions.id}, unnest(${questions.holdsTaskIds}) from ${questions} where ${asked}) as held`

      const rows = yield* db
        .select({
          questionId: sql<string>`held.question_id`,
          id: tasks.id,
          key: tasks.taskKey,
          missionId: tasks.missionId,
          missionReadable: sql<boolean>`${readableMission(tasks.missionId, viewer) ?? sql`true`}`
        })
        .from(tasks)
        .innerJoin(held, sql`held.task_id = ${tasks.id}`)
        .where(and(open, readableTeam(tasks.teamId, viewer)))
        .orderBy(asc(tasks.taskKey))

      for (const { questionId, id, key, missionId, missionReadable } of rows)
        found.get(questionId)?.push({
          id,
          key,
          ...(missionId === null || !missionReadable ? undefined : { missionId })
        })
    }

    return new Map(
      [...found].map(([id, held]): [string, HeldTasks] => [id, { heldTasks: held, heldCount: held.length }])
    )
  })

export const readQuestion = (
  { decision, ...question }: Question,
  held: ReadonlyMap<string, HeldTasks>
): ReadQuestion => ({
  ...question,
  ...(decision === undefined ? undefined : { decision: Struct.omit(decision, ['holds']) }),
  ...(held.get(question.id) ?? holdsNothing)
})

export const readQuestions = (
  db: KitmanDb['Service'] | Transaction,
  asked: readonly Question[],
  viewer: TeamReaderValue | undefined
) =>
  Effect.map(
    heldTasks(
      db,
      asked.map(question => question.id),
      viewer
    ),
    held => asked.map(question => readQuestion(question, held))
  )
