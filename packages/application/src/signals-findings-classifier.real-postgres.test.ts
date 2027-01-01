import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import {
  classifierAgreementSignalKey,
  createId,
  findingFateSignalKey,
  knownPathSetFact,
  knownStringFact,
  type ChoiceRecord,
  type FactSnapshot
} from '@kitman/core'
import { toDate } from '@kitman/core/time'
import {
  changeRequests,
  organizations,
  repoBindings,
  runClassifications,
  runs,
  signals,
  stepAttempts,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { databaseBefore, Migrations, scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { createClassifier, updateClassifier } from './classifier'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { indexReviewRunFindingsIn, settleChangeRequestFindingsIn } from './review-findings'
import { querySignals } from './signals'
import { correctTaskClassifierTags } from './task-classifier-corrections'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`signals-kit835-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const tasks = TasksLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, tasks, BunServices.layer)
})

const makeChoiceRecord = (
  agentId: string,
  model: string,
  harness = 'claude',
  effort: 'low' | 'medium' | 'high' = 'high'
): ChoiceRecord => ({
  version: 1,
  agent: { id: agentId, kit: 'test-kit', kitVersion: '1.0.0', extendsChain: [agentId] },
  candidates: [
    {
      harness,
      model,
      effort,
      source: { kind: 'kit_agent', kit: 'test-kit', agent: agentId, fields: { harness: agentId, model: agentId } }
    }
  ],
  claim: {
    chosenIndex: 0,
    chosen: { harness, model, effort },
    skipped: [],
    runnerId: 'runner-1',
    claimedAt: '2027-01-01T10:00:00.000Z'
  }
})

const seedWorkspaceAndTeam = (workspaceId: string, teamId: string, teamKey: string, now: Date, privateTeam = false) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(organizations).values({
      id: workspaceId,
      name: `WS ${workspaceId}`,
      slug: `ws-${workspaceId}`,
      createdAt: now,
      signalsStartedAt: now
    })
    yield* seedTeam(db, {
      teamId,
      workspaceId,
      key: teamKey
    })

    if (privateTeam) yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, teamId))
  })

const seedUserInTeam = (userId: string, teamId: string, now: Date) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(users).values({
      id: userId,
      name: `User ${userId}`,
      email: `${userId}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(teamMembers).values({
      id: `tm-${createId()}`,
      teamId,
      userId,
      createdAt: now
    })
  })

const seedReviewRun = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId?: string | null
  readonly changeRequestId?: string
  readonly continuesRunId?: string | null
  readonly at: Date
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const [row] = yield* db
      .insert(runs)
      .values({
        id: input.id,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        taskId: input.taskId ?? null,
        loopId: 'review-loop',
        role: 'review',
        resourceVersion: 1,
        status: 'completed',
        claimable: false,
        resumeRequested: false,
        attempt: 1,
        triggerJson: {
          event: 'manual.requested',
          eventId: `evt-${input.id}`,
          occurredAt: input.at.toISOString(),
          metadata: {}
        },
        stateJson: { stepStates: [], resultMetadata: {} },
        inputJson: input.changeRequestId === undefined ? {} : { changeRequestId: input.changeRequestId },
        continuesRunId: input.continuesRunId ?? null,
        createdAt: input.at,
        completedAt: input.at,
        updatedAt: input.at
      })
      .returning()

    if (row === undefined) throw new Error('Failed to insert run')

    return row
  })

const seedAttempt = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId?: string | null
  readonly runId: string
  readonly stepKey: string
  readonly model?: string
  readonly facts?: FactSnapshot
  readonly at: Date
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(stepAttempts).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: input.taskId ?? null,
      runId: input.runId,
      stepKey: input.stepKey,
      sequence: 1,
      required: true,
      attempt: 1,
      status: 'completed',
      choiceRecordJson: input.model === undefined ? null : makeChoiceRecord('reviewer', input.model),
      launchJson:
        input.facts === undefined
          ? null
          : {
              role: 'reviewer',
              agentId: 'reviewer',
              facts: input.facts,
              prompt: 'review',
              outputSchema: {}
            },
      inputManifestJson: { manifestVersion: 1, assembledAt: input.at.toISOString(), entries: [] },
      executionJson: { metadata: {} },
      reviewEvidenceJson: [],
      createdAt: input.at,
      completedAt: input.at,
      updatedAt: input.at
    })
  })

const seedCr = (id: string, workspaceId: string, teamId: string, now: Date) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const repoId = `repo-${createId()}`

    yield* db.insert(repoBindings).values({
      id: repoId,
      workspaceId,
      teamId,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      name: `app-${id}`,
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })

    yield* db.insert(changeRequests).values({
      id,
      workspaceId,
      teamId,
      repoBindingId: repoId,
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      repositoryName: `app-${id}`,
      providerRepositoryId: `repo-ext-${id}`,
      externalId: id,
      url: `https://example.test/pr/${id}`,
      title: `PR ${id}`,
      sourceBranch: `feat/${id}`,
      targetBranch: 'main',
      status: 'open',
      lastObservedAt: now,
      createdByActorType: 'agent',
      createdByActorId: 'agent-1',
      createdAt: now,
      updatedAt: now
    })
  })

contract('KIT-835: finding fate/raised and classifier agreement signals', () => {
  it.live(
    'AC1: finding marked changed then merged_unfixed supersedes only that finding per raising attempt while sibling stays open',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const t0 = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
        const t1 = toDate(Date.parse('2027-01-01T10:05:00.000Z'))
        const t2 = toDate(Date.parse('2027-01-01T10:10:00.000Z'))
        const wsId = `ws-${createId()}`
        const teamId = `tm-${createId()}`
        const crId = `cr-${createId()}`

        yield* seedWorkspaceAndTeam(wsId, teamId, 'ENG', t0)
        yield* seedCr(crId, wsId, teamId, t0)

        const run1 = yield* seedReviewRun({
          id: `run-${createId()}`,
          workspaceId: wsId,
          teamId,
          changeRequestId: crId,
          at: t0
        })

        const attSec = `att-sec-${createId()}`
        const attCor = `att-cor-${createId()}`
        const attQuiet = `att-quiet-${createId()}`

        yield* seedAttempt({
          id: attSec,
          workspaceId: wsId,
          teamId,
          runId: run1.id,
          stepKey: 'seated[security]/review',
          model: 'claude-sonnet-4-5',
          at: t0
        })
        yield* seedAttempt({
          id: attCor,
          workspaceId: wsId,
          teamId,
          runId: run1.id,
          stepKey: 'seated[correctness]/review',
          model: 'gpt-5',
          at: t0
        })
        yield* seedAttempt({
          id: attQuiet,
          workspaceId: wsId,
          teamId,
          runId: run1.id,
          stepKey: 'seated[style]/review',
          model: 'claude-sonnet-4-5',
          at: t0
        })

        // Round 1 raises f:1 (by both security and correctness) and f:2 (by security only). style raises 0.
        yield* db.transaction(tx =>
          indexReviewRunFindingsIn(
            tx,
            run1,
            {
              findings: [
                { id: 'f:1', severity: 'blocker', seats: ['security', 'correctness'] },
                { id: 'f:2', severity: 'minor', seats: ['security'] }
              ]
            },
            t0
          )
        )

        // Verify finding.raised per attempt.
        const raisedRows = yield* db
          .select()
          .from(signals)
          .where(and(eq(signals.workspaceId, wsId), eq(signals.name, 'finding.raised')))

        const raisedByAttempt = new Map(raisedRows.map(r => [r.subjectId, r.valueNumber]))
        expect(raisedByAttempt.get(attSec)).toBe(2)
        expect(raisedByAttempt.get(attCor)).toBe(1)
        expect(raisedByAttempt.get(attQuiet)).toBe(0)

        // Round 2 marks f:1 as changed, f:2 as out_of_scope (so f:2 stays out_of_scope on merge while f:1 becomes merged_unfixed).
        const run2 = yield* seedReviewRun({
          id: `run-${createId()}`,
          workspaceId: wsId,
          teamId,
          changeRequestId: crId,
          continuesRunId: run1.id,
          at: t1
        })

        const attSec2 = `att-sec2-${createId()}`
        yield* seedAttempt({
          id: attSec2,
          workspaceId: wsId,
          teamId,
          runId: run2.id,
          stepKey: 'seated[security]/review',
          model: 'claude-sonnet-4-5',
          at: t1
        })

        yield* db.transaction(tx =>
          indexReviewRunFindingsIn(
            tx,
            run2,
            {
              findings: [{ id: 'f:1', severity: 'blocker', seats: ['security'] }],
              followUps: [{ id: 'f:1', status: 'changed' }],
              outOfScopeFindings: [{ id: 'f:2', severity: 'minor', seats: ['security'] }]
            },
            t1
          )
        )

        // Merge settles open findings (f:1 -> merged_unfixed); out_of_scope (f:2) stays out_of_scope.
        yield* db.transaction(tx =>
          settleChangeRequestFindingsIn(tx, {
            changeRequestId: crId,
            outcome: 'merged',
            source: 'obs-merge-1',
            now: t2
          })
        )

        const allFateRows = yield* db
          .select()
          .from(signals)
          .where(and(eq(signals.workspaceId, wsId), eq(signals.name, 'finding.fate')))

        // Check linear chain for (crId, f:1, attSec): open -> changed -> merged_unfixed
        const keyF1Sec = findingFateSignalKey(crId, 'f:1', attSec)
        const chainF1Sec = allFateRows.filter(r => r.key === keyF1Sec)
        expect(chainF1Sec).toHaveLength(3)
        const rootF1Sec = chainF1Sec.find(r => r.supersedes === null)
        const midF1Sec = chainF1Sec.find(r => r.supersedes === rootF1Sec?.id)
        const headF1Sec = chainF1Sec.find(r => r.supersedes === midF1Sec?.id)
        expect(rootF1Sec?.valueEnum).toBe('open')
        expect(midF1Sec?.valueEnum).toBe('changed')
        expect(headF1Sec?.valueEnum).toBe('merged_unfixed')

        // Check linear chain for (crId, f:1, attCor): open -> changed -> merged_unfixed
        const keyF1Cor = findingFateSignalKey(crId, 'f:1', attCor)
        const chainF1Cor = allFateRows.filter(r => r.key === keyF1Cor)
        expect(chainF1Cor).toHaveLength(3)
        const rootF1Cor = chainF1Cor.find(r => r.supersedes === null)
        const midF1Cor = chainF1Cor.find(r => r.supersedes === rootF1Cor?.id)
        const headF1Cor = chainF1Cor.find(r => r.supersedes === midF1Cor?.id)
        expect(rootF1Cor?.valueEnum).toBe('open')
        expect(midF1Cor?.valueEnum).toBe('changed')
        expect(headF1Cor?.valueEnum).toBe('merged_unfixed')

        // Check sibling finding f:2 on attSec keeps its own chain: open -> out_of_scope (untouched by merge).
        const keyF2Sec = findingFateSignalKey(crId, 'f:2', attSec)
        const chainF2Sec = allFateRows.filter(r => r.key === keyF2Sec)
        expect(chainF2Sec).toHaveLength(2)
        const rootF2Sec = chainF2Sec.find(r => r.supersedes === null)
        const headF2Sec = chainF2Sec.find(r => r.supersedes === rootF2Sec?.id)
        expect(rootF2Sec?.valueEnum).toBe('open')
        expect(headF2Sec?.valueEnum).toBe('out_of_scope')

        // Round 2 raised 0 new findings.
        const round2Raised = yield* db
          .select()
          .from(signals)
          .where(and(eq(signals.workspaceId, wsId), eq(signals.name, 'finding.raised'), eq(signals.subjectId, attSec2)))

        expect(round2Raised[0]?.valueNumber).toBe(0)

        // AC4: signals.query for finding.fate grouped by model counts active fates per model.
        const queried = yield* querySignals(db, {
          workspaceId: wsId,
          since: '2027-01-01T00:00:00.000Z',
          signals: ['finding.fate'],
          by: ['model'],
          reader: undefined
        })

        expect(queried.groups).toEqual([
          {
            key: { model: 'claude-sonnet-4-5' },
            signal: 'finding.fate',
            count: 2,
            unknown: 0,
            counts: { merged_unfixed: 1, out_of_scope: 1 }
          },
          {
            key: { model: 'gpt-5' },
            signal: 'finding.fate',
            count: 1,
            unknown: 0,
            counts: { merged_unfixed: 1 }
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'AC2: correction equal to shadow model result yields true for model stage and false for disagreeing static stage, at snapshot revision and ignoring labels',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const t0 = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
        const t1 = toDate(Date.parse('2027-01-01T10:05:00.000Z'))
        const t2 = toDate(Date.parse('2027-01-01T10:10:00.000Z'))
        const t3 = toDate(Date.parse('2027-01-01T10:15:00.000Z'))
        const wsId = `ws-${createId()}`
        const teamId = `tm-${createId()}`
        const taskId = `task-${createId()}`

        yield* seedWorkspaceAndTeam(wsId, teamId, 'CLS', t0)

        yield* seedTask(db, {
          id: taskId,
          workspaceId: wsId,
          teamId,
          title: 'Build navbar',
          key: 'CLS',
          number: 1,
          labels: ['area:frontend']
        })

        // Revision 1: static predicts `backend` for src/api/**, model is shadow.
        const classifier = yield* createClassifier(
          db,
          { workspaceId: wsId },
          {
            name: 'area',
            description: 'Work area',
            cardinality: 'one',
            tags: [
              { name: 'frontend', description: 'UI work' },
              { name: 'backend', description: 'API work' }
            ],
            stages: [
              { kind: 'human' },
              {
                kind: 'static',
                entries: [
                  {
                    when: { fact: 'work.paths.planned', matchesAny: ['src/api/**'] },
                    tags: ['backend']
                  }
                ]
              },
              {
                kind: 'model',
                mode: 'shadow',
                inputs: ['task.title', 'work.paths']
              }
            ],
            userId: 'user-1',
            now: t0
          }
        )

        // Step Fact snapshot taken while classifier was at revision 1.
        const run = yield* seedReviewRun({
          id: `run-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId,
          at: t0
        })

        yield* seedAttempt({
          id: `att-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId,
          runId: run.id,
          stepKey: 'build',
          facts: {
            'task.type': knownStringFact('feature'),
            'work.paths.planned': knownPathSetFact(['src/api/routes.ts'])
          },
          at: t0
        })

        // Store shadow model result at revision 1 predicting `frontend`.
        const inputHash = 'abc123def456'
        yield* db.insert(runClassifications).values({
          id: `rc-${createId()}`,
          workspaceId: wsId,
          runId: run.id,
          classifierId: classifier.id,
          classifierName: classifier.name,
          classifierRevision: 1,
          inputHash,
          excerpt: 'none',
          mode: 'shadow',
          status: 'tags',
          tagsJson: ['frontend'],
          model: 'claude-haiku-4-5',
          at: t1,
          createdAt: t1,
          updatedAt: t1
        })

        // Update classifier to revision 2 (changes static rule to predict `frontend`) —
        // static stage MUST still evaluate at revision 1 (current when snapshot was taken)!
        yield* updateClassifier(db, { workspaceId: wsId }, 'area', {
          stages: [
            { kind: 'human' },
            {
              kind: 'static',
              entries: [
                {
                  when: { fact: 'work.paths.planned', matchesAny: ['src/api/**'] },
                  tags: ['frontend']
                }
              ]
            },
            {
              kind: 'model',
              mode: 'shadow',
              inputs: ['task.title', 'work.paths']
            }
          ],
          userId: 'user-1',
          now: t1
        })

        // Save correction = ['frontend'].
        const c1 = yield* correctTaskClassifierTags(db, {
          workspaceId: wsId,
          taskId,
          teamId,
          classifierName: 'area',
          tags: ['frontend'],
          by: 'human-1',
          now: t2
        })

        const rowsAfterC1 = yield* db
          .select()
          .from(signals)
          .where(and(eq(signals.workspaceId, wsId), eq(signals.name, 'classifier.agreement')))

        expect(rowsAfterC1).toHaveLength(2)

        const staticRow = rowsAfterC1.find(r => r.key === classifierAgreementSignalKey(classifier.id, 'static'))
        const modelRow = rowsAfterC1.find(r => r.key === classifierAgreementSignalKey(classifier.id, 'model'))

        expect(staticRow?.subjectKind).toBe('task')
        expect(staticRow?.subjectId).toBe(taskId)
        expect(staticRow?.valueBoolean).toBe(false)
        expect(staticRow?.attributionJson).toMatchObject({
          kind: 'classifier.agreement',
          classifierId: classifier.id,
          classifierName: 'area',
          revision: 1,
          stage: 'static'
        })

        expect(modelRow?.subjectKind).toBe('task')
        expect(modelRow?.subjectId).toBe(taskId)
        expect(modelRow?.valueBoolean).toBe(true)
        expect(modelRow?.attributionJson).toMatchObject({
          kind: 'classifier.agreement',
          classifierId: classifier.id,
          classifierName: 'area',
          revision: 1,
          stage: 'model',
          mode: 'shadow',
          model: 'claude-haiku-4-5',
          inputHash
        })

        const q1 = yield* querySignals(db, {
          workspaceId: wsId,
          since: '2027-01-01T00:00:00.000Z',
          signals: ['classifier.agreement'],
          by: ['classifier', 'revision', 'stage', 'mode'],
          reader: undefined
        })

        expect(q1.groups).toEqual([
          {
            key: { classifier: 'area', revision: '1', stage: 'model', mode: 'shadow' },
            signal: 'classifier.agreement',
            count: 1,
            sum: 1,
            mean: 1,
            median: 1,
            p90: 1,
            unknown: 0,
            counts: { true: 1 }
          },
          {
            key: { classifier: 'area', revision: '1', stage: 'static', mode: 'unknown' },
            signal: 'classifier.agreement',
            count: 1,
            sum: 0,
            mean: 0,
            median: 0,
            p90: 0,
            unknown: 0,
            counts: { false: 1 }
          }
        ])

        // Changed correction: c2 flips to ['backend'], superseding both stage signals.
        yield* correctTaskClassifierTags(db, {
          workspaceId: wsId,
          taskId,
          teamId,
          classifierName: 'area',
          tags: ['backend'],
          by: 'human-1',
          now: t3
        })

        const rowsAfterC2 = yield* db
          .select()
          .from(signals)
          .where(and(eq(signals.workspaceId, wsId), eq(signals.name, 'classifier.agreement')))

        expect(rowsAfterC2).toHaveLength(4)
        const c2Static = rowsAfterC2.find(r => r.supersedes === staticRow?.id)
        const c2Model = rowsAfterC2.find(r => r.supersedes === modelRow?.id)
        expect(c2Static?.valueBoolean).toBe(true)
        expect(c2Model?.valueBoolean).toBe(false)
        expect(c1.revision).toBe(1)

        const q2 = yield* querySignals(db, {
          workspaceId: wsId,
          since: '2027-01-01T00:00:00.000Z',
          signals: ['classifier.agreement'],
          by: ['classifier', 'revision', 'stage', 'mode'],
          reader: undefined
        })

        expect(q2.groups).toEqual([
          {
            key: { classifier: 'area', revision: '1', stage: 'model', mode: 'shadow' },
            signal: 'classifier.agreement',
            count: 1,
            sum: 0,
            mean: 0,
            median: 0,
            p90: 0,
            unknown: 0,
            counts: { false: 1 }
          },
          {
            key: { classifier: 'area', revision: '1', stage: 'static', mode: 'unknown' },
            signal: 'classifier.agreement',
            count: 1,
            sum: 1,
            mean: 1,
            median: 1,
            p90: 1,
            unknown: 0,
            counts: { true: 1 }
          }
        ])

        // Invalid grouping: classifier.agreement cannot be grouped by attempt-only dimension `model`.
        const invalidExit = yield* Effect.exit(
          querySignals(db, {
            workspaceId: wsId,
            since: '2027-01-01T00:00:00.000Z',
            signals: ['classifier.agreement'],
            by: ['model'],
            reader: undefined
          })
        )

        expect(Exit.isFailure(invalidExit)).toBe(true)
        const err = Exit.isFailure(invalidExit) ? Cause.findErrorOption(invalidExit.cause) : Option.none()

        expect(
          Option.isSome(err) && err.value instanceof ApplicationError && err.value.code === 'invalid_grouping'
        ).toBe(true)

        // Clearing the correction supersedes active heads cleanly without inflating unknown or no_prediction.
        yield* correctTaskClassifierTags(db, {
          workspaceId: wsId,
          taskId,
          teamId,
          classifierName: 'area',
          tags: null,
          by: 'human-1',
          now: toDate(t3.getTime() + 60_000)
        })

        const qCleared = yield* querySignals(db, {
          workspaceId: wsId,
          since: '2027-01-01T00:00:00.000Z',
          signals: ['classifier.agreement'],
          by: ['classifier', 'revision', 'stage', 'mode'],
          reader: undefined
        })

        expect(qCleared.groups).toEqual([])
      }).pipe(Effect.provide(testLayer))
  )

  it.live('AC3: correction with no saved prediction writes no agreement Signal and counts no_prediction', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const t0 = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
      const t1 = toDate(Date.parse('2027-01-01T10:05:00.000Z'))
      const wsId = `ws-${createId()}`
      const teamId = `tm-${createId()}`
      const taskId = `task-${createId()}`
      const memberId = `usr-member-${createId()}`
      const outsiderId = `usr-outsider-${createId()}`

      yield* seedWorkspaceAndTeam(wsId, teamId, 'NOP', t0, true)
      yield* seedUserInTeam(memberId, teamId, t0)
      yield* db.insert(users).values({
        id: outsiderId,
        name: 'Outsider',
        email: `${outsiderId}@example.test`,
        emailVerified: true,
        createdAt: t0,
        updatedAt: t0
      })

      // Even if a human label matches, labels are never predictions!
      yield* seedTask(db, {
        id: taskId,
        workspaceId: wsId,
        teamId,
        title: 'Fresh task with no predictions',
        key: 'NOP',
        number: 1,
        labels: ['complexity:deep']
      })

      yield* createClassifier(
        db,
        { workspaceId: wsId },
        {
          name: 'complexity',
          description: 'Complexity',
          cardinality: 'one',
          tags: [
            { name: 'trivial', description: 'Easy' },
            { name: 'deep', description: 'Hard' }
          ],
          stages: [
            { kind: 'human' },
            {
              kind: 'static',
              entries: [
                {
                  when: { fact: 'work.paths.planned', matchesAny: ['packages/**'] },
                  tags: ['deep']
                }
              ]
            },
            {
              kind: 'model',
              mode: 'shadow',
              inputs: ['task.title']
            }
          ],
          userId: 'user-1',
          now: t0
        }
      )

      yield* correctTaskClassifierTags(db, {
        workspaceId: wsId,
        taskId,
        teamId,
        classifierName: 'complexity',
        tags: ['deep'],
        by: 'human-1',
        now: t1
      })

      // No agreement Signal rows were written.
      const rows = yield* db
        .select()
        .from(signals)
        .where(and(eq(signals.workspaceId, wsId), eq(signals.name, 'classifier.agreement')))

      expect(rows).toHaveLength(0)

      // Member of private Team sees no_prediction per stage.
      const memberQuery = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['classifier.agreement'],
        by: ['classifier', 'revision', 'stage', 'mode'],
        reader: { person: memberId }
      })

      expect(memberQuery.groups).toEqual([
        {
          key: { classifier: 'complexity', revision: '1', stage: 'model', mode: 'shadow' },
          signal: 'classifier.agreement',
          count: 0,
          unknown: 0,
          counts: { no_prediction: 1 }
        },
        {
          key: { classifier: 'complexity', revision: '1', stage: 'static', mode: 'unknown' },
          signal: 'classifier.agreement',
          count: 0,
          unknown: 0,
          counts: { no_prediction: 1 }
        }
      ])

      // Non-member of private Team sees nothing.
      const outsiderQuery = yield* querySignals(db, {
        workspaceId: wsId,
        since: '2027-01-01T00:00:00.000Z',
        signals: ['classifier.agreement'],
        by: ['classifier', 'revision', 'stage', 'mode'],
        reader: { person: outsiderId }
      })

      expect(outsiderQuery.groups).toEqual([])
    }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'unknown model stage writes no Signal and counts no_prediction while static stage writes its own Signal',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const t0 = toDate(Date.parse('2027-01-01T10:00:00.000Z'))
        const t1 = toDate(Date.parse('2027-01-01T10:05:00.000Z'))
        const wsId = `ws-${createId()}`
        const teamId = `tm-${createId()}`
        const taskId = `task-${createId()}`

        yield* seedWorkspaceAndTeam(wsId, teamId, 'MIX', t0)
        yield* seedTask(db, { id: taskId, workspaceId: wsId, teamId, title: 'Mixed stages', key: 'MIX', number: 1 })

        const classifier = yield* createClassifier(
          db,
          { workspaceId: wsId },
          {
            name: 'area',
            description: 'Area',
            cardinality: 'one',
            tags: [
              { name: 'frontend', description: 'UI' },
              { name: 'backend', description: 'API' }
            ],
            stages: [
              { kind: 'human' },
              {
                kind: 'static',
                entries: [
                  {
                    when: { fact: 'work.paths.planned', matchesAny: ['apps/web/**'] },
                    tags: ['frontend']
                  }
                ]
              },
              { kind: 'model', mode: 'live', inputs: ['task.title'] }
            ],
            userId: 'user-1',
            now: t0
          }
        )

        const run = yield* seedReviewRun({ id: `run-${createId()}`, workspaceId: wsId, teamId, taskId, at: t0 })
        yield* seedAttempt({
          id: `att-${createId()}`,
          workspaceId: wsId,
          teamId,
          taskId,
          runId: run.id,
          stepKey: 'build',
          facts: { 'work.paths.planned': knownPathSetFact(['apps/web/page.vue']) },
          at: t0
        })

        yield* db.insert(runClassifications).values({
          id: `rc-${createId()}`,
          workspaceId: wsId,
          runId: run.id,
          classifierId: classifier.id,
          classifierName: 'area',
          classifierRevision: 1,
          inputHash: 'hash-unsure',
          excerpt: 'none',
          mode: 'live',
          status: 'unknown',
          unknownReason: 'unsure',
          at: t0,
          createdAt: t0,
          updatedAt: t0
        })

        yield* correctTaskClassifierTags(db, {
          workspaceId: wsId,
          taskId,
          teamId,
          classifierName: 'area',
          tags: ['frontend'],
          by: 'human-1',
          now: t1
        })

        const rows = yield* db
          .select()
          .from(signals)
          .where(and(eq(signals.workspaceId, wsId), eq(signals.name, 'classifier.agreement')))

        expect(rows).toHaveLength(1)
        expect(rows[0]?.valueBoolean).toBe(true)
        expect(rows[0]?.attributionJson).toMatchObject({ kind: 'classifier.agreement', stage: 'static' })

        const q = yield* querySignals(db, {
          workspaceId: wsId,
          since: '2027-01-01T00:00:00.000Z',
          signals: ['classifier.agreement'],
          by: ['classifier', 'revision', 'stage', 'mode'],
          reader: undefined
        })

        expect(q.groups).toEqual([
          {
            key: { classifier: 'area', revision: '1', stage: 'model', mode: 'live' },
            signal: 'classifier.agreement',
            count: 0,
            unknown: 0,
            counts: { no_prediction: 1 }
          },
          {
            key: { classifier: 'area', revision: '1', stage: 'static', mode: 'unknown' },
            signal: 'classifier.agreement',
            count: 1,
            sum: 1,
            mean: 1,
            median: 1,
            p90: 1,
            unknown: 0,
            counts: { true: 1 }
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )
})

contract('KIT-835 migration checks', () => {
  const migrationLayer = Layer.suspend(() => {
    const client = databaseBefore('20270101142436_signals_findings_and_classifier_agreement')
    const database = KitmanDbLive.pipe(Layer.provide(client))

    return Layer.mergeAll(database, client, BunServices.layer)
  })

  it.live('adds attribution_json object check and extends signals_name_check', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const migrations = yield* Migrations
      const now = toDate(Date.parse('2027-01-01T10:00:00.000Z'))

      yield* migrations.apply('20270101142436_signals_findings_and_classifier_agreement')

      yield* db.insert(organizations).values({
        id: 'ws-mig',
        name: 'Mig WS',
        slug: 'ws-mig',
        createdAt: now,
        signalsStartedAt: now
      })

      yield* db.insert(signals).values({
        id: 'sig-ok',
        workspaceId: 'ws-mig',
        subjectKind: 'attempt',
        subjectId: 'att-1',
        name: 'finding.fate',
        valueKind: 'enum',
        valueEnum: 'open',
        at: now,
        source: 'run-1',
        key: findingFateSignalKey('cr-1', 'f-1', 'att-1')
      })

      const badAttributionExit = yield* Effect.exit(
        db.execute(
          sql`INSERT INTO signals (id, workspace_id, subject_kind, subject_id, name, value_kind, value_boolean, at, source, key, attribution_json) VALUES ('sig-bad', 'ws-mig', 'task', 'task-1', 'classifier.agreement', 'boolean', true, ${now}, 'classifier.correction', 'k1', '[]'::jsonb)`
        )
      )

      expect(Exit.isFailure(badAttributionExit)).toBe(true)
    }).pipe(Effect.provide(migrationLayer))
  )
})
