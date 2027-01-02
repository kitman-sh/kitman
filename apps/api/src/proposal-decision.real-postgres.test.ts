import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, ProgramRunStore } from '@kitman/application'
import {
  createId,
  LiveEventTypes,
  proposalRepliedEvent,
  type DecisionRef,
  type LiveEvent,
  type LiveScope
} from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  auditEvents,
  events as eventsTable,
  members,
  memories,
  organizations,
  proposalApplications,
  proposalComments,
  proposalRevisions,
  proposals,
  runs,
  teamMembers,
  users,
  visionMeasures,
  visions
} from '@kitman/db'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testBetterAuthSecret, testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import { and, eq } from 'drizzle-orm'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import { tmpdir } from 'node:os'
import { createApp } from './app'
import { AppConfig, AppConfigLive } from './infra/config'
import { AppLayer } from './layer'
import { LiveEventService } from './services/live-event.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `prop-dec-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const ada = `${id}-ada`

const bea = `${id}-bea`

const teamId = `${id}-team`

const visionId = `${id}-vision`

const measureId = `${id}-measure`

const pmRunId = `${id}-pm-run`

const runtime = ManagedRuntime.make(
  Layer.unwrap(
    Effect.map(scratchDatabaseUrl('proposal-decision'), url =>
      Layer.merge(AppLayer, AppConfigLive).pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              POSTGRES_URL: url,
              BETTER_AUTH_SECRET: testBetterAuthSecret,
              BETTER_AUTH_URL: 'http://localhost:3000',
              KITMAN_CREDENTIAL_ENCRYPTION_KEY: `${id}-credential-key`,
              KITMAN_ASSET_LOCAL_DIR: `${tmpdir()}/${id}-assets`
            })
          )
        )
      )
    )
  )
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const inApp = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const inDb = <A, E>(effect: (db: KitmanDb['Service']) => Effect.Effect<A, E>) => inApp(KitmanDb.use(effect))

const auth = {
  handler: () => new Response('auth'),
  api: {
    oauth2UserInfo: ({ headers }: { readonly headers: Headers }) => {
      const userId = headers.get('authorization')?.replace('Bearer ', '')

      return Promise.resolve(userId === undefined ? null : { sub: userId, name: userId })
    },
    getSession: () => Promise.resolve(null),
    getAgentSession: () => Promise.resolve(null)
  }
}

const started = Effect.runSync(
  Effect.cached(
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const context = yield* Effect.context<never>()

          // SAFETY: the stub covers the auth calls the routes under test make.
          return yield* createApp({ context, config: yield* AppConfig, auth: auth as never })
        })
      )
    )
  )
)

const asPerson = (person: string) =>
  new KitmanEffectClient({
    baseUrl: 'http://kitman.test',
    headers: { authorization: `Bearer ${person}` },
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) =>
        Effect.runPromise(started).then(api => api.handle(new Request(input, init))),
      { preconnect: () => {} }
    )
  })

const asAda = asPerson(ada)

const asBea = asPerson(bea)

const person = (userId: string) => ({ actorType: 'human' as const, actorId: userId, userId, workspaceRole: 'owner' })

const following = (userId: string, scope: LiveScope) =>
  Effect.gen(function* () {
    const received: LiveEvent[] = []

    yield* LiveEventService.use(
      live =>
        live.subscribe?.(person(userId), { scope }, { deliver: event => void received.push(event) }) ?? Effect.void
    )

    return received
  }).pipe(inApp)

const until = (holds: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 100 && !holds(); tries += 1) yield* Effect.sleep('50 millis')
  })

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: 'Decisions', slug: workspaceId, createdAt: now })

  for (const user of [ada, bea]) {
    yield* db.insert(users).values({ id: user, name: user, email: `${user}@example.test` })
    yield* db.insert(members).values({
      id: `${user}-member`,
      organizationId: workspaceId,
      userId: user,
      role: user === ada ? 'owner' : 'member',
      createdAt: now
    })
  }

  yield* seedTeam(db, { workspaceId, teamId, key: 'DEC' })
  yield* db.insert(teamMembers).values({ id: `${ada}-team`, teamId, userId: ada, createdAt: now })
  yield* db.insert(teamMembers).values({ id: `${bea}-team`, teamId, userId: bea, createdAt: now })

  yield* db.insert(visions).values({
    id: visionId,
    workspaceId,
    name: 'Reliability',
    status: 'active',
    ownerId: ada,
    visibility: 'workspace'
  })

  yield* db.insert(visionMeasures).values({
    id: measureId,
    visionId,
    name: 'Time to triage',
    unit: 'hours',
    direction: 'down',
    target: 24,
    source: 'recorded'
  })

  yield* db.insert(runs).values({
    id: pmRunId,
    workspaceId,
    teamId,
    loopId: 'pm',
    resourceVersion: 1,
    claimable: false,
    status: 'running',
    // SAFETY: replying on a PM's Proposal never reads the Run's trigger.
    triggerJson: {} as never,
    // SAFETY: replying on a PM's Proposal never reads the Run's state.
    stateJson: {} as never,
    createdAt: now,
    updatedAt: now
  })
})

const seedMemoryProposal = (label: string) =>
  Effect.gen(function* () {
    const memoryId = createId()
    const proposalId = createId()
    const revisionId = createId()
    const now = toDate(wallClockMillis())

    yield* inDb(db =>
      Effect.gen(function* () {
        yield* db.insert(memories).values({
          id: memoryId,
          workspaceId,
          scopeType: 'team',
          scopeId: teamId,
          content: `Memory: ${label}`,
          kind: 'rule',
          status: 'proposed',
          confidence: 'high',
          sourceType: 'manual',
          createdByActorType: 'human',
          createdByActorId: bea,
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(proposals).values({
          id: proposalId,
          workspaceId,
          teamId,
          targetType: 'memory',
          targetId: memoryId,
          title: label,
          summary: `Propose memory: ${label}`,
          status: 'proposed',
          riskLevel: 'low',
          approvalPolicyJson: {
            mode: 'require_workspace_owner_or_admin',
            autonomousAgentApprovalAllowed: false,
            deniedViolationCodes: []
          },
          proposedByActorType: 'human',
          proposedByActorId: bea,
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(proposalRevisions).values({
          id: revisionId,
          proposalId,
          revisionNumber: 1,
          payloadJson: { memory: { content: `Memory: ${label}` } },
          renderedDiffJson: {
            format: 'field_diff',
            title: label,
            summary: `Adds ${label}`,
            sections: [{ title: 'Content', afterSummary: `Memory: ${label}`, risk: 'low' }],
            refs: [{ kind: 'memory', id: memoryId }]
          },
          riskSummaryJson: { level: 'low', summary: 'Memory proposal.', reasons: [] },
          createdByActorType: 'human',
          createdByActorId: bea,
          createdAt: now
        })
      })
    )

    return { memoryId, proposalId, revisionId }
  })

const seedPmMissionProposal = (name: string) =>
  Effect.gen(function* () {
    const proposalId = createId()
    const revisionId = createId()
    const now = toDate(wallClockMillis())

    yield* inDb(db =>
      Effect.gen(function* () {
        yield* db.insert(proposals).values({
          id: proposalId,
          workspaceId,
          teamId,
          targetType: 'mission',
          targetId: visionId,
          title: name,
          summary: 'Every bug is triaged in a day.',
          status: 'proposed',
          riskLevel: 'medium',
          approvalPolicyJson: {
            mode: 'require_workspace_owner_or_admin',
            autonomousAgentApprovalAllowed: false,
            deniedViolationCodes: []
          },
          proposedByActorType: 'delegated_agent',
          proposedByActorId: `run:${pmRunId}`,
          delegatedByUserId: ada,
          pmVisionId: visionId,
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(proposalRevisions).values({
          id: revisionId,
          proposalId,
          revisionNumber: 1,
          payloadJson: {
            mission: {
              name,
              promise: 'Every bug is triaged in a day.',
              scope: { in: ['Bug queue'], out: ['Feature work'] },
              rationale: 'Improves response time.',
              measureIds: [measureId],
              rank: 1,
              teamId
            }
          },
          renderedDiffJson: {
            format: 'summary',
            title: name,
            summary: 'Every bug is triaged in a day.',
            sections: [],
            refs: [{ kind: 'vision', id: visionId }]
          },
          riskSummaryJson: { level: 'low', summary: 'Mission proposal.', reasons: [] },
          createdByActorType: 'delegated_agent',
          createdByActorId: `run:${pmRunId}`,
          createdAt: now
        })
      })
    )

    return { proposalId, revisionId }
  })

contract('Proposal decisions against Postgres', () => {
  beforeAll(() => runtime.runPromise(seed))

  afterAll(() => runtime.dispose())

  it.live('accepts a Memory Proposal through decideProposal and accepts its Memory; rejecting records the reason', () =>
    Effect.gen(function* () {
      const accepted = yield* seedMemoryProposal('Release on Thursdays')
      const result = yield* asAda.decideProposal(accepted.proposalId, { decision: 'accept' })

      expect(result.decision).toBe('accept')
      expect(result.proposal.status).toBe('applied')

      const [memoryRow] = yield* inDb(db =>
        db
          .select({ status: memories.status, approvedByUserId: memories.approvedByUserId })
          .from(memories)
          .where(eq(memories.id, accepted.memoryId))
      )

      expect(memoryRow).toEqual({ status: 'accepted', approvedByUserId: ada })

      const rejected = yield* seedMemoryProposal('Skip code review')

      const rejectedResult = yield* asAda.decideProposal(rejected.proposalId, {
        decision: 'reject',
        reason: 'We always require peer review.'
      })

      expect(rejectedResult.decision).toBe('reject')
      expect(rejectedResult.proposal.status).toBe('rejected')
      expect(rejectedResult.reason).toBe('We always require peer review.')

      const [rejectedMemory] = yield* inDb(db =>
        db.select({ status: memories.status }).from(memories).where(eq(memories.id, rejected.memoryId))
      )

      expect(rejectedMemory?.status).toBe('rejected')

      const [applicationRow] = yield* inDb(db =>
        db
          .select({ action: proposalApplications.action, reason: proposalApplications.reason })
          .from(proposalApplications)
          .where(eq(proposalApplications.proposalId, rejected.proposalId))
      )

      expect(applicationRow).toEqual({ action: 'rejected', reason: 'We always require peer review.' })

      const [auditRow] = yield* inDb(db =>
        db
          .select({ metadataJson: auditEvents.metadataJson })
          .from(auditEvents)
          .where(and(eq(auditEvents.entityId, rejected.proposalId), eq(auditEvents.action, 'proposal_rejected')))
      )

      expect(auditRow?.metadataJson).toMatchObject({ reason: 'We always require peer review.' })
    })
  )

  it.live(
    "replyOnProposal on a PM's mission Proposal adds a comment, streams it on the decision scope, records proposal.replied correlated by the PM Run, pages by cursor, records no Event for non-Run Proposals, and refuses decided Proposals",
    () =>
      Effect.gen(function* () {
        const pm = yield* seedPmMissionProposal('Faster triage')
        const pmDecision: DecisionRef = { ref: 'proposal', id: pm.proposalId }
        const stream = yield* following(ada, { kind: 'decision', workspaceId, decision: pmDecision })

        const first = yield* asAda.replyOnProposal(pm.proposalId, { words: 'Can we narrow scope to P1 bugs?' })
        const second = yield* asAda.replyOnProposal(pm.proposalId, { words: 'Also keep SLA explicit.' })

        expect(first.author).toEqual({ kind: 'person', userId: ada })
        expect(first.words).toBe('Can we narrow scope to P1 bugs?')

        yield* until(() => stream.length >= 2)

        expect(stream.map(event => ({ type: event.type, data: event.data }))).toEqual([
          {
            type: LiveEventTypes.DecisionMessageCreated,
            data: expect.objectContaining({
              kind: 'decision_message',
              operation: 'message_created',
              workspaceId,
              teamId,
              decision: pmDecision,
              messageId: first.id
            })
          },
          {
            type: LiveEventTypes.DecisionMessageCreated,
            data: expect.objectContaining({
              kind: 'decision_message',
              operation: 'message_created',
              workspaceId,
              teamId,
              decision: pmDecision,
              messageId: second.id
            })
          }
        ])

        const comments = yield* inDb(db =>
          db.select().from(proposalComments).where(eq(proposalComments.proposalId, pm.proposalId))
        )

        expect(comments).toHaveLength(2)

        const page1 = yield* asAda.listProposalMessages(pm.proposalId, { limit: 1 })

        expect(page1.items.map(item => item.id)).toEqual([first.id])
        expect(page1.nextCursor).toBeDefined()

        const page2 = yield* asAda.listProposalMessages(pm.proposalId, {
          limit: 1,
          ...(page1.nextCursor === undefined ? undefined : { cursor: page1.nextCursor })
        })

        expect(page2.items.map(item => item.id)).toEqual([second.id])
        expect(page2.nextCursor).toBeUndefined()

        const recorded = yield* inDb(db =>
          db
            .select()
            .from(eventsTable)
            .where(and(eq(eventsTable.workspaceId, workspaceId), eq(eventsTable.eventType, proposalRepliedEvent)))
        )

        expect(recorded).toHaveLength(2)
        expect(recorded.map(event => event.correlationJson)).toEqual([
          { runId: pmRunId, visionId },
          { runId: pmRunId, visionId }
        ])

        // Reply on a non-Run Proposal records no proposal.replied Event.
        const human = yield* seedMemoryProposal('No run author')
        const humanReply = yield* asAda.replyOnProposal(human.proposalId, { words: 'Looks fine, quick question.' })

        expect(humanReply.words).toBe('Looks fine, quick question.')

        const afterHuman = yield* inDb(db =>
          db
            .select({ id: eventsTable.id })
            .from(eventsTable)
            .where(and(eq(eventsTable.workspaceId, workspaceId), eq(eventsTable.eventType, proposalRepliedEvent)))
        )

        expect(afterHuman).toHaveLength(2)

        // Reply by a person who may not decide is refused.
        const unauthorized = yield* Effect.flip(asBea.replyOnProposal(pm.proposalId, { words: 'Let me chime in.' }))

        expect(unauthorized.status).toBe(400)

        // Reply on a decided Proposal is refused.
        yield* asAda.decideProposal(human.proposalId, { decision: 'reject', reason: 'Not needed.' })
        const refused = yield* Effect.flip(asAda.replyOnProposal(human.proposalId, { words: 'One more thing?' }))

        expect(refused.status).toBe(409)
      })
  )

  it.live("reads acceptsDrafts: false and askerWriting from the latest recordAskerWriting for the Proposal's ref", () =>
    Effect.gen(function* () {
      const pm = yield* seedPmMissionProposal('Clear SLOs')
      const ref: DecisionRef = { ref: 'proposal', id: pm.proposalId }

      const initial = yield* asAda.getProposalDecision(pm.proposalId)

      expect(initial.acceptsDrafts).toBe(false)
      expect(initial.askerWriting).toBe(false)
      expect(initial.question).toBe('Accept Mission Clear SLOs for Reliability?')
      expect(initial.blocks.length).toBeGreaterThanOrEqual(4)

      yield* inApp(ProgramRunStore.use(store => store.recordAskerWriting(ref, 'started')))

      const writing = yield* asAda.getProposalDecision(pm.proposalId)

      expect(writing.acceptsDrafts).toBe(false)
      expect(writing.askerWriting).toBe(true)

      yield* inApp(ProgramRunStore.use(store => store.recordAskerWriting(ref, 'ended')))

      const ended = yield* asAda.getProposalDecision(pm.proposalId)

      expect(ended.acceptsDrafts).toBe(false)
      expect(ended.askerWriting).toBe(false)
    })
  )

  it.live('leaves both Proposal and Memory proposed when MemoryService rejects the reviewer (no split state)', () =>
    Effect.gen(function* () {
      const privateVisionId = createId()
      const memoryId = createId()
      const proposalId = createId()
      const revisionId = createId()
      const now = toDate(wallClockMillis())

      yield* inDb(db =>
        Effect.gen(function* () {
          yield* db.insert(visions).values({
            id: privateVisionId,
            workspaceId,
            name: 'Private Vision',
            status: 'active',
            ownerId: bea,
            visibility: 'private'
          })

          yield* db.insert(memories).values({
            id: memoryId,
            workspaceId,
            scopeType: 'vision',
            scopeId: privateVisionId,
            content: 'Vision-only rule',
            kind: 'rule',
            status: 'proposed',
            confidence: 'high',
            sourceType: 'manual',
            createdByActorType: 'human',
            createdByActorId: bea,
            createdAt: now,
            updatedAt: now
          })

          yield* db.insert(proposals).values({
            id: proposalId,
            workspaceId,
            teamId,
            targetType: 'memory',
            targetId: memoryId,
            title: 'Private Vision Memory',
            summary: 'Only Vision reviewers may decide this Memory.',
            status: 'proposed',
            riskLevel: 'low',
            approvalPolicyJson: {
              mode: 'require_workspace_owner_or_admin',
              autonomousAgentApprovalAllowed: false,
              deniedViolationCodes: []
            },
            proposedByActorType: 'human',
            proposedByActorId: bea,
            createdAt: now,
            updatedAt: now
          })

          yield* db.insert(proposalRevisions).values({
            id: revisionId,
            proposalId,
            revisionNumber: 1,
            payloadJson: { memory: { content: 'Vision-only rule' } },
            renderedDiffJson: {
              format: 'field_diff',
              title: 'Private Vision Memory',
              summary: 'Vision-only rule',
              sections: [{ title: 'Content', afterSummary: 'Vision-only rule', risk: 'low' }],
              refs: [{ kind: 'memory', id: memoryId }]
            },
            riskSummaryJson: { level: 'low', summary: 'Memory proposal.', reasons: [] },
            createdByActorType: 'human',
            createdByActorId: bea,
            createdAt: now
          })
        })
      )

      const rejectError = yield* Effect.flip(
        asAda.decideProposal(proposalId, { decision: 'reject', reason: 'Admin trying to reject' })
      )

      expect([403, 404]).toContain(rejectError.status)

      const acceptError = yield* Effect.flip(asAda.decideProposal(proposalId, { decision: 'accept' }))

      expect([403, 404]).toContain(acceptError.status)

      const [proposalRow] = yield* inDb(db =>
        db.select({ status: proposals.status }).from(proposals).where(eq(proposals.id, proposalId))
      )

      const [memoryRow] = yield* inDb(db =>
        db.select({ status: memories.status }).from(memories).where(eq(memories.id, memoryId))
      )

      expect(proposalRow?.status).toBe('proposed')
      expect(memoryRow?.status).toBe('proposed')
    })
  )
})
