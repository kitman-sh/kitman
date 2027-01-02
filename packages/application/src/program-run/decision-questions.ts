import {
  decisionChangeRequests,
  decisionRunFiles,
  readDecision,
  DecisionBody,
  DraftedOption,
  type DecisionContext,
  type DecisionDeclaration,
  type DecisionRule,
  type DraftedAnswer,
  type UnansweredRule
} from '@kitman/core'
import { redactCredentials, redactResponseSurface } from '@kitman/core/redaction'
import { toDate } from '@kitman/core/time'
import { changeRequests, organizations, runFiles, runs, tasks, type questions } from '@kitman/db'
import { readableTeam, runReadByEveryReaderOf } from '@kitman/db/team-reader'
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { ApplicationError } from '../errors'
import { deliveryOwnerOf } from '../notifications'
import type { Transaction } from '../program-journal'
import { workspaceDecisionLimits } from '../workspace-preferences'
import { rootRunOf } from './shared'

type RunRow = typeof runs.$inferSelect

type QuestionRow = typeof questions.$inferSelect

/** Refuses opening a decision, naming the rule it breaks as the error's code. */
const decisionRefused = (rule: DecisionRule, problem: string) => new ApplicationError(rule, problem)

/** The Run Files among `ids` of a Run of the Run's lineage, its root and every Run below it, that every reader of the Run may read. */
const lineageRunFilesIn = (tx: Transaction, run: RunRow, ids: readonly string[]) =>
  Effect.gen(function* () {
    const root = yield* rootRunOf(tx, run)

    const lineage = sql`(with recursive lineage(id) as (select ${root}::text union all select ${runs.id} from ${runs} join lineage on ${runs.parentRunId} = lineage.id) select id from lineage)`

    return yield* tx
      .select({ id: runFiles.id, contentType: runFiles.contentType })
      .from(runFiles)
      .where(
        and(
          inArray(runFiles.id, [...ids]),
          eq(runFiles.workspaceId, run.workspaceId),
          inArray(runFiles.runId, lineage),
          notInArray(runFiles.status, ['refused', 'rejected']),
          sql`exists (select 1 from ${runs} as file_run where file_run.id = ${runFiles.runId} and ${runReadByEveryReaderOf(
            'file_run',
            {
              runId: sql`${run.id}`,
              teamId: sql`${run.teamId}`,
              taskless: run.taskId === null ? { context: run.contextJson, owner: deliveryOwnerOf(run) } : undefined
            }
          )})`
        )
      )
  })

const isHtml = (contentType: string) => /^text\/html(?:\s*;|$)/iu.test(contentType.trim())

/** Refuses a decision naming a record its Run may not show: a Run File, ChangeRequest or Task. */
export const refuseRecordsIn = (
  tx: Transaction,
  run: RunRow,
  decision: Pick<DecisionDeclaration, 'options' | 'blocks' | 'holds'>
) =>
  Effect.gen(function* () {
    const named = decisionRunFiles(decision)

    if (named.length > 0) {
      const found = new Map(
        (yield* lineageRunFilesIn(
          tx,
          run,
          named.map(file => file.runFileId)
        )).map(file => [file.id, file.contentType])
      )

      for (const file of named) {
        const contentType = found.get(file.runFileId)

        if (contentType === undefined)
          return yield* decisionRefused(
            'decision_run_file_outside_run',
            `Run File ${file.runFileId} is not one of Run ${run.id}'s or of a Run of its lineage that every reader of Run ${run.id} may read`
          )

        if (file.html && !isHtml(contentType))
          return yield* decisionRefused(
            'decision_artifact_not_html',
            `An artifact block shows an HTML Run File, and Run File ${file.runFileId} is ${contentType}`
          )
      }
    }

    const changeRequestIds = decisionChangeRequests(decision)

    if (changeRequestIds.length > 0) {
      const found = yield* tx
        .select({ id: changeRequests.id })
        .from(changeRequests)
        .where(and(inArray(changeRequests.id, changeRequestIds), eq(changeRequests.workspaceId, run.workspaceId)))

      const outside = changeRequestIds.find(id => !found.some(row => row.id === id))

      if (outside !== undefined)
        return yield* decisionRefused(
          'decision_change_request_outside_workspace',
          `ChangeRequest ${outside} is not one of this Run's Workspace`
        )
    }

    const holds = decision.holds ?? []

    if (holds.length > 0) {
      const owner = deliveryOwnerOf(run)

      const seen = yield* tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            inArray(tasks.id, [...holds]),
            eq(tasks.workspaceId, run.workspaceId),
            // With no Delivery Owner, only Tasks of Workspace-visible Teams are seen.
            readableTeam(tasks.teamId, { person: owner })
          )
        )

      const hidden = holds.find(id => !seen.some(row => row.id === id))

      if (hidden !== undefined)
        return yield* decisionRefused(
          'decision_task_hidden',
          `Task ${hidden} is not one this Run's Delivery Owner can see, so the decision cannot name it`
        )
    }
  })

/**
 * The decision a Question opens with, once it keeps every rule: its own, the Workspace's `decisionLimits`, and the
 * Run Files, ChangeRequests and Tasks it names; refused otherwise, with the rule as the error's code.
 */
export const checkedDecisionIn = (
  tx: Transaction,
  run: RunRow,
  declared: DecisionDeclaration,
  context: Omit<DecisionContext, 'limits'>
) =>
  Effect.gen(function* () {
    const [workspace] = yield* tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, run.workspaceId))
      .limit(1)

    const read = readDecision(declared, { ...context, limits: workspaceDecisionLimits(workspace?.metadata) })

    if ('rule' in read) return yield* decisionRefused(read.rule, read.problem)

    yield* refuseRecordsIn(tx, run, read.decision)

    return read.decision
  })

/** The questions columns a decision's unanswered rule fills. */
export const unansweredColumns = (rule: UnansweredRule) => ({
  unansweredJson: rule,
  unansweredAt: 'applies' in rule ? toDate(Date.parse(rule.on)) : null
})

/** The questions columns a decision fills. */
export const decisionColumns = (decision: DecisionDeclaration) => ({
  contract: 'decision' as const,
  decisionRecommendationJson: decision.recommendation,
  ...(decision.options === undefined ? undefined : { decisionOptionsJson: decision.options }),
  ...(decision.blocks === undefined ? undefined : { decisionBlocksJson: decision.blocks }),
  ...(decision.kind === undefined ? undefined : { decisionKind: decision.kind }),
  ...(decision.auto === undefined ? undefined : { autoOption: decision.auto }),
  ...(decision.unattendedAuto === undefined ? undefined : { unattendedAutoOption: decision.unattendedAuto }),
  ...(decision.unanswered === undefined ? undefined : unansweredColumns(decision.unanswered)),
  ...(decision.holds === undefined ? undefined : { holdsTaskIds: [...decision.holds] }),
  ...(decision.drafts === undefined ? undefined : { draftsJson: decision.drafts }),
  ...(decision.replyAgent === undefined ? undefined : { replyAgent: decision.replyAgent })
})

const decodeBody = Schema.decodeUnknownOption(DecisionBody)

/** The decision a stored decision-schema Question carries to its readers, its text without credentials. */
export const decisionFromRow = (
  row: Pick<QuestionRow, Exclude<keyof ReturnType<typeof decisionColumns>, 'unansweredAt'> | 'draftedOptionsJson'>
): DecisionBody | undefined => {
  if (row.contract !== 'decision' || row.decisionRecommendationJson === null) return undefined

  const body = decodeBody(
    redactResponseSurface({
      ...(row.decisionOptionsJson === null && row.draftedOptionsJson === null
        ? undefined
        : { options: [...(row.decisionOptionsJson ?? []), ...(row.draftedOptionsJson ?? [])] }),
      recommendation: row.decisionRecommendationJson,
      ...(row.decisionBlocksJson === null ? undefined : { blocks: row.decisionBlocksJson })
    })
  )

  if (Option.isNone(body)) return undefined

  return {
    ...body.value,
    ...(row.decisionKind === null ? undefined : { kind: row.decisionKind }),
    ...(row.autoOption === null ? undefined : { auto: row.autoOption }),
    ...(row.unattendedAutoOption === null ? undefined : { unattendedAuto: row.unattendedAutoOption }),
    ...(row.unansweredJson === null ? undefined : { unanswered: row.unansweredJson }),
    ...(row.holdsTaskIds === null ? undefined : { holds: row.holdsTaskIds }),
    ...(row.draftsJson === null ? undefined : { drafts: row.draftsJson }),
    ...(row.replyAgent === null ? undefined : { replyAgent: row.replyAgent })
  }
}

/** The option an open Question's unanswered rule applies by `now`, if its time has passed. */
export const dueUnansweredOption = (row: QuestionRow, now: Date) =>
  row.status === 'open' &&
  row.pendingAnswerSettlesAt === null &&
  !row.humanOnly &&
  row.unansweredAt !== null &&
  row.unansweredAt <= now &&
  row.unansweredJson !== null &&
  'applies' in row.unansweredJson
    ? row.unansweredJson.applies
    : undefined

/**
 * Whether the Question's asker can act on a drafted option: an agent always, code only when it declares `drafts`, and
 * Kitman never, when it asks about a Step's refused push.
 */
export const acceptsDrafts = (row: Pick<QuestionRow, 'stepAttemptId' | 'refusedPush' | 'draftsJson'>) =>
  (row.stepAttemptId !== null && row.refusedPush === null) || row.draftsJson !== null

/** The option an answer picks among those drafted in the Question's conversation, whole; undefined for any other. */
export const draftedAnswerOf = (
  row: Pick<QuestionRow, 'draftedOptionsJson'>,
  answer: string
): DraftedAnswer | undefined => {
  const option = row.draftedOptionsJson?.find(drafted => drafted.id === answer)

  return option === undefined
    ? undefined
    : {
        optionId: option.id,
        label: redactCredentials(option.label),
        consequence: redactCredentials(option.consequence)
      }
}

const decodeDrafted = Schema.decodeUnknownOption(Schema.Array(DraftedOption))

/** The options drafted for a Question of the old contract, as its readers see them. */
export const draftedOptionsFromRow = (row: Pick<QuestionRow, 'contract' | 'draftedOptionsJson'>) =>
  row.contract === 'decision' || row.draftedOptionsJson === null
    ? undefined
    : Option.getOrUndefined(decodeDrafted(redactResponseSurface(row.draftedOptionsJson)))

/** The option ids a decision-schema Question is answered with. */
export const decisionOptionIds = (row: QuestionRow) =>
  [...(row.decisionOptionsJson ?? []), ...(row.draftedOptionsJson ?? [])].map(option => option.id)
