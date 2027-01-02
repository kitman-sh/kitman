import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, type ChoiceRecord } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { organizations, runs, signals, stepAttempts, teamMembers, teams, users } from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { emitSignalIn, recordOrSupersedeSignalIn } from '@kitman/db/signals'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { and, eq, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { neighbourContext, type NeighbourContextResult } from './neighbour-context'
import { taskSimilarIn } from './similar-task'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`neighbour-context-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, BunServices.layer)
})

const now = toDate(Date.parse('2027-01-01T12:00:00.000Z'))

const forbiddenKeys = new Set([
  'score',
  'distance',
  'fusedScore',
  'matchedBy',
  'mode',
  'lexicalReason',
  'choice',
  'choiceRecord',
  'choiceRecordJson',
  'candidates',
  'claim',
  'chosen',
  'value',
  'valueNumber',
  'valueBoolean',
  'valueEnum'
])

const collectKeys = (value: NeighbourContextResult | RuntimeType.JsonValue, out = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, out)

    return out
  }

  if (RuntimeType.isObject(value)) {
    for (const [key, nested] of Object.entries(value)) {
      out.add(key)
      collectKeys(nested, out)
    }
  }

  return out
}

const assertNoForbiddenFields = (result: NeighbourContextResult) => {
  expect(Object.keys(result).toSorted()).toEqual(['neighbours', 'pageInfo'])
  expect(Object.keys(result.pageInfo).toSorted()).toEqual(
    result.pageInfo.hasNextPage ? ['hasNextPage', 'limit', 'nextCursor'] : ['hasNextPage', 'limit']
  )

  for (const entry of result.neighbours) {
    expect(Object.keys(entry).toSorted()).toEqual(['attempts', 'rank', 'taskId'])

    for (const attempt of entry.attempts) {
      expect(Object.keys(attempt).toSorted()).toEqual(['choiceRecordId', 'signalIds', 'stepAttemptId'])
    }
  }

  for (const key of collectKeys(result)) {
    expect(forbiddenKeys.has(key)).toBe(false)
  }
}

const makeChoiceRecord = (agentId: string): ChoiceRecord => ({
  version: 1,
  agent: { id: agentId, kit: 'test-kit', kitVersion: '1.0.0', extendsChain: [agentId] },
  candidates: [
    { harness: 'claude', model: 'sonnet', source: { kind: 'kit_agent', kit: 'test-kit', agent: agentId, fields: {} } }
  ],
  claim: {
    chosenIndex: 0,
    chosen: { harness: 'claude', model: 'sonnet' },
    skipped: [],
    runnerId: 'runner-1',
    claimedAt: now.toISOString()
  }
})

const seedWorkspace = (workspaceId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.insert(organizations).values({
      id: workspaceId,
      name: `WS ${workspaceId}`,
      slug: `ws-${workspaceId}`,
      createdAt: now,
      signalsStartedAt: now
    })
  )

const seedUser = (userId: string) =>
  Effect.flatMap(KitmanDb, db =>
    db.insert(users).values({
      id: userId,
      name: userId,
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now
    })
  )

const seedRun = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId: string | null
  readonly requestedByUserId?: string
}) =>
  Effect.flatMap(KitmanDb, db =>
    db.insert(runs).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: input.taskId,
      loopId: 'build-loop',
      resourceVersion: 1,
      status: 'running',
      claimable: false,
      resumeRequested: false,
      attempt: 1,
      triggerJson: {
        event: 'manual.requested',
        eventId: `evt-${input.id}`,
        occurredAt: now.toISOString(),
        metadata: input.requestedByUserId === undefined ? {} : { requestedByUserId: input.requestedByUserId }
      },
      stateJson: { stepStates: [], resultMetadata: {} },
      createdAt: now,
      updatedAt: now
    })
  )

const seedAttempt = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId: string | null
  readonly runId: string
  readonly stepKey: string
  readonly attempt: number
  readonly status: 'pending' | 'running' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'canceled'
  readonly agentName?: string | null
  readonly agentLocation?: 'launch' | 'execution' | 'choice'
  readonly roleLabel?: string
  readonly choiceRecord?: ChoiceRecord | null
  readonly createdAt?: Date
}) =>
  Effect.flatMap(KitmanDb, db => {
    const location = input.agentLocation ?? 'launch'
    const agentName = input.agentName ?? null
    const roleLabel = input.roleLabel ?? 'builder'

    const launchJson: typeof stepAttempts.$inferInsert.launchJson =
      agentName !== null && location === 'launch'
        ? {
            role: roleLabel,
            agentId: agentName,
            prompt: 'test',
            outputSchema: { type: 'object' }
          }
        : null

    const executionJson =
      agentName !== null && location === 'execution'
        ? { agent: { id: agentName }, metadata: { role: roleLabel } }
        : { metadata: { role: roleLabel } }

    const choiceRecordJson =
      input.choiceRecord !== undefined
        ? input.choiceRecord
        : agentName !== null && location === 'choice'
          ? makeChoiceRecord(agentName)
          : null

    return db.insert(stepAttempts).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: input.taskId,
      runId: input.runId,
      stepKey: input.stepKey,
      sequence: 0,
      required: true,
      attempt: input.attempt,
      status: input.status,
      inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
      executionJson,
      launchJson,
      choiceRecordJson,
      reviewEvidenceJson: [],
      outputRejections: 0,
      createdAt: input.createdAt ?? now,
      updatedAt: input.createdAt ?? now
    })
  })

const expectErrorCode = <A>(exit: Exit.Exit<A, Error>, expectedCode: string) => {
  expect(Exit.isFailure(exit)).toBe(true)

  if (Exit.isFailure(exit)) {
    const error = Cause.squash(exit.cause)

    expect(error).toBeInstanceOf(ApplicationError)

    if (error instanceof ApplicationError) {
      expect(error.code).toBe(expectedCode)
    }
  }
}

contract('neighbourContext (real Postgres)', () => {
  it.live(
    'returns neighbours in similar() order with only same-role settled attempts, Choice Record ids, and active Signals (AC 1 & AC 3)',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const wsId = `ws-${createId()}`
        const teamId = `team-${createId()}`
        const otherTeamId = `other-team-${createId()}`
        const userId = `user-${createId()}`

        yield* seedWorkspace(wsId)
        yield* seedUser(userId)
        yield* seedTeam(db, { teamId, workspaceId: wsId, key: 'ENG' })
        yield* seedTeam(db, { teamId: otherTeamId, workspaceId: wsId, key: 'OPS' })

        const targetTaskId = `task-target-${createId()}`
        const strongTaskId = `task-strong-${createId()}`
        const weakTaskId = `task-weak-${createId()}`
        const emptyTaskId = `task-empty-${createId()}`
        const otherTeamTaskId = `task-other-team-${createId()}`

        yield* seedTask(db, {
          id: targetTaskId,
          workspaceId: wsId,
          teamId,
          key: 'ENG',
          number: 1,
          title: 'OAuth token refresh retry backoff handler'
        })
        yield* seedTask(db, {
          id: strongTaskId,
          workspaceId: wsId,
          teamId,
          key: 'ENG',
          number: 2,
          title: 'OAuth token refresh retry backoff implementation'
        })
        yield* seedTask(db, {
          id: weakTaskId,
          workspaceId: wsId,
          teamId,
          key: 'ENG',
          number: 3,
          title: 'OAuth token handler'
        })
        yield* seedTask(db, {
          id: emptyTaskId,
          workspaceId: wsId,
          teamId,
          key: 'ENG',
          number: 4,
          title: 'Token refresh utility'
        })
        yield* seedTask(db, {
          id: otherTeamTaskId,
          workspaceId: wsId,
          teamId: otherTeamId,
          key: 'OPS',
          number: 1,
          title: 'OAuth token refresh retry backoff handler'
        })

        const targetRunId = `run-target-${createId()}`
        const strongRunId = `run-strong-${createId()}`
        const weakRunId = `run-weak-${createId()}`
        const otherTeamRunId = `run-other-team-${createId()}`

        yield* seedRun({ id: targetRunId, workspaceId: wsId, teamId, taskId: targetTaskId, requestedByUserId: userId })
        yield* seedRun({ id: strongRunId, workspaceId: wsId, teamId, taskId: strongTaskId, requestedByUserId: userId })
        yield* seedRun({ id: weakRunId, workspaceId: wsId, teamId, taskId: weakTaskId, requestedByUserId: userId })
        yield* seedRun({
          id: otherTeamRunId,
          workspaceId: wsId,
          teamId: otherTeamId,
          taskId: otherTeamTaskId,
          requestedByUserId: userId
        })

        const targetAttemptId = `att-target-${createId()}`
        const strongCompletedId = `att-strong-completed-${createId()}`
        const strongFailedNoChoiceId = `att-strong-failed-${createId()}`
        const strongExecAgentId = `att-strong-exec-${createId()}`
        const strongChoiceAgentId = `att-strong-choice-${createId()}`
        const weakInheritedTaskId = `att-weak-inherited-${createId()}`

        yield* seedAttempt({
          id: targetAttemptId,
          workspaceId: wsId,
          teamId,
          taskId: targetTaskId,
          runId: targetRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'waiting',
          agentName: 'builder',
          choiceRecord: makeChoiceRecord('builder')
        })

        // Matching settled attempts on strong neighbour.
        yield* seedAttempt({
          id: strongCompletedId,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'completed',
          agentName: 'builder',
          choiceRecord: makeChoiceRecord('builder'),
          createdAt: toDate(now.getTime() + 1_000)
        })
        yield* seedAttempt({
          id: strongFailedNoChoiceId,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 2,
          status: 'failed',
          agentName: 'builder',
          choiceRecord: null,
          createdAt: toDate(now.getTime() + 2_000)
        })
        yield* seedAttempt({
          id: strongExecAgentId,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 3,
          status: 'completed',
          agentName: 'builder',
          agentLocation: 'execution',
          choiceRecord: makeChoiceRecord('builder'),
          createdAt: toDate(now.getTime() + 3_000)
        })
        yield* seedAttempt({
          id: strongChoiceAgentId,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 4,
          status: 'completed',
          agentName: 'builder',
          agentLocation: 'choice',
          createdAt: toDate(now.getTime() + 4_000)
        })

        // Excluded attempts on strong neighbour: canceled, active statuses, wrong stepKey, wrong agentName (same launchJson.role!).
        yield* seedAttempt({
          id: `att-strong-canceled-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 5,
          status: 'canceled',
          agentName: 'builder'
        })
        yield* seedAttempt({
          id: `att-strong-running-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 6,
          status: 'running',
          agentName: 'builder'
        })
        yield* seedAttempt({
          id: `att-strong-waiting-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 7,
          status: 'waiting',
          agentName: 'builder'
        })
        yield* seedAttempt({
          id: `att-strong-wrong-step-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'review',
          attempt: 1,
          status: 'completed',
          agentName: 'builder',
          roleLabel: 'builder'
        })
        yield* seedAttempt({
          id: `att-strong-wrong-agent-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId: strongTaskId,
          runId: strongRunId,
          stepKey: 'implement',
          attempt: 8,
          status: 'completed',
          agentName: 'reviewer',
          roleLabel: 'builder'
        })

        // Matching attempt on weak neighbour with stepAttempts.taskId = null (inherits runs.taskId).
        yield* seedAttempt({
          id: weakInheritedTaskId,
          workspaceId: wsId,
          teamId,
          taskId: null,
          runId: weakRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'completed',
          agentName: 'builder',
          choiceRecord: makeChoiceRecord('builder')
        })

        // Matching attempt on another Team's Task (must be excluded by scope).
        yield* seedAttempt({
          id: `att-other-team-${createId()}`,
          workspaceId: wsId,
          teamId: otherTeamId,
          taskId: otherTeamTaskId,
          runId: otherTeamRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'completed',
          agentName: 'builder',
          choiceRecord: makeChoiceRecord('builder')
        })

        // Signals on strongCompletedId: 1 superseded (excluded) + 1 active head + 1 latency signal.
        yield* emitSignalIn(db, {
          workspaceId: wsId,
          teamId,
          subjectKind: 'attempt',
          subjectId: strongCompletedId,
          name: 'tokens.input',
          value: { kind: 'number', value: 100 },
          unit: 'tokens',
          at: now,
          source: 'test',
          key: strongCompletedId
        })
        yield* recordOrSupersedeSignalIn(db, {
          workspaceId: wsId,
          teamId,
          subjectKind: 'attempt',
          subjectId: strongCompletedId,
          name: 'tokens.input',
          value: { kind: 'number', value: 250 },
          unit: 'tokens',
          at: toDate(now.getTime() + 500),
          source: 'test',
          key: strongCompletedId
        })
        yield* emitSignalIn(db, {
          workspaceId: wsId,
          teamId,
          subjectKind: 'attempt',
          subjectId: strongCompletedId,
          name: 'latency.ms',
          value: { kind: 'number', value: 1200 },
          unit: 'ms',
          at: toDate(now.getTime() + 1_000),
          source: 'test',
          key: strongCompletedId
        })
        // Non-attempt signal must not appear in attempt signalIds.
        yield* emitSignalIn(db, {
          workspaceId: wsId,
          teamId,
          subjectKind: 'step',
          subjectId: `${strongRunId}:implement`,
          name: 'served',
          value: { kind: 'boolean', value: true },
          at: now,
          source: 'test',
          key: `${strongRunId}:implement`
        })

        const activeStrongSignals = yield* db
          .select({ id: signals.id, name: signals.name, valueNumber: signals.valueNumber })
          .from(signals)
          .where(eqSignalActiveForAttempt(wsId, strongCompletedId))

        const expectedStrongSignalIds = activeStrongSignals
          .filter(row => row.name === 'latency.ms' || row.valueNumber === 250)
          .map(row => row.id)

        const reader = { person: userId }

        const expectedSimilar = yield* taskSimilarIn(db, 'secret-1')
          .find({
            workspaceId: wsId,
            actor: { actorType: 'delegated_agent', actorId: `run:${targetRunId}`, delegatedByUserId: userId },
            scope: { teamId },
            to: { kind: 'task', id: targetTaskId },
            kinds: ['task']
          })
          .pipe(Effect.provideService(TeamReader, reader))

        expect(expectedSimilar.items.map(item => item.id)).toEqual([strongTaskId, weakTaskId, emptyTaskId])

        const result = yield* neighbourContext(db, {
          stepAttemptId: targetAttemptId,
          cursorSecret: 'secret-1'
        }).pipe(Effect.provideService(TeamReader, reader))

        assertNoForbiddenFields(result)
        expect(result.neighbours.map(entry => ({ taskId: entry.taskId, rank: entry.rank }))).toEqual(
          expectedSimilar.items.map(item => ({ taskId: item.id, rank: item.rank }))
        )
        expect(result.pageInfo).toEqual({ limit: 24, hasNextPage: false })

        const strongEntry = result.neighbours[0]

        expect(strongEntry?.attempts.map(attempt => attempt.stepAttemptId)).toEqual([
          strongCompletedId,
          strongFailedNoChoiceId,
          strongExecAgentId,
          strongChoiceAgentId
        ])
        expect(strongEntry?.attempts[0]?.choiceRecordId).toBe(strongCompletedId)
        expect(strongEntry?.attempts[0]?.signalIds.toSorted()).toEqual(expectedStrongSignalIds.toSorted())
        expect(strongEntry?.attempts[1]?.choiceRecordId).toBeNull()
        expect(strongEntry?.attempts[1]?.signalIds).toEqual([])
        expect(strongEntry?.attempts[2]?.choiceRecordId).toBe(strongExecAgentId)
        expect(strongEntry?.attempts[3]?.choiceRecordId).toBe(strongChoiceAgentId)

        const weakEntry = result.neighbours[1]

        expect(weakEntry?.attempts).toEqual([
          {
            stepAttemptId: weakInheritedTaskId,
            choiceRecordId: weakInheritedTaskId,
            signalIds: []
          }
        ])

        const emptyEntry = result.neighbours[2]

        expect(emptyEntry?.attempts).toEqual([])
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'omits attempts whose Run is unreadable even when the Task is readable, and omits unreadable Signals (AC 2)',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const wsId = `ws-${createId()}`
        const publicTeamId = `public-${createId()}`
        const privateTeamId = `private-${createId()}`
        const memberId = `member-${createId()}`
        const outsiderId = `outsider-${createId()}`

        yield* seedWorkspace(wsId)
        yield* seedUser(memberId)
        yield* seedUser(outsiderId)
        yield* seedTeam(db, { teamId: publicTeamId, workspaceId: wsId, key: 'PUB' })
        yield* seedTeam(db, { teamId: privateTeamId, workspaceId: wsId, key: 'PRV' })
        yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
        yield* db.insert(teamMembers).values({
          id: `tm-${createId()}`,
          teamId: privateTeamId,
          userId: memberId,
          createdAt: now
        })

        const targetTaskId = `task-target-${createId()}`
        const neighbourTaskId = `task-neighbour-${createId()}`

        yield* seedTask(db, {
          id: targetTaskId,
          workspaceId: wsId,
          teamId: publicTeamId,
          key: 'PUB',
          number: 1,
          title: 'Database connection pool exhaustion recovery'
        })
        yield* seedTask(db, {
          id: neighbourTaskId,
          workspaceId: wsId,
          teamId: publicTeamId,
          key: 'PUB',
          number: 2,
          title: 'Database connection pool recovery handling'
        })

        const targetRunId = `run-target-${createId()}`
        const privateRunId = `run-private-${createId()}`
        const publicRunId = `run-public-${createId()}`

        yield* seedRun({ id: targetRunId, workspaceId: wsId, teamId: publicTeamId, taskId: targetTaskId })
        yield* seedRun({ id: privateRunId, workspaceId: wsId, teamId: privateTeamId, taskId: neighbourTaskId })
        yield* seedRun({ id: publicRunId, workspaceId: wsId, teamId: publicTeamId, taskId: neighbourTaskId })

        const targetAttemptId = `att-target-${createId()}`
        const privateAttemptId = `att-private-${createId()}`
        const publicAttemptId = `att-public-${createId()}`

        yield* seedAttempt({
          id: targetAttemptId,
          workspaceId: wsId,
          teamId: publicTeamId,
          taskId: targetTaskId,
          runId: targetRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'waiting',
          agentName: 'builder'
        })
        yield* seedAttempt({
          id: privateAttemptId,
          workspaceId: wsId,
          teamId: privateTeamId,
          taskId: neighbourTaskId,
          runId: privateRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'completed',
          agentName: 'builder',
          choiceRecord: makeChoiceRecord('builder'),
          createdAt: toDate(now.getTime() + 1_000)
        })
        yield* seedAttempt({
          id: publicAttemptId,
          workspaceId: wsId,
          teamId: publicTeamId,
          taskId: neighbourTaskId,
          runId: publicRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'completed',
          agentName: 'builder',
          choiceRecord: makeChoiceRecord('builder'),
          createdAt: toDate(now.getTime() + 2_000)
        })

        // Signals attached to the readable publicAttemptId:
        // one public team signal, one private team signal (unreadable to outsider), one null-team workspace signal.
        yield* emitSignalIn(db, {
          workspaceId: wsId,
          teamId: publicTeamId,
          subjectKind: 'attempt',
          subjectId: publicAttemptId,
          name: 'tokens.input',
          value: { kind: 'number', value: 10 },
          at: now,
          source: 'test',
          key: publicAttemptId
        })
        yield* emitSignalIn(db, {
          workspaceId: wsId,
          teamId: privateTeamId,
          subjectKind: 'attempt',
          subjectId: publicAttemptId,
          name: 'tokens.output',
          value: { kind: 'number', value: 20 },
          at: toDate(now.getTime() + 100),
          source: 'test',
          key: publicAttemptId
        })
        yield* emitSignalIn(db, {
          workspaceId: wsId,
          teamId: null,
          subjectKind: 'attempt',
          subjectId: publicAttemptId,
          name: 'latency.ms',
          value: { kind: 'number', value: 300 },
          at: toDate(now.getTime() + 200),
          source: 'test',
          key: publicAttemptId
        })

        const publicAttemptSignals = yield* db
          .select({ id: signals.id, teamId: signals.teamId })
          .from(signals)
          .where(eqSignalActiveForAttempt(wsId, publicAttemptId))

        const publicSignalId = publicAttemptSignals.find(row => row.teamId === publicTeamId)?.id
        const privateSignalId = publicAttemptSignals.find(row => row.teamId === privateTeamId)?.id
        const nullTeamSignalId = publicAttemptSignals.find(row => row.teamId === null)?.id

        expect(publicSignalId).toBeDefined()
        expect(privateSignalId).toBeDefined()
        expect(nullTeamSignalId).toBeDefined()

        // Outsider sees the readable neighbour Task and public attempt, NOT the private Run's attempt or private Signal.
        const outsiderResult = yield* neighbourContext(db, { stepAttemptId: targetAttemptId }).pipe(
          Effect.provideService(TeamReader, { person: outsiderId })
        )

        assertNoForbiddenFields(outsiderResult)
        expect(outsiderResult.neighbours).toEqual([
          {
            taskId: neighbourTaskId,
            rank: 1,
            attempts: [
              {
                stepAttemptId: publicAttemptId,
                choiceRecordId: publicAttemptId,
                signalIds: [publicSignalId, nullTeamSignalId]
              }
            ]
          }
        ])

        // Autonomous Run with no requestedByUserId and no TeamReader defaults fail-closed (same restrictions as outsider).
        const autonomousResult = yield* neighbourContext(db, { stepAttemptId: targetAttemptId })

        expect(autonomousResult).toEqual(outsiderResult)

        // Run with triggerJson.metadata.requestedByUserId = memberId derives that person's ActorContext automatically.
        const memberTriggeredRunId = `run-member-trigger-${createId()}`
        const memberTriggeredAttemptId = `att-member-trigger-${createId()}`

        yield* seedRun({
          id: memberTriggeredRunId,
          workspaceId: wsId,
          teamId: publicTeamId,
          taskId: targetTaskId,
          requestedByUserId: memberId
        })
        yield* seedAttempt({
          id: memberTriggeredAttemptId,
          workspaceId: wsId,
          teamId: publicTeamId,
          taskId: targetTaskId,
          runId: memberTriggeredRunId,
          stepKey: 'implement',
          attempt: 1,
          status: 'waiting',
          agentName: 'builder'
        })

        const derivedMemberResult = yield* neighbourContext(db, { stepAttemptId: memberTriggeredAttemptId })

        // Private Team member sees both attempts and all three Signals on the public attempt.
        const memberResult = yield* neighbourContext(db, { stepAttemptId: targetAttemptId }).pipe(
          Effect.provideService(TeamReader, { person: memberId })
        )

        expect(derivedMemberResult).toEqual(memberResult)

        assertNoForbiddenFields(memberResult)
        expect(memberResult.neighbours).toEqual([
          {
            taskId: neighbourTaskId,
            rank: 1,
            attempts: [
              {
                stepAttemptId: privateAttemptId,
                choiceRecordId: privateAttemptId,
                signalIds: []
              },
              {
                stepAttemptId: publicAttemptId,
                choiceRecordId: publicAttemptId,
                signalIds: [publicSignalId, privateSignalId, nullTeamSignalId]
              }
            ]
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )

  it.live('pages through similar() results using pageInfo.nextCursor and isolates workspaces', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const ws1 = `ws1-${createId()}`
      const ws2 = `ws2-${createId()}`
      const team1 = `t1-${createId()}`
      const team2 = `t2-${createId()}`
      const userId = `user-${createId()}`

      yield* seedWorkspace(ws1)
      yield* seedWorkspace(ws2)
      yield* seedUser(userId)
      yield* seedTeam(db, { teamId: team1, workspaceId: ws1, key: 'T1' })
      yield* seedTeam(db, { teamId: team2, workspaceId: ws2, key: 'T2' })

      const targetTaskId = `target-${createId()}`
      const n1 = `n1-${createId()}`
      const n2 = `n2-${createId()}`
      const n3 = `n3-${createId()}`
      const otherWsTask = `other-ws-${createId()}`

      yield* seedTask(db, {
        id: targetTaskId,
        workspaceId: ws1,
        teamId: team1,
        key: 'T1',
        number: 1,
        title: 'Webhook signature verification secret rotation'
      })
      yield* seedTask(db, {
        id: n1,
        workspaceId: ws1,
        teamId: team1,
        key: 'T1',
        number: 2,
        title: 'Webhook signature verification secret rotation tests'
      })
      yield* seedTask(db, {
        id: n2,
        workspaceId: ws1,
        teamId: team1,
        key: 'T1',
        number: 3,
        title: 'Webhook signature verification handler'
      })
      yield* seedTask(db, {
        id: n3,
        workspaceId: ws1,
        teamId: team1,
        key: 'T1',
        number: 4,
        title: 'Webhook secret rotation'
      })
      yield* seedTask(db, {
        id: otherWsTask,
        workspaceId: ws2,
        teamId: team2,
        key: 'T2',
        number: 1,
        title: 'Webhook signature verification secret rotation'
      })

      const targetRunId = `run-target-${createId()}`
      const run1 = `run1-${createId()}`
      const run2 = `run2-${createId()}`

      yield* seedRun({ id: targetRunId, workspaceId: ws1, teamId: team1, taskId: targetTaskId })
      yield* seedRun({ id: run1, workspaceId: ws1, teamId: team1, taskId: n1 })
      yield* seedRun({ id: run2, workspaceId: ws2, teamId: team2, taskId: otherWsTask })

      const targetAttemptId = `att-target-${createId()}`
      const att1 = `att1-${createId()}`

      yield* seedAttempt({
        id: targetAttemptId,
        workspaceId: ws1,
        teamId: team1,
        taskId: targetTaskId,
        runId: targetRunId,
        stepKey: 'implement',
        attempt: 1,
        status: 'waiting',
        agentName: 'builder'
      })
      yield* seedAttempt({
        id: att1,
        workspaceId: ws1,
        teamId: team1,
        taskId: n1,
        runId: run1,
        stepKey: 'implement',
        attempt: 1,
        status: 'completed',
        agentName: 'builder',
        choiceRecord: makeChoiceRecord('builder')
      })
      yield* seedAttempt({
        id: `att-ws2-${createId()}`,
        workspaceId: ws2,
        teamId: team2,
        taskId: otherWsTask,
        runId: run2,
        stepKey: 'implement',
        attempt: 1,
        status: 'completed',
        agentName: 'builder',
        choiceRecord: makeChoiceRecord('builder')
      })

      // Cross-workspace signal pointing at ws1's attemptId must never be returned.
      yield* emitSignalIn(db, {
        workspaceId: ws2,
        teamId: team2,
        subjectKind: 'attempt',
        subjectId: att1,
        name: 'tokens.input',
        value: { kind: 'number', value: 999 },
        at: now,
        source: 'test',
        key: att1
      })

      const similar = taskSimilarIn(db, 'shared-cursor-secret')

      const page1 = yield* neighbourContext(db, {
        stepAttemptId: targetAttemptId,
        workspaceId: ws1,
        similar,
        limit: 2
      }).pipe(Effect.provideService(TeamReader, { person: userId }))

      assertNoForbiddenFields(page1)
      expect(page1.neighbours.map(entry => entry.rank)).toEqual([1, 2])
      expect(page1.pageInfo.hasNextPage).toBe(true)

      if (!page1.pageInfo.hasNextPage) {
        return yield* Effect.die('expected nextCursor')
      }

      const page2 = yield* neighbourContext(db, {
        stepAttemptId: targetAttemptId,
        workspaceId: ws1,
        similar,
        limit: 2,
        cursor: page1.pageInfo.nextCursor
      }).pipe(Effect.provideService(TeamReader, { person: userId }))

      assertNoForbiddenFields(page2)
      expect(page2.neighbours.map(entry => entry.rank)).toEqual([3])
      expect(page2.pageInfo).toEqual({ limit: 2, hasNextPage: false })

      const allPaged = [...page1.neighbours, ...page2.neighbours]

      const fullPage = yield* neighbourContext(db, {
        stepAttemptId: targetAttemptId,
        workspaceId: ws1,
        similar,
        limit: 10
      }).pipe(Effect.provideService(TeamReader, { person: userId }))

      expect(allPaged).toEqual(fullPage.neighbours)
      expect(allPaged.map(entry => entry.taskId)).toContain(n1)
      expect(allPaged.map(entry => entry.taskId)).toContain(n2)
      expect(allPaged.map(entry => entry.taskId)).toContain(n3)
      expect(allPaged.map(entry => entry.taskId)).not.toContain(otherWsTask)
      expect(allPaged.find(entry => entry.taskId === n1)?.attempts[0]?.signalIds).toEqual([])

      // Wrong workspaceId rejects target attempt as not_found.
      const wrongWsExit = yield* Effect.exit(
        neighbourContext(db, { stepAttemptId: targetAttemptId, workspaceId: ws2 }).pipe(
          Effect.provideService(TeamReader, { person: userId })
        )
      )

      expectErrorCode(wrongWsExit, 'not_found')
    }).pipe(Effect.provide(testLayer))
  )

  it.live('handles missing, unreadable, taskless, agentless, and invalid inputs cleanly', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const wsId = `ws-${createId()}`
      const privateTeamId = `prv-${createId()}`
      const publicTeamId = `pub-${createId()}`
      const outsiderId = `outsider-${createId()}`

      yield* seedWorkspace(wsId)
      yield* seedUser(outsiderId)
      yield* seedTeam(db, { teamId: privateTeamId, workspaceId: wsId, key: 'PRV' })
      yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
      yield* seedTeam(db, { teamId: publicTeamId, workspaceId: wsId, key: 'PUB' })

      const privateRunId = `run-prv-${createId()}`
      const tasklessRunId = `run-taskless-${createId()}`
      const agentlessRunId = `run-agentless-${createId()}`
      const agentlessTaskId = `task-agentless-${createId()}`

      yield* seedTask(db, {
        id: agentlessTaskId,
        workspaceId: wsId,
        teamId: publicTeamId,
        key: 'PUB',
        number: 10,
        title: 'Agentless task'
      })
      yield* seedRun({ id: privateRunId, workspaceId: wsId, teamId: privateTeamId, taskId: null })
      yield* seedRun({ id: tasklessRunId, workspaceId: wsId, teamId: publicTeamId, taskId: null })
      yield* seedRun({ id: agentlessRunId, workspaceId: wsId, teamId: publicTeamId, taskId: agentlessTaskId })

      const privateAttemptId = `att-prv-${createId()}`
      const tasklessAttemptId = `att-taskless-${createId()}`
      const agentlessAttemptId = `att-agentless-${createId()}`

      yield* seedAttempt({
        id: privateAttemptId,
        workspaceId: wsId,
        teamId: privateTeamId,
        taskId: null,
        runId: privateRunId,
        stepKey: 'implement',
        attempt: 1,
        status: 'waiting',
        agentName: 'builder'
      })
      yield* seedAttempt({
        id: tasklessAttemptId,
        workspaceId: wsId,
        teamId: publicTeamId,
        taskId: null,
        runId: tasklessRunId,
        stepKey: 'implement',
        attempt: 1,
        status: 'waiting',
        agentName: 'builder'
      })
      yield* seedAttempt({
        id: agentlessAttemptId,
        workspaceId: wsId,
        teamId: publicTeamId,
        taskId: agentlessTaskId,
        runId: agentlessRunId,
        stepKey: 'implement',
        attempt: 1,
        status: 'waiting',
        agentName: null
      })

      expectErrorCode(
        yield* Effect.exit(
          neighbourContext(db, { stepAttemptId: `missing-${createId()}` }).pipe(
            Effect.provideService(TeamReader, { person: outsiderId })
          )
        ),
        'not_found'
      )

      expectErrorCode(
        yield* Effect.exit(
          neighbourContext(db, { stepAttemptId: privateAttemptId }).pipe(
            Effect.provideService(TeamReader, { person: outsiderId })
          )
        ),
        'not_found'
      )

      // Autonomous private attempt without explicit reader fails closed.
      expectErrorCode(yield* Effect.exit(neighbourContext(db, { stepAttemptId: privateAttemptId })), 'not_found')

      const tasklessResult = yield* neighbourContext(db, { stepAttemptId: tasklessAttemptId, limit: 5 }).pipe(
        Effect.provideService(TeamReader, { person: outsiderId })
      )

      expect(tasklessResult).toEqual({ neighbours: [], pageInfo: { limit: 5, hasNextPage: false } })

      const agentlessResult = yield* neighbourContext(db, { stepAttemptId: agentlessAttemptId, limit: 5 }).pipe(
        Effect.provideService(TeamReader, { person: outsiderId })
      )

      expect(agentlessResult).toEqual({ neighbours: [], pageInfo: { limit: 5, hasNextPage: false } })

      expectErrorCode(
        yield* Effect.exit(neighbourContext(db, { stepAttemptId: tasklessAttemptId, limit: 0 })),
        'invalid_similar_input'
      )
      expectErrorCode(
        yield* Effect.exit(neighbourContext(db, { stepAttemptId: tasklessAttemptId, limit: 51 })),
        'invalid_similar_input'
      )
      expectErrorCode(
        yield* Effect.exit(
          neighbourContext(db, {
            stepAttemptId: tasklessAttemptId,
            actor: { actorType: 'human', actorId: '' }
          })
        ),
        'invalid_actor'
      )
    }).pipe(Effect.provide(testLayer))
  )
})

const eqSignalActiveForAttempt = (workspaceId: string, attemptId: string) =>
  and(
    eq(signals.workspaceId, workspaceId),
    eq(signals.subjectKind, 'attempt'),
    eq(signals.subjectId, attemptId),
    sql`NOT EXISTS (SELECT 1 FROM ${signals} AS newer WHERE newer.supersedes = ${signals.id})`
  )
