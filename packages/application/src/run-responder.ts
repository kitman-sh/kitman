import * as RuntimeType from '@kitman/core/runtime-type'
import { questions, runs } from '@kitman/db'
import { readableRun } from '@kitman/db/team-reader'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError, refuseClosed } from './errors'
import type { Transaction } from './program-journal'
import { managesWorkspace, type TeamResourceActor } from './team-resource'

const mayAnswerOpenQuestion = (db: Pick<Transaction, 'select'>, runId: string, person: string) =>
  db
    .select({ id: questions.id })
    .from(questions)
    .where(
      and(
        eq(questions.runId, runId),
        eq(questions.status, 'open'),
        sql`${questions.responderPolicyJson}->'eligibleMemberIds' @> jsonb_build_array(${person}::text)`
      )
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

/**
 * Fails unless the actor's person sees the Run in the Workspace and may answer its Questions: who requested it, a
 * Workspace owner or admin, or whom one of its open Questions is addressed to. A closed Run takes no answers.
 * `resources` is what a refusal says they may not change, such as `network hosts`.
 */
export const requireRunResponder = (
  db: Pick<Transaction, 'select'>,
  {
    workspaceId,
    runId,
    actor
  }: { readonly workspaceId: string; readonly runId: string; readonly actor: TeamResourceActor },
  resources: string
) =>
  Effect.gen(function* () {
    const person = actor.userId

    const [run] = yield* db
      .select({ triggerJson: runs.triggerJson, latestClosureJson: runs.latestClosureJson })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId), readableRun({ person })))

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    const requestedBy = run.triggerJson.metadata.requestedByUserId

    const responds =
      managesWorkspace(actor) ||
      (person !== undefined &&
        ((RuntimeType.isString(requestedBy) && requestedBy === person) ||
          (yield* mayAnswerOpenQuestion(db, runId, person))))

    if (!responds)
      return yield* new ApplicationError(
        'forbidden',
        `Only a person who may answer the Run's Questions may change the Run's ${resources}`
      )

    yield* refuseClosed(run)
  })
