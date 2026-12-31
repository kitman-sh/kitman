import type { CitedSubject, ProgramRunStoreValue, Readable, TranscriptCitation } from '@kitman/application'
import { ProposalSafeString } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError } from '../http-error'
import type { ForgeContentAccessValue } from './forge-content-access.service'
import type { MemoryService } from './memory.service'
import type { ProposalService } from './proposal.service'

/** What a Loop's `propose` Step asks for. */
export type ProposeInput =
  | {
      readonly kind: 'memory'
      readonly teamId: string
      readonly content: string
      readonly citations: readonly TranscriptCitation[]
    }
  | {
      readonly kind: 'task'
      readonly title: string
      readonly description: string
      readonly teamId?: string
      readonly projectId?: string
      readonly key?: string
      readonly citations: readonly TranscriptCitation[]
    }

type Make = Parameters<ProgramRunStoreValue['propose']>[2]

type MakeLesson = Parameters<ProgramRunStoreValue['proposeLesson']>[2]

type MakeTasteMemory = Parameters<ProgramRunStoreValue['applyDecisionWriteBacks']>[2]

const human = (userId: string): ActorContext => ({ actorType: 'human', actorId: userId, userId })

/**
 * The Loop, acting for `actsFor`: Kitman accepts what it proposes on that person's say alone only for a Task filed
 * into a Team nobody else can read; see proposal-sole-approver.ts.
 */
const loopActor = (run: { readonly id: string; readonly actsFor: string }): ActorContext => ({
  actorType: 'delegated_agent',
  actorId: `run:${run.id}`,
  delegatedByUserId: run.actsFor,
  toolName: 'loop'
})

const safe = (field: string, value: string) =>
  Schema.decodeEffect(ProposalSafeString)(value).pipe(
    Effect.mapError(() => new BadRequestError(`The proposed Task's ${field} is not safe to store`))
  )

/** Reads Transcripts and makes proposals for program Runs, through the API's own access rules. */
export const programProposals = (services: {
  readonly forgeContent: ForgeContentAccessValue
  readonly memories: MemoryService['Service']
  readonly proposals: ProposalService['Service']
}) => ({
  readableAs:
    (userId: string, workspaceId: string): Readable =>
    scope =>
      services.forgeContent.readable(human(userId), { workspaceId, ...scope }),
  proposeLesson: (({ runId, workspaceId, actsFor, subject, text }, record) =>
    services.memories
      .propose(
        loopActor({ id: runId, actsFor }),
        workspaceId,
        { ...subject, content: text, sourceType: 'run', sourceId: runId },
        (tx, memory) => record(tx, { kind: 'memory', id: memory.id })
      )
      .pipe(
        Effect.map(memory =>
          memory.status === 'already_proposed'
            ? { status: memory.status }
            : { status: 'proposed' as const, memoryId: memory.id }
        )
      )) satisfies MakeLesson,
  proposeTasteMemory: (({ runId, workspaceId, actsFor, subject, decisionId, content }, record) =>
    services.memories
      .propose(
        loopActor({ id: runId, actsFor }),
        workspaceId,
        { ...subject, kind: 'taste', content, sourceType: 'decision', sourceId: decisionId },
        (tx, memory) => record(tx, { kind: 'memory', id: memory.id })
      )
      .pipe(
        Effect.map(memory =>
          memory.status === 'already_proposed'
            ? { status: memory.status }
            : { status: 'proposed' as const, memoryId: memory.id }
        )
      )) satisfies MakeTasteMemory,
  make:
    (proposal: ProposeInput): Make =>
    (run, cite) =>
      Effect.gen(function* () {
        const actor = loopActor(run)

        if (proposal.kind === 'memory') {
          const memory = yield* services.memories.propose(
            actor,
            run.workspaceId,
            {
              scopeType: 'team',
              scopeId: proposal.teamId,
              content: proposal.content,
              sourceType: 'run',
              sourceId: run.id
            },
            (tx, memory) => cite(tx, { kind: 'memory', id: memory.id })
          )

          if (memory.status === 'already_proposed')
            return yield* new ConflictError('The same Memory is already proposed')

          return { kind: 'memory', id: memory.id } satisfies CitedSubject
        }

        // A Task proposal goes to the Run's Team when it names none.
        const teamId = proposal.teamId ?? run.teamId
        const title = yield* safe('title', proposal.title.slice(0, 240))
        const description = yield* safe('description', proposal.description)

        const made = yield* services.proposals.propose(
          actor,
          {
            workspaceId: run.workspaceId,
            target: { type: 'task', scopeType: 'workspace', scopeId: run.workspaceId },
            title,
            summary: description,
            riskLevel: 'low',
            approvalPolicy: {
              mode: 'require_other_team_member',
              autonomousAgentApprovalAllowed: false,
              deniedViolationCodes: []
            },
            payload: {
              task: {
                title,
                description,
                ...(teamId === undefined ? undefined : { teamId }),
                ...(proposal.projectId === undefined ? undefined : { projectId: proposal.projectId }),
                ...(proposal.key === undefined ? undefined : { finding_key: proposal.key })
              }
            },
            renderedDiff: {
              format: 'summary',
              title,
              summary: description,
              sections: [{ title: 'New Task', afterSummary: title, risk: 'low' }],
              refs: proposal.citations.map(cited => ({
                kind: 'step_attempt' as const,
                id: cited.stepAttemptId,
                url: `/runs/${encodeURIComponent(cited.runId)}`,
                title: `Run ${cited.runId}, Transcript entry ${cited.sequence}`
              }))
            },
            riskSummary: {
              level: 'low',
              summary: 'Files one Task in Triage.',
              reasons: ['Nothing changes until it is approved.']
            }
          },
          (tx, made) => cite(tx, { kind: 'proposal', id: made.id })
        )

        return { kind: 'proposal', id: made.id } satisfies CitedSubject
      })
})
