import { memories, missions, proposalRevisions, tasks, visions } from '@kitman/db'
import { readableMission, readableTeam, readableVision, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { type PmShow, showPmIn } from '../pm-show'
import type { ActionEntry } from '@kitman-sh/sdk/loop'
import { readerOf } from './missions'
import { measuresOf, openMissionProposals } from './pm-proposals'
import { type ProgramLease, type StoreContext, requireRunLease } from './shared'

type ConversationPm = {
  readonly state: 'off' | 'running' | 'paused'
  readonly runId?: string
  readonly actions: readonly ActionEntry[]
}

type Memory = { readonly id: string; readonly content: string }

export type PmConversationGrounds =
  | {
      readonly _tag: 'Vision'
      readonly vision: { readonly id: string; readonly name: string; readonly status: string }
      readonly measures: Effect.Success<ReturnType<typeof measuresOf>>
      readonly memories: readonly Memory[]
      readonly pm: ConversationPm
      readonly proposals: Effect.Success<ReturnType<typeof openMissionProposals>>
    }
  | {
      readonly _tag: 'Mission'
      readonly mission: {
        readonly id: string
        readonly name: string
        readonly status: string
        readonly promise?: string
      }
      readonly vision?: { readonly id: string; readonly name: string } | { readonly hidden: true }
      readonly tasks: readonly { readonly key: string; readonly title: string; readonly state: string }[]
      readonly memories: readonly Memory[]
      readonly pm: ConversationPm
    }

export type PmConversationSubject = { readonly visionId: string } | { readonly missionId: string }

export interface PmConversationStore {
  /**
   * Reads what a conversation with the PM of a Vision or Mission starts from, as the Run's Delivery Owner may see it:
   * not_found when they may not see the subject.
   */
  readonly pmConversationGrounds: (
    lease: ProgramLease,
    subject: PmConversationSubject
  ) => Effect.Effect<PmConversationGrounds, Error>
}

const acceptedMemory = (tx: Transaction, workspaceId: string, scopeType: 'vision' | 'mission', scopeId: string) =>
  tx
    .select({ id: memories.id, content: memories.content })
    .from(memories)
    .where(
      and(
        eq(memories.workspaceId, workspaceId),
        eq(memories.scopeType, scopeType),
        eq(memories.scopeId, scopeId),
        eq(memories.status, 'accepted'),
        eq(memories.kind, 'rule')
      )
    )
    .orderBy(asc(memories.createdAt), asc(memories.id))

/** The first page of `pm show`'s actions, with the PM's state and Run. */
const pmOf = (shown: PmShow): ConversationPm => ({
  state: shown.state,
  ...(shown.runId === null ? undefined : { runId: shown.runId }),
  actions: shown.actions.items.map(({ runId: _runId, refs: _refs, fact, ...action }) =>
    fact.kind === 'legacy' ? { ...action, reason: fact.text } : { ...action, fact }
  )
})

export const pmConversationStore = ({ db }: StoreContext): PmConversationStore => ({
  pmConversationGrounds: (lease, subject) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)
        const person = { person: reader.person }
        const { workspaceId } = run

        if (!reader.member) return yield* new ApplicationNotFoundError('Vision or Mission not found')

        if ('visionId' in subject) {
          const [vision] = yield* tx
            .select({ id: visions.id, name: visions.name, status: visions.status })
            .from(visions)
            .where(
              and(
                eq(visions.id, subject.visionId),
                eq(visions.workspaceId, workspaceId),
                readableVision(visions.id, person)
              )
            )
            .limit(1)

          if (vision === undefined) return yield* new ApplicationNotFoundError(`Vision ${subject.visionId} not found`)

          const shown = yield* showPmIn(tx, { workspaceId, subject: { kind: 'vision', id: vision.id } }).pipe(
            Effect.provideService(TeamReader, person)
          )

          return {
            _tag: 'Vision' as const,
            vision,
            measures: yield* measuresOf(tx, vision.id),
            memories: yield* acceptedMemory(tx, workspaceId, 'vision', vision.id),
            pm: pmOf(shown),
            proposals: yield* openMissionProposals(tx, vision.id, person)
          }
        }

        const [mission] = yield* tx
          .select({
            id: missions.id,
            name: missions.name,
            status: missions.status,
            promise: missions.promise,
            proposed: proposalRevisions.payloadJson,
            servedVisionId: missions.visionId,
            visionId: visions.id,
            visionName: visions.name
          })
          .from(missions)
          .leftJoin(visions, and(eq(visions.id, missions.visionId), readableVision(visions.id, person)))
          .leftJoin(
            proposalRevisions,
            and(
              eq(proposalRevisions.proposalId, missions.proposalId),
              eq(proposalRevisions.revisionNumber, missions.proposalRevision)
            )
          )
          .where(
            and(
              eq(missions.id, subject.missionId),
              eq(missions.workspaceId, workspaceId),
              readableMission(missions.id, person)
            )
          )
          .limit(1)

        if (mission === undefined) return yield* new ApplicationNotFoundError(`Mission ${subject.missionId} not found`)

        const missionTasks = yield* tx
          .select({ key: tasks.taskKey, title: tasks.title, state: tasks.stateCategory })
          .from(tasks)
          .where(and(eq(tasks.missionId, mission.id), readableTeam(tasks.teamId, person)))
          .orderBy(sql`${tasks.number}`, tasks.id)

        const shown = yield* showPmIn(tx, { workspaceId, subject: { kind: 'mission', id: mission.id } }).pipe(
          Effect.provideService(TeamReader, person)
        )

        const promise = mission.promise ?? mission.proposed?.mission?.promise

        return {
          _tag: 'Mission' as const,
          mission: {
            id: mission.id,
            name: mission.name,
            status: mission.status,
            ...(promise === undefined ? undefined : { promise })
          },
          ...(mission.servedVisionId === null
            ? undefined
            : {
                vision:
                  mission.visionId === null || mission.visionName === null
                    ? { hidden: true as const }
                    : { id: mission.visionId, name: mission.visionName }
              }),
          tasks: missionTasks,
          memories: yield* acceptedMemory(tx, workspaceId, 'mission', mission.id),
          pm: pmOf(shown)
        }
      })
    )
})
