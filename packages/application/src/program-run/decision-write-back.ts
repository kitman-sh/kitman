import {
  createId,
  runActorId,
  type DecisionChoice,
  type DecisionKind,
  type MissionScope,
  type QuestionBlock,
  type RecordedWriteBack,
  type WorkDomain,
  type WriteBackItem
} from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import { currentDate } from '@kitman/core/time'
import {
  auditEvents,
  decisions,
  memories,
  missions,
  questions,
  runs,
  tasks,
  taskTypes,
  visions,
  workflowStates
} from '@kitman/db'
import { readableMission, readableTeam, readableVision, type TeamReaderValue } from '@kitman/db/team-reader'
import { MissionId, TaskId, TaskTypeId, TeamId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { actsForOf, type CitedSubject, recordCitations } from '../cited-proposals'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { runSubjectsIn } from '../run-events'
import { readerOf } from './missions'
import { backlogStateOf, isClosedTask, requireMissionPm } from './park-task'
import { acceptedTasteMemoriesIn, missionPrecedentPartsIn } from './pm-answer-check'
import { conversationForPm, type ConversationForPm } from './question-thread'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

type DecisionRow = typeof decisions.$inferSelect

type RunRow = typeof runs.$inferSelect

export type WriteBackTasteMemory = {
  readonly id: string
  readonly content: string
  readonly scopeType: string
  readonly scopeId: string
  readonly scopeLabel: string
}

export type WriteBackTaskSummary = {
  readonly id: string
  readonly key: string
  readonly title: string
  readonly description?: string
  readonly promise?: string
  readonly acceptanceCriteria: readonly string[]
  readonly outOfScope: readonly string[]
  readonly domain?: WorkDomain
  readonly stateCategory: string
  readonly stateName: string
}

export type DecisionWriteBackGrounds = {
  readonly decision: {
    readonly id: string
    readonly scopeType: 'mission' | 'vision'
    readonly scopeId: string
    readonly title: string
    readonly decision: string
    readonly rationale: string
    readonly choice?: DecisionChoice
    readonly kind?: DecisionKind
    readonly questionId?: string
    readonly noPm: boolean
  }
  readonly question?: {
    readonly id: string
    readonly prompt: string
    readonly options?: readonly string[]
    readonly optionDetails?: readonly { readonly id: string; readonly label: string; readonly consequence: string }[]
    readonly blocks?: readonly QuestionBlock[]
  }
  readonly conversation?: ConversationForPm
  readonly mission?: {
    readonly id: string
    readonly name: string
    readonly problem?: string
    readonly promise?: string
    readonly scope?: MissionScope
    readonly tasks: readonly WriteBackTaskSummary[]
  }
  readonly vision?: {
    readonly id: string
    readonly name: string
    readonly description?: string
  }
  readonly tasteMemories: readonly WriteBackTasteMemory[]
}

export type TasteMemoryDraft = {
  readonly runId: string
  readonly workspaceId: string
  readonly actsFor: string
  readonly subject: { readonly missionId: string } | { readonly visionId: string }
  readonly decisionId: string
  readonly content: string
}

export type TasteMemoryProposalResult =
  | { readonly status: 'proposed'; readonly memoryId: string }
  | { readonly status: 'already_proposed' }

export interface DecisionWriteBackStore {
  readonly decisionWriteBackGrounds: (
    lease: ProgramLease,
    of: { readonly decisionId: string }
  ) => Effect.Effect<DecisionWriteBackGrounds, Error>
  readonly applyDecisionWriteBacks: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly decisionId: string
      readonly items: readonly WriteBackItem[]
      readonly reason?: string
    },
    proposeTasteMemory: (
      draft: TasteMemoryDraft,
      record: (tx: Transaction, subject: CitedSubject) => Effect.Effect<void, Error>
    ) => Effect.Effect<TasteMemoryProposalResult, Error>
  ) => Effect.Effect<readonly RecordedWriteBack[], Error>
}

const isPersonDecision = (decision: DecisionRow) => decision.chosenByJson !== null && 'person' in decision.chosenByJson

const TaggedError = Schema.Struct({ _tag: Schema.String })

const errorCodeOf = (error: Error) => {
  if (error instanceof ApplicationError) return error.code

  const tagged = Schema.decodeUnknownOption(TaggedError)(error)

  return Option.isSome(tagged) ? tagged.value._tag : 'write_back_failed'
}

const errorMessageOf = (error: Error) => redactCredentials(error.message).slice(0, 500)

const requireDecisionOwnerIn = (tx: Transaction, caller: RunRow, decision: DecisionRow, what: string) =>
  Effect.gen(function* () {
    if (!isPersonDecision(decision))
      return yield* new ApplicationError(
        'write_back_not_person_decision',
        `Decision ${decision.id} was not chosen by a person, so it is not written back`
      )

    if (decision.scopeType === 'mission') {
      yield* requireMissionPm(tx, caller.id, decision.scopeId, what)

      return 'mission' as const
    }

    if (decision.scopeType === 'vision') {
      const [vision] = yield* tx
        .select({ pmRunId: visions.pmRunId })
        .from(visions)
        .where(and(eq(visions.id, decision.scopeId), eq(visions.workspaceId, caller.workspaceId)))
        .limit(1)

      if (vision?.pmRunId !== caller.id)
        return yield* new ApplicationError('not_the_pm', `Only the Vision's PM ${what}`)

      return 'vision' as const
    }

    return yield* new ApplicationError(
      'write_back_warrant_required',
      `Decisions scoped to ${decision.scopeType} cannot be written back by a PM`
    )
  })

const visionTasteMemoriesIn = (
  tx: Transaction,
  workspaceId: string,
  visionId: string,
  visionName: string,
  reader: TeamReaderValue
): Effect.Effect<readonly WriteBackTasteMemory[], Error> =>
  Effect.gen(function* () {
    const [vision] = yield* tx
      .select({ id: visions.id })
      .from(visions)
      .where(and(eq(visions.id, visionId), eq(visions.workspaceId, workspaceId), readableVision(visions.id, reader)))
      .limit(1)

    if (vision === undefined) return []

    const rows = yield* tx
      .select({
        id: memories.id,
        content: memories.content,
        scopeType: memories.scopeType,
        scopeId: memories.scopeId
      })
      .from(memories)
      .where(
        and(
          eq(memories.workspaceId, workspaceId),
          eq(memories.kind, 'taste'),
          eq(memories.status, 'accepted'),
          or(
            and(eq(memories.scopeType, 'workspace'), eq(memories.scopeId, workspaceId)),
            and(eq(memories.scopeType, 'vision'), eq(memories.scopeId, visionId))
          )
        )
      )
      .orderBy(asc(memories.createdAt), asc(memories.id))

    return rows.map(row => ({
      ...row,
      scopeLabel: row.scopeType === 'workspace' ? 'Workspace' : `Vision ${visionName}`
    }))
  })

const missionTasksIn = (
  tx: Transaction,
  workspaceId: string,
  missionId: string,
  reader: TeamReaderValue
): Effect.Effect<readonly WriteBackTaskSummary[], Error> =>
  tx
    .select({
      id: tasks.id,
      key: tasks.taskKey,
      title: tasks.title,
      description: tasks.description,
      promise: tasks.promise,
      acceptanceCriteria: tasks.acceptanceCriteriaJson,
      outOfScope: tasks.outOfScopeJson,
      domain: tasks.domain,
      stateCategory: workflowStates.category,
      stateName: workflowStates.name
    })
    .from(tasks)
    .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
    .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.missionId, missionId), readableTeam(tasks.teamId, reader)))
    .orderBy(asc(tasks.createdAt), asc(tasks.id))
    .pipe(
      Effect.map(rows =>
        rows.map(row => ({
          id: row.id,
          key: row.key,
          title: row.title,
          ...(row.description === null ? undefined : { description: row.description }),
          ...(row.promise === null ? undefined : { promise: row.promise }),
          acceptanceCriteria: row.acceptanceCriteria,
          outOfScope: row.outOfScope,
          ...(row.domain === null ? undefined : { domain: row.domain }),
          stateCategory: row.stateCategory,
          stateName: row.stateName
        }))
      )
    )

const missionTeamForTaskIn = (
  tx: Transaction,
  workspaceId: string,
  missionId: string,
  decision: DecisionRow,
  caller: RunRow
) =>
  Effect.gen(function* () {
    if (decision.sourceTaskId !== null) {
      const [source] = yield* tx
        .select({ teamId: tasks.teamId })
        .from(tasks)
        .where(
          and(eq(tasks.id, decision.sourceTaskId), eq(tasks.workspaceId, workspaceId), eq(tasks.missionId, missionId))
        )
        .limit(1)

      if (source !== undefined) return source.teamId
    }

    const [first] = yield* tx
      .select({ teamId: tasks.teamId })
      .from(tasks)
      .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.missionId, missionId)))
      .orderBy(asc(tasks.createdAt), asc(tasks.id))
      .limit(1)

    if (first !== undefined) return first.teamId

    if (caller.teamId !== null) return caller.teamId

    return yield* new ApplicationError('no_mission_team', `Mission ${missionId} has no Team to file a Backlog Task in`)
  })

const defaultTaskTypeIn = (tx: Transaction, workspaceId: string) =>
  Effect.gen(function* () {
    const [preferred] = yield* tx
      .select({ id: taskTypes.id })
      .from(taskTypes)
      .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.isDefault, true)))
      .limit(1)

    if (preferred !== undefined) return preferred.id

    const [fallback] = yield* tx
      .select({ id: taskTypes.id })
      .from(taskTypes)
      .where(eq(taskTypes.workspaceId, workspaceId))
      .orderBy(asc(taskTypes.position), asc(taskTypes.id))
      .limit(1)

    return fallback?.id ?? (yield* new ApplicationError('no_task_type', `Workspace ${workspaceId} has no Task type`))
  })

const auditWriteBack = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly runId: string
    readonly action: string
    readonly entityType: 'mission' | 'vision'
    readonly entityId: string
    readonly decisionId: string
    readonly fields: readonly string[]
    readonly now: Date
  }
) =>
  tx.insert(auditEvents).values({
    id: createId(),
    workspaceId: input.workspaceId,
    actorType: 'agent',
    actorId: runActorId(input.runId),
    delegatedByUserId: null,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    metadataJson: { decisionId: input.decisionId, fields: [...input.fields] },
    createdAt: input.now
  })

export const appendWriteBacksIn = (
  tx: Transaction,
  decisionId: string,
  entries: readonly RecordedWriteBack[],
  now: Date
) =>
  entries.length === 0
    ? Effect.void
    : Effect.gen(function* () {
        const [locked] = yield* tx
          .select({ writeBacksJson: decisions.writeBacksJson })
          .from(decisions)
          .where(eq(decisions.id, decisionId))
          .for('update')
          .limit(1)

        if (locked === undefined) return

        yield* tx
          .update(decisions)
          .set({
            writeBacksJson: [...locked.writeBacksJson, ...entries],
            updatedAt: now
          })
          .where(eq(decisions.id, decisionId))
      })

const nonBlankText = (value: string | undefined) => {
  const trimmed = value?.trim()

  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
}

export const decisionWriteBackStore = ({ db, taskCommands }: StoreContext): DecisionWriteBackStore => ({
  decisionWriteBackGrounds: (lease, { decisionId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        const [decision] = yield* tx
          .select()
          .from(decisions)
          .where(and(eq(decisions.id, decisionId), eq(decisions.workspaceId, run.workspaceId)))
          .limit(1)

        if (decision === undefined) return yield* new ApplicationNotFoundError(`Decision ${decisionId} not found`)

        const scopeType = yield* requireDecisionOwnerIn(tx, run, decision, 'writes back a Decision')
        const readerInfo = yield* readerOf(tx, run)

        if (!readerInfo.member)
          return yield* new ApplicationError(
            'write_back_not_visible',
            "The PM Run's Delivery Owner is no longer in this Workspace"
          )

        const reader: TeamReaderValue = { person: readerInfo.person }

        const [question] =
          decision.questionId === null
            ? []
            : yield* tx.select().from(questions).where(eq(questions.id, decision.questionId)).limit(1)

        const conversation = question === undefined ? [] : yield* conversationForPm(tx, question)

        let missionId: string | undefined = scopeType === 'mission' ? decision.scopeId : undefined

        if (missionId === undefined && question !== undefined) {
          const [asking] = yield* tx.select().from(runs).where(eq(runs.id, question.runId)).limit(1)

          if (asking !== undefined) missionId = (yield* runSubjectsIn(tx, asking)).missionId
        }

        const [missionRow] =
          missionId === undefined
            ? []
            : yield* tx
                .select({ id: missions.id, name: missions.name, visionId: missions.visionId })
                .from(missions)
                .where(
                  and(
                    eq(missions.id, missionId),
                    eq(missions.workspaceId, run.workspaceId),
                    readableMission(missions.id, reader)
                  )
                )
                .limit(1)

        const missionParts =
          missionRow === undefined ? undefined : yield* missionPrecedentPartsIn(tx, run.workspaceId, missionRow.id)

        const missionTasks =
          missionRow === undefined ? [] : yield* missionTasksIn(tx, run.workspaceId, missionRow.id, reader)

        const visionId = scopeType === 'vision' ? decision.scopeId : (missionRow?.visionId ?? null)

        const [visionRow] =
          visionId === null
            ? []
            : yield* tx
                .select({ id: visions.id, name: visions.name, description: visions.description })
                .from(visions)
                .where(
                  and(
                    eq(visions.id, visionId),
                    eq(visions.workspaceId, run.workspaceId),
                    readableVision(visions.id, reader)
                  )
                )
                .limit(1)

        const tasteMemories: readonly WriteBackTasteMemory[] =
          missionRow !== undefined
            ? (yield* acceptedTasteMemoriesIn(tx, run.workspaceId, missionRow.id, missionRow.visionId, reader)).map(
                memory => ({
                  ...memory,
                  scopeLabel: Match.value(memory.scopeType).pipe(
                    Match.when('workspace', () => 'Workspace'),
                    Match.when('mission', () => `Mission ${missionRow.name}`),
                    Match.orElse(() => `Vision ${visionRow?.name ?? memory.scopeId}`)
                  )
                })
              )
            : visionRow !== undefined
              ? yield* visionTasteMemoriesIn(tx, run.workspaceId, visionRow.id, visionRow.name, reader)
              : []

        const questionOptions =
          question === undefined
            ? undefined
            : question.contract === 'decision'
              ? question.decisionOptionsJson?.map(option => option.id)
              : question.options

        const questionOptionDetails =
          question?.contract === 'decision' && question.decisionOptionsJson !== null
            ? question.decisionOptionsJson.map(({ id, label, consequence }) => ({ id, label, consequence }))
            : undefined

        return {
          decision: {
            id: decision.id,
            scopeType,
            scopeId: decision.scopeId,
            title: redactCredentials(decision.title),
            decision: redactCredentials(decision.decision),
            rationale: redactCredentials(decision.rationale),
            ...(decision.choiceJson === null ? undefined : { choice: decision.choiceJson }),
            ...(decision.kind === null ? undefined : { kind: decision.kind }),
            ...(decision.questionId === null ? undefined : { questionId: decision.questionId }),
            noPm: decision.noPm
          },
          ...(question === undefined
            ? undefined
            : {
                question: {
                  id: question.id,
                  prompt: redactCredentials(question.prompt),
                  ...(questionOptions === undefined || questionOptions === null || questionOptions.length === 0
                    ? undefined
                    : { options: questionOptions }),
                  ...(questionOptionDetails === undefined ? undefined : { optionDetails: questionOptionDetails }),
                  ...(question.decisionBlocksJson === null || question.decisionBlocksJson.length === 0
                    ? undefined
                    : { blocks: question.decisionBlocksJson })
                }
              }),
          ...(conversation.length === 0 ? undefined : { conversation }),
          ...(missionRow === undefined
            ? undefined
            : {
                mission: {
                  id: missionRow.id,
                  name: missionRow.name,
                  ...(missionParts?.problem === undefined ? undefined : { problem: missionParts.problem }),
                  ...(missionParts?.promise === undefined ? undefined : { promise: missionParts.promise }),
                  ...(missionParts?.scope === undefined ? undefined : { scope: missionParts.scope }),
                  tasks: missionTasks
                }
              }),
          ...(visionRow === undefined
            ? undefined
            : {
                vision: {
                  id: visionRow.id,
                  name: visionRow.name,
                  ...(visionRow.description === null || visionRow.description.trim().length === 0
                    ? undefined
                    : { description: visionRow.description })
                }
              }),
          tasteMemories
        }
      })
    ),
  applyDecisionWriteBacks: (lease, { step, decisionId, items }, proposeTasteMemory) =>
    Effect.gen(function* () {
      const checked = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const { run } = yield* requireRunLease(tx, lease)

          const [decision] = yield* tx
            .select()
            .from(decisions)
            .where(and(eq(decisions.id, decisionId), eq(decisions.workspaceId, run.workspaceId)))
            .limit(1)

          if (decision === undefined) return yield* new ApplicationNotFoundError(`Decision ${decisionId} not found`)

          const scopeType = yield* requireDecisionOwnerIn(tx, run, decision, 'writes back a Decision')

          if (decision.status !== 'active')
            return yield* new ApplicationError(
              'write_back_decision_not_active',
              `Decision ${decisionId} is ${decision.status}, not active`
            )

          const readerInfo = yield* readerOf(tx, run)

          if (!readerInfo.member)
            return yield* new ApplicationError(
              'write_back_not_visible',
              "The PM Run's Delivery Owner is no longer in this Workspace"
            )

          return {
            run,
            decision,
            scopeType,
            reader: { person: readerInfo.person } satisfies TeamReaderValue,
            actsFor: yield* actsForOf(run)
          }
        })
      )

      const { run, decision, scopeType, reader, actsFor } = checked
      const actor = { type: 'agent' as const, id: runActorId(run.id) }
      const cause = { kind: 'run' as const, runId: run.id }
      const recorded: RecordedWriteBack[] = []

      const refused = (
        item: WriteBackItem,
        error: Error,
        at: Date,
        ids: readonly string[] = []
      ): RecordedWriteBack => ({
        kind: item.kind,
        status: 'refused',
        ids: [...ids],
        code: errorCodeOf(error),
        reason: errorMessageOf(error),
        at: at.toISOString()
      })

      for (const [index, item] of items.entries()) {
        const at = yield* currentDate

        if (item.kind === 'taste_memory_proposed') {
          const draft: TasteMemoryDraft = {
            runId: run.id,
            workspaceId: run.workspaceId,
            actsFor,
            subject: scopeType === 'mission' ? { missionId: decision.scopeId } : { visionId: decision.scopeId },
            decisionId: decision.id,
            content: item.content
          }

          const outcome = yield* proposeTasteMemory(draft, (tx, subject) =>
            recordCitations(tx, {
              workspaceId: draft.workspaceId,
              runId: draft.runId,
              step: `${step}:${index}`,
              subject,
              citations: []
            })
          ).pipe(
            Effect.map((result): RecordedWriteBack =>
              result.status === 'proposed'
                ? {
                    kind: 'taste_memory_proposed',
                    status: 'applied',
                    ids: [result.memoryId],
                    at: at.toISOString()
                  }
                : {
                    kind: 'taste_memory_proposed',
                    status: 'refused',
                    ids: [],
                    code: 'already_proposed',
                    reason: 'The same Taste Memory is already proposed and waiting for review.',
                    at: at.toISOString()
                  }
            ),
            Effect.catch(error => Effect.succeed(refused(item, error, at)))
          )

          recorded.push(outcome)
          continue
        }

        const outcome = yield* db
          .transaction(tx =>
            Effect.gen(function* () {
              // Re-read the warrant inside the item's transaction.
              const [warrant] = yield* tx
                .select()
                .from(decisions)
                .where(and(eq(decisions.id, decision.id), eq(decisions.workspaceId, run.workspaceId)))
                .limit(1)

              if (warrant === undefined || !isPersonDecision(warrant) || warrant.status !== 'active')
                return yield* new ApplicationError(
                  'write_back_warrant_required',
                  'Only an active Decision chosen by a person warrants a write-back'
                )

              if (item.kind === 'mission') {
                const targetMissionId = item.missionId ?? (scopeType === 'mission' ? warrant.scopeId : undefined)

                if (targetMissionId === undefined)
                  return yield* new ApplicationError(
                    'write_back_warrant_required',
                    'A mission write-back needs a target Mission'
                  )

                const changesPromise = item.promise !== undefined
                const changesScope = item.scope !== undefined
                const onThatMission = warrant.scopeType === 'mission' && warrant.scopeId === targetMissionId

                if ((changesPromise || changesScope) && !onThatMission)
                  return yield* new ApplicationError(
                    'write_back_warrant_required',
                    "A Mission's Promise or scope changes only citing a person's Decision on that Mission"
                  )

                if (!onThatMission) {
                  // A Vision PM updating `problem` may only touch a Mission serving its Vision.
                  const [served] = yield* tx
                    .select({ id: missions.id })
                    .from(missions)
                    .where(
                      and(
                        eq(missions.id, targetMissionId),
                        eq(missions.workspaceId, run.workspaceId),
                        eq(missions.visionId, warrant.scopeId),
                        readableMission(missions.id, reader)
                      )
                    )
                    .limit(1)

                  if (served === undefined)
                    return yield* new ApplicationError(
                      'write_back_warrant_required',
                      `Mission ${targetMissionId} is not covered by Decision ${warrant.id}`
                    )
                }

                const [mission] = yield* tx
                  .select()
                  .from(missions)
                  .where(and(eq(missions.id, targetMissionId), eq(missions.workspaceId, run.workspaceId)))
                  .for('no key update')
                  .limit(1)

                if (mission === undefined)
                  return yield* new ApplicationNotFoundError(`Mission ${targetMissionId} not found`)

                const fields: string[] = []

                if (item.problem !== undefined) fields.push('problem')

                if (item.promise !== undefined) fields.push('promise')

                if (item.scope !== undefined) fields.push('scope')

                if (fields.length === 0)
                  return yield* new ApplicationError(
                    'write_back_empty',
                    'A mission write-back must set at least one of problem, scope, or promise'
                  )

                const patch = {
                  ...(item.problem === undefined ? undefined : { description: nonBlankText(item.problem) ?? null }),
                  ...(item.promise === undefined ? undefined : { promise: nonBlankText(item.promise) ?? null }),
                  ...(item.scope === undefined
                    ? undefined
                    : {
                        scopeJson: {
                          in: item.scope.in.map(entry => entry.trim()).filter(entry => entry.length > 0),
                          out: item.scope.out.map(entry => entry.trim()).filter(entry => entry.length > 0)
                        }
                      }),
                  revision: mission.revision + 1,
                  updatedAt: at
                }

                yield* tx.update(missions).set(patch).where(eq(missions.id, mission.id))
                yield* auditWriteBack(tx, {
                  workspaceId: run.workspaceId,
                  runId: run.id,
                  action: 'mission.write_back',
                  entityType: 'mission',
                  entityId: mission.id,
                  decisionId: warrant.id,
                  fields,
                  now: at
                })

                return {
                  kind: 'mission',
                  status: 'applied',
                  ids: [mission.id],
                  fields,
                  at: at.toISOString()
                } satisfies RecordedWriteBack
              }

              if (item.kind === 'vision') {
                if (warrant.scopeType !== 'vision')
                  return yield* new ApplicationError(
                    'write_back_warrant_required',
                    "A Vision's description changes only citing a person's Decision on that Vision"
                  )

                const [vision] = yield* tx
                  .select()
                  .from(visions)
                  .where(and(eq(visions.id, warrant.scopeId), eq(visions.workspaceId, run.workspaceId)))
                  .for('no key update')
                  .limit(1)

                if (vision === undefined)
                  return yield* new ApplicationNotFoundError(`Vision ${warrant.scopeId} not found`)

                yield* tx
                  .update(visions)
                  .set({
                    description: nonBlankText(item.description) ?? null,
                    revision: vision.revision + 1,
                    updatedAt: at
                  })
                  .where(eq(visions.id, vision.id))

                yield* auditWriteBack(tx, {
                  workspaceId: run.workspaceId,
                  runId: run.id,
                  action: 'vision.write_back',
                  entityType: 'vision',
                  entityId: vision.id,
                  decisionId: warrant.id,
                  fields: ['description'],
                  now: at
                })

                return {
                  kind: 'vision',
                  status: 'applied',
                  ids: [vision.id],
                  fields: ['description'],
                  at: at.toISOString()
                } satisfies RecordedWriteBack
              }

              if (item.kind === 'task_replanned') {
                const [task] = yield* tx
                  .select()
                  .from(tasks)
                  .where(and(eq(tasks.id, item.taskId), eq(tasks.workspaceId, run.workspaceId)))
                  .for('no key update')
                  .limit(1)

                if (task === undefined) return yield* new ApplicationNotFoundError(`Task ${item.taskId} not found`)

                const allowed =
                  task.missionId !== null &&
                  (warrant.scopeType === 'mission'
                    ? task.missionId === warrant.scopeId
                    : (yield* tx
                        .select({ id: missions.id })
                        .from(missions)
                        .where(
                          and(
                            eq(missions.id, task.missionId),
                            eq(missions.workspaceId, run.workspaceId),
                            eq(missions.visionId, warrant.scopeId)
                          )
                        )
                        .limit(1)).length > 0)

                if (!allowed)
                  return yield* new ApplicationError(
                    'write_back_warrant_required',
                    `Task ${item.taskId} is not in the scope of Decision ${warrant.id}`
                  )

                const [visible] = yield* tx
                  .select({ id: tasks.id })
                  .from(tasks)
                  .where(and(eq(tasks.id, task.id), readableTeam(tasks.teamId, reader)))
                  .limit(1)

                if (visible === undefined) return yield* new ApplicationNotFoundError(`Task ${item.taskId} not found`)

                if (isClosedTask(task))
                  return yield* new ApplicationError(
                    'task_closed',
                    `Task ${task.id} is ${task.stateCategory}, so it is not replanned`
                  )

                const fields: string[] = []

                if (item.description !== undefined || item.acceptanceCriteria !== undefined) {
                  yield* taskCommands.edit({
                    workspaceId: run.workspaceId,
                    taskId: TaskId.make(task.id),
                    actor,
                    cause,
                    expectedRevision: task.revision,
                    ...(item.description === undefined ? undefined : { description: item.description }),
                    ...(item.acceptanceCriteria === undefined
                      ? undefined
                      : { acceptanceCriteria: item.acceptanceCriteria })
                  })

                  if (item.description !== undefined) fields.push('description')

                  if (item.acceptanceCriteria !== undefined) fields.push('acceptanceCriteria')
                }

                if (item.toBacklog === true) {
                  const backlog = yield* backlogStateOf(tx, task.teamId)

                  yield* taskCommands.park({
                    workspaceId: run.workspaceId,
                    taskId: TaskId.make(task.id),
                    stateId: WorkflowStateId.make(backlog.id),
                    actor,
                    cause
                  })
                  fields.push('toBacklog')
                }

                if (fields.length === 0)
                  return yield* new ApplicationError(
                    'write_back_empty',
                    'A task_replanned write-back must change description, acceptanceCriteria, or toBacklog'
                  )

                return {
                  kind: 'task_replanned',
                  status: 'applied',
                  ids: [task.id],
                  fields,
                  at: at.toISOString()
                } satisfies RecordedWriteBack
              }

              // task_filed
              const targetMissionId = item.missionId ?? (scopeType === 'mission' ? warrant.scopeId : undefined)

              if (targetMissionId === undefined)
                return yield* new ApplicationError(
                  'write_back_warrant_required',
                  'A task_filed write-back needs a target Mission'
                )

              const [mission] = yield* tx
                .select({ id: missions.id, visionId: missions.visionId })
                .from(missions)
                .where(
                  and(
                    eq(missions.id, targetMissionId),
                    eq(missions.workspaceId, run.workspaceId),
                    readableMission(missions.id, reader)
                  )
                )
                .limit(1)

              if (mission === undefined)
                return yield* new ApplicationNotFoundError(`Mission ${targetMissionId} not found`)

              const inScope =
                warrant.scopeType === 'mission' ? mission.id === warrant.scopeId : mission.visionId === warrant.scopeId

              if (!inScope)
                return yield* new ApplicationError(
                  'write_back_warrant_required',
                  `Mission ${targetMissionId} is not covered by Decision ${warrant.id}`
                )

              const teamId = yield* missionTeamForTaskIn(tx, run.workspaceId, mission.id, warrant, run)
              const backlog = yield* backlogStateOf(tx, teamId)
              const typeId = yield* defaultTaskTypeIn(tx, run.workspaceId)

              const made = yield* taskCommands.create({
                workspaceId: run.workspaceId,
                teamId: TeamId.make(teamId),
                stateId: WorkflowStateId.make(backlog.id),
                title: item.title.trim().slice(0, 240),
                promise: item.promise,
                outOfScope: item.outOfScope,
                acceptanceCriteria: item.acceptanceCriteria,
                domain: item.domain,
                typeId: TaskTypeId.make(typeId),
                priority: 'medium',
                projectId: MissionId.make(mission.id),
                actor,
                cause,
                origin: { kind: 'launch', runId: run.id },
                launching: true
              })

              // Teams with Triage enabled divert `launch` Tasks to Triage; ensure write-back Tasks sit in Backlog.
              if (made.stateId !== backlog.id)
                yield* taskCommands.park({
                  workspaceId: run.workspaceId,
                  taskId: made.id,
                  stateId: WorkflowStateId.make(backlog.id),
                  actor,
                  cause
                })

              return {
                kind: 'task_filed',
                status: 'applied',
                ids: [made.id],
                fields: ['backlog'],
                at: at.toISOString()
              } satisfies RecordedWriteBack
            })
          )
          .pipe(Effect.catch(error => Effect.succeed(refused(item, error, at))))

        recorded.push(outcome)
      }

      const appendedAt = yield* currentDate

      yield* db.transaction(tx => appendWriteBacksIn(tx, decision.id, recorded, appendedAt))

      return recorded
    })
})
