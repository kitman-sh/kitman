import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, type ChoiceRecord, type ReviewFindingFate } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  members,
  organizations,
  reviewFindings,
  runs,
  signals,
  stepAttempts,
  teamMembers,
  teams,
  users
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { buildAgentReport, reportAgents } from './agent-report'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'
import { supersedeAttemptTokenSignalsIn, supersedeRefusedAttemptSignalsIn } from './signal-producers'
import { catchUpSignals } from './signals-catch-up'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`agent-report-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const tasks = TasksLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, tasks, BunServices.layer)
})

const seedRunWithTask = (input: {
  readonly workspaceId: string
  readonly teamId: string
  readonly teamKey: string
  readonly taskNumber: number
  readonly loopId: string
  readonly runId: string
  readonly createdAt: Date
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const taskId = `${input.runId}-task`

    yield* seedTask(db, {
      id: taskId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      key: `${input.teamKey}-${input.taskNumber}`,
      number: input.taskNumber,
      title: `Task ${input.taskNumber}`,
      createdAt: input.createdAt
    })

    yield* db.insert(runs).values({
      id: input.runId,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId,
      loopId: input.loopId,
      role: 'review',
      resourceVersion: 1,
      status: 'completed',
      claimable: false,
      resumeRequested: false,
      attempt: 1,
      triggerJson: {
        event: 'manual.requested',
        eventId: `evt-${input.runId}`,
        occurredAt: input.createdAt.toISOString(),
        metadata: {}
      },
      stateJson: { stepStates: [], resultMetadata: {} },
      createdAt: input.createdAt,
      updatedAt: input.createdAt
    })

    return { taskId }
  })

const insertAttempt = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly taskId: string
  readonly runId: string
  readonly stepKey: string
  readonly attempt: number
  readonly status: 'completed' | 'failed' | 'canceled' | 'pending' | 'waiting'
  readonly choiceRecord: ChoiceRecord | null
  readonly ranModel?: string
  readonly tokens?: readonly [number, number, number] | 'unreported'
  readonly failureSummary?: string
  readonly createdAt: Date
  readonly completedAt?: Date
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(stepAttempts).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      taskId: input.taskId,
      runId: input.runId,
      stepKey: input.stepKey,
      sequence: 1,
      required: true,
      attempt: input.attempt,
      status: input.status,
      inputManifestJson: { manifestVersion: 1, assembledAt: input.createdAt.toISOString(), entries: [] },
      executionJson: { metadata: {} },
      outputRejections: 0,
      reviewEvidenceJson: [],
      launchJson: {
        role: 'review',
        agentId: input.choiceRecord?.agent.id ?? 'legacy',
        prompt: 'review',
        outputSchema: { type: 'object' },
        ...(input.ranModel === undefined ? undefined : { ranModel: input.ranModel })
      },
      choiceRecordJson: input.choiceRecord,
      ...(input.tokens === undefined
        ? undefined
        : input.tokens === 'unreported'
          ? { tokensReported: false, inputTokens: null, outputTokens: null, cachedTokens: null }
          : {
              tokensReported: true,
              inputTokens: input.tokens[0],
              outputTokens: input.tokens[1],
              cachedTokens: input.tokens[2]
            }),
      failureSummary: input.failureSummary ?? null,
      createdAt: input.createdAt,
      completedAt: input.completedAt ?? null,
      updatedAt: input.completedAt ?? input.createdAt
    })
  })

const insertFinding = (input: {
  readonly lineage: string
  readonly findingId: string
  readonly workspaceId: string
  readonly reviewRunId: string
  readonly raisedBy: readonly string[]
  readonly fate: ReviewFindingFate
  readonly now: Date
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(reviewFindings).values({
      reviewLineage: input.lineage,
      findingId: input.findingId,
      workspaceId: input.workspaceId,
      reviewRunId: input.reviewRunId,
      raisedBy: [...input.raisedBy],
      seats: ['code-reviewer'],
      severity: 'major',
      blocking: true,
      fate: input.fate,
      fateHistoryJson: [{ fate: input.fate, at: input.now.toISOString(), source: input.reviewRunId }],
      createdAt: input.now,
      updatedAt: input.now
    })
  })

const kitCandidate = (harness: string, model: string, effort: 'low' | 'medium' | 'high' = 'medium') => ({
  harness,
  model,
  effort,
  source: { kind: 'kit_agent' as const, kit: '@kitman-sh/software-engineering', agent: 'reviewer', fields: {} }
})

const seedWorkspace = (suffix: string, options?: { readonly signalsStartedAt?: Date }) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const workspaceId = `ar-ws-${suffix}-${createId()}`
    const publicTeamId = `ar-pub-${suffix}-${createId()}`
    const privateTeamId = `ar-priv-${suffix}-${createId()}`
    const memberId = `ar-mem-${suffix}-${createId()}`
    const outsiderId = `ar-out-${suffix}-${createId()}`

    yield* db.insert(organizations).values({
      id: workspaceId,
      name: 'Report',
      slug: workspaceId,
      createdAt: now,
      ...(options?.signalsStartedAt === undefined ? undefined : { signalsStartedAt: options.signalsStartedAt })
    })
    yield* db.insert(users).values([
      { id: memberId, name: 'Member', email: `${memberId}@example.test` },
      { id: outsiderId, name: 'Outsider', email: `${outsiderId}@example.test` }
    ])
    yield* db.insert(members).values([
      { id: createId(), organizationId: workspaceId, userId: memberId, role: 'member', createdAt: now },
      { id: createId(), organizationId: workspaceId, userId: outsiderId, role: 'member', createdAt: now }
    ])
    yield* seedTeam(db, { workspaceId, teamId: publicTeamId, name: 'Public', key: 'PUB' })
    yield* seedTeam(db, { workspaceId, teamId: privateTeamId, name: 'Private', key: 'PRV' })
    yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, privateTeamId))
    yield* db.insert(teamMembers).values({ id: createId(), teamId: privateTeamId, userId: memberId, createdAt: now })

    return { workspaceId, publicTeamId, privateTeamId, memberId, outsiderId }
  })

contract('agents.report', () => {
  it.live(
    'AC1: attributes fail-on-Sol attempt to Sol, serve-on-Opus attempt to Opus, and Step fallback once to Sol with attemptsToServe 2',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('ac1')
        const t0 = toDate(Date.parse('2026-12-10T10:00:00.000Z'))
        const t1 = toDate(Date.parse('2026-12-10T10:01:00.000Z'))
        const t2 = toDate(Date.parse('2026-12-10T10:02:00.000Z'))
        const t3 = toDate(Date.parse('2026-12-10T10:02:30.000Z'))
        const runId = `run-ac1-${createId()}`

        const { taskId } = yield* seedRunWithTask({
          workspaceId,
          teamId: publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId,
          createdAt: t0
        })

        const candidates = [
          kitCandidate('codex', 'gpt-6.2-sol', 'high'),
          kitCandidate('claude', 'claude-opus-5-5', 'high')
        ]

        // Attempt 1: Sol fails out of quota.
        yield* insertAttempt({
          id: `${runId}-a1`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'review:code',
          attempt: 1,
          status: 'failed',
          choiceRecord: {
            version: 1,
            agent: {
              id: 'code-reviewer',
              kit: '@kitman-sh/software-engineering',
              kitVersion: '1.0.0',
              extendsChain: ['code-reviewer', 'reviewer']
            },
            candidates,
            claim: {
              chosenIndex: 0,
              chosen: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
              skipped: [],
              runnerId: 'r-1',
              claimedAt: t0.toISOString()
            }
          },
          tokens: 'unreported',
          failureSummary:
            'codex with model gpt-6.2-sol is out of quota, so this Runner holds it until 2026-12-10T11:00:00Z',
          createdAt: t0,
          completedAt: t1
        })

        // Attempt 2: Opus serves after Sol skip.
        yield* insertAttempt({
          id: `${runId}-a2`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'review:code',
          attempt: 2,
          status: 'completed',
          choiceRecord: {
            version: 1,
            agent: {
              id: 'code-reviewer',
              kit: '@kitman-sh/software-engineering',
              kitVersion: '1.0.0',
              extendsChain: ['code-reviewer', 'reviewer']
            },
            candidates,
            claim: {
              chosenIndex: 1,
              chosen: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
              skipped: [{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'high', reason: 'out_of_quota' }],
              runnerId: 'r-1',
              claimedAt: t2.toISOString()
            }
          },
          tokens: [1000, 250, 400],
          createdAt: t1,
          completedAt: t3
        })

        const report = yield* reportAgents(db, {
          workspaceId,
          agent: 'reviewer',
          since: '2026-12-01T00:00:00.000Z',
          by: ['model'],
          reader: { person: memberId }
        })

        expect(report.groups).toEqual([
          {
            key: { model: 'claude-opus-5-5' },
            attempts: 1,
            served: 1,
            failed: 0,
            failedByReason: {},
            tokens: { input: 1000, output: 250, cached: 400, reported: 1, unknown: 0 },
            latency: { medianMs: 30_000, p90Ms: 30_000, reported: 1, unknown: 0 },
            reportedModels: [],
            findingFates: {}
          },
          {
            key: { model: 'gpt-6.2-sol' },
            attempts: 1,
            served: 0,
            failed: 1,
            failedByReason: { out_of_quota: 1 },
            tokens: { reported: 0, unknown: 1 },
            latency: { reported: 0, unknown: 1 },
            reportedModels: [],
            findingFates: {}
          }
        ])

        expect(report.steps).toEqual([
          {
            key: { model: 'gpt-6.2-sol' },
            steps: 1,
            servedSteps: 1,
            fallenBackSteps: 1,
            fallbackUnknownSteps: 0,
            fallbackRate: 1,
            attemptsToServe: { median: 2, p90: 2, mean: 2, reported: 1 },
            skipsByReason: { out_of_quota: 1 }
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'AC2: reviewer covers code-reviewer and quality-reviewer via extendsChain, and exact: true selects only reviewer',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('ac2')
        const t0 = toDate(Date.parse('2026-12-12T10:00:00.000Z'))
        const t1 = toDate(Date.parse('2026-12-12T10:00:10.000Z'))
        const runId = `run-ac2-${createId()}`

        const { taskId } = yield* seedRunWithTask({
          workspaceId,
          teamId: publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId,
          createdAt: t0
        })

        for (const [stepKey, agentId, chain] of [
          ['review:base', 'reviewer', ['reviewer']],
          ['review:code', 'code-reviewer', ['code-reviewer', 'reviewer']],
          ['review:quality', 'quality-reviewer', ['quality-reviewer', 'reviewer']],
          ['build:impl', 'implementer', ['implementer']]
        ] as const)
          yield* insertAttempt({
            id: `${runId}-${stepKey}`,
            workspaceId,
            teamId: publicTeamId,
            taskId,
            runId,
            stepKey,
            attempt: 1,
            status: 'completed',
            choiceRecord: {
              version: 1,
              agent: {
                id: agentId,
                kit: '@kitman-sh/software-engineering',
                kitVersion: '1.0.0',
                extendsChain: [...chain]
              },
              candidates: [kitCandidate('claude', 'claude-sonnet-5')],
              claim: {
                chosenIndex: 0,
                chosen: { harness: 'claude', model: 'claude-sonnet-5', effort: 'medium' },
                skipped: [],
                runnerId: 'r-1',
                claimedAt: t0.toISOString()
              }
            },
            tokens: [100, 50, 10],
            createdAt: t0,
            completedAt: t1
          })

        // Legacy attempt with no Choice Record must be ignored.
        yield* insertAttempt({
          id: `${runId}-legacy`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'review:legacy',
          attempt: 1,
          status: 'completed',
          choiceRecord: null,
          tokens: [999, 999, 999],
          createdAt: t0,
          completedAt: t1
        })

        const inherited = yield* reportAgents(db, {
          workspaceId,
          agent: 'reviewer',
          since: '2026-12-01T00:00:00.000Z',
          by: ['agent'],
          reader: { person: memberId }
        })

        expect(inherited.groups.map(g => ({ agent: g.key.agent, attempts: g.attempts }))).toEqual([
          { agent: 'code-reviewer', attempts: 1 },
          { agent: 'quality-reviewer', attempts: 1 },
          { agent: 'reviewer', attempts: 1 }
        ])

        const exactOnly = yield* reportAgents(db, {
          workspaceId,
          agent: 'reviewer',
          exact: true,
          since: '2026-12-01T00:00:00.000Z',
          by: ['agent'],
          reader: { person: memberId }
        })

        expect(exactOnly.groups.map(g => ({ agent: g.key.agent, attempts: g.attempts }))).toEqual([
          { agent: 'reviewer', attempts: 1 }
        ])
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'AC3: excludes unknown tokens from sums, reports differing ranModel, and excludes unknown latency from percentiles',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('ac3')
        const t0 = toDate(Date.parse('2026-12-13T10:00:00.000Z'))
        const runId = `run-ac3-${createId()}`

        const { taskId } = yield* seedRunWithTask({
          workspaceId,
          teamId: publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId,
          createdAt: t0
        })

        // Reported tokens + matching ranModel + latency 10s.
        yield* insertAttempt({
          id: `${runId}-a1`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 's1',
          attempt: 1,
          status: 'completed',
          choiceRecord: {
            version: 1,
            agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
            candidates: [kitCandidate('claude', 'claude-opus-5')],
            claim: {
              chosenIndex: 0,
              chosen: { harness: 'claude', model: 'claude-opus-5', effort: 'medium' },
              skipped: [],
              runnerId: 'r-1',
              claimedAt: t0.toISOString()
            }
          },
          ranModel: 'claude-opus-5',
          tokens: [200, 100, 50],
          createdAt: t0,
          completedAt: toDate(t0.getTime() + 10_000)
        })

        // Unknown tokens + differing ranModel + no Output time (latency unknown).
        yield* insertAttempt({
          id: `${runId}-a2`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 's2',
          attempt: 1,
          status: 'completed',
          choiceRecord: {
            version: 1,
            agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
            candidates: [kitCandidate('claude', 'claude-opus-5')],
            claim: {
              chosenIndex: 0,
              chosen: { harness: 'claude', model: 'claude-opus-5', effort: 'medium' },
              skipped: [],
              runnerId: 'r-1',
              claimedAt: t0.toISOString()
            }
          },
          ranModel: 'claude-opus-5-20261201',
          tokens: 'unreported',
          createdAt: t0
        })

        const report = yield* reportAgents(db, {
          workspaceId,
          since: '2026-12-01T00:00:00.000Z',
          by: ['model'],
          reader: { person: memberId }
        })

        expect(report.groups).toEqual([
          {
            key: { model: 'claude-opus-5' },
            attempts: 2,
            served: 2,
            failed: 0,
            failedByReason: {},
            tokens: { input: 200, output: 100, cached: 50, reported: 1, unknown: 1 },
            latency: { medianMs: 10_000, p90Ms: 10_000, reported: 1, unknown: 1 },
            reportedModels: ['claude-opus-5-20261201'],
            findingFates: {}
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )

  it.live('AC4: counts a finding raised by two attempts in the same model group only once in that group', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('ac4')
      const t0 = toDate(Date.parse('2026-12-14T10:00:00.000Z'))
      const t1 = toDate(Date.parse('2026-12-14T10:00:05.000Z'))
      const runId = `run-ac4-${createId()}`

      const { taskId } = yield* seedRunWithTask({
        workspaceId,
        teamId: publicTeamId,
        teamKey: 'PUB',
        taskNumber: 1,
        loopId: 'review',
        runId,
        createdAt: t0
      })

      for (const [suffix, model] of [
        ['s1', 'claude-sonnet-5'],
        ['s2', 'claude-sonnet-5'],
        ['o1', 'claude-opus-5']
      ] as const)
        yield* insertAttempt({
          id: `${runId}-${suffix}`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: suffix,
          attempt: 1,
          status: 'completed',
          choiceRecord: {
            version: 1,
            agent: { id: 'code-reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['code-reviewer', 'reviewer'] },
            candidates: [kitCandidate('claude', model)],
            claim: {
              chosenIndex: 0,
              chosen: { harness: 'claude', model, effort: 'medium' },
              skipped: [],
              runnerId: 'r-1',
              claimedAt: t0.toISOString()
            }
          },
          tokens: [10, 5, 0],
          createdAt: t0,
          completedAt: t1
        })

      yield* insertFinding({
        lineage: runId,
        findingId: 'f-1',
        workspaceId,
        reviewRunId: runId,
        raisedBy: [`${runId}-s1`, `${runId}-s2`, `${runId}-o1`],
        fate: 'fixed',
        now: t1
      })

      const report = yield* reportAgents(db, {
        workspaceId,
        since: '2026-12-01T00:00:00.000Z',
        by: ['model'],
        reader: { person: memberId }
      })

      const sonnet = report.groups.find(g => g.key.model === 'claude-sonnet-5')
      const opus = report.groups.find(g => g.key.model === 'claude-opus-5')

      expect(sonnet?.findingFates).toEqual({ fixed: 1 })
      expect(opus?.findingFates).toEqual({ fixed: 1 })
    }).pipe(Effect.provide(testLayer))
  )

  it.live('AC5: hides private Team attempts from non-members and refuses a call without since', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const { workspaceId, publicTeamId, privateTeamId, memberId, outsiderId } = yield* seedWorkspace('ac5')
      const t0 = toDate(Date.parse('2026-12-15T10:00:00.000Z'))
      const t1 = toDate(Date.parse('2026-12-15T10:00:05.000Z'))

      const pubRun = yield* seedRunWithTask({
        workspaceId,
        teamId: publicTeamId,
        teamKey: 'PUB',
        taskNumber: 1,
        loopId: 'review',
        runId: `run-pub-${createId()}`,
        createdAt: t0
      })

      const privRun = yield* seedRunWithTask({
        workspaceId,
        teamId: privateTeamId,
        teamKey: 'PRV',
        taskNumber: 1,
        loopId: 'review',
        runId: `run-priv-${createId()}`,
        createdAt: t0
      })

      const pubRunId = pubRun.taskId.replace(/-task$/, '')
      const privRunId = privRun.taskId.replace(/-task$/, '')

      yield* insertAttempt({
        id: `${pubRunId}-a1`,
        workspaceId,
        teamId: publicTeamId,
        taskId: pubRun.taskId,
        runId: pubRunId,
        stepKey: 's1',
        attempt: 1,
        status: 'completed',
        choiceRecord: {
          version: 1,
          agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
          candidates: [kitCandidate('claude', 'public-model')],
          claim: {
            chosenIndex: 0,
            chosen: { harness: 'claude', model: 'public-model', effort: 'medium' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: t0.toISOString()
          }
        },
        tokens: [10, 5, 0],
        createdAt: t0,
        completedAt: t1
      })

      yield* insertAttempt({
        id: `${privRunId}-a1`,
        workspaceId,
        teamId: privateTeamId,
        taskId: privRun.taskId,
        runId: privRunId,
        stepKey: 's1',
        attempt: 1,
        status: 'completed',
        choiceRecord: {
          version: 1,
          agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
          candidates: [kitCandidate('claude', 'secret-model')],
          claim: {
            chosenIndex: 0,
            chosen: { harness: 'claude', model: 'secret-model', effort: 'medium' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: t0.toISOString()
          }
        },
        tokens: [999, 999, 0],
        createdAt: t0,
        completedAt: t1
      })

      const forOutsider = yield* reportAgents(db, {
        workspaceId,
        since: '2026-12-01T00:00:00.000Z',
        by: ['model'],
        reader: { person: outsiderId }
      })

      expect(forOutsider.groups.map(g => g.key.model)).toEqual(['public-model'])
      expect(forOutsider.steps.map(s => s.key.model)).toEqual(['public-model'])

      const forMember = yield* reportAgents(db, {
        workspaceId,
        since: '2026-12-01T00:00:00.000Z',
        by: ['model'],
        reader: { person: memberId }
      })

      expect(forMember.groups.map(g => g.key.model)).toEqual(['public-model', 'secret-model'])

      const missingSince = yield* Effect.flip(
        reportAgents(db, {
          workspaceId,
          since: undefined,
          reader: { person: memberId }
        })
      )

      expect(missingSince).toBeInstanceOf(ApplicationError)
      expect(missingSince).toMatchObject({ code: 'invalid_period' })
    }).pipe(Effect.provide(testLayer))
  )

  it.live('counts attempts by claimedAt (unclaimed by createdAt) and Steps by first attempt createdAt', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('period')
      const beforeSince = toDate(Date.parse('2026-11-30T23:59:00.000Z'))
      const afterSince = toDate(Date.parse('2026-12-01T00:05:00.000Z'))
      const afterUntil = toDate(Date.parse('2026-12-02T00:05:00.000Z'))
      const runId = `run-period-${createId()}`

      const { taskId } = yield* seedRunWithTask({
        workspaceId,
        teamId: publicTeamId,
        teamKey: 'PUB',
        taskNumber: 1,
        loopId: 'review',
        runId,
        createdAt: beforeSince
      })

      // Step created before since, claimed after since: attempt IS in period, Step is NOT.
      yield* insertAttempt({
        id: `${runId}-s1-a1`,
        workspaceId,
        teamId: publicTeamId,
        taskId,
        runId,
        stepKey: 'early-step',
        attempt: 1,
        status: 'completed',
        choiceRecord: {
          version: 1,
          agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
          candidates: [kitCandidate('claude', 'early-step-model')],
          claim: {
            chosenIndex: 0,
            chosen: { harness: 'claude', model: 'early-step-model', effort: 'medium' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: afterSince.toISOString()
          }
        },
        tokens: [50, 20, 0],
        createdAt: beforeSince,
        completedAt: toDate(afterSince.getTime() + 2000)
      })

      // Unclaimed attempt created in window: counts by createdAt with unknown harness/model/effort.
      yield* insertAttempt({
        id: `${runId}-s2-a1`,
        workspaceId,
        teamId: publicTeamId,
        taskId,
        runId,
        stepKey: 'unclaimed-step',
        attempt: 1,
        status: 'waiting',
        choiceRecord: {
          version: 1,
          agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
          candidates: [kitCandidate('claude', 'waiting-model')]
        },
        createdAt: afterSince
      })

      // Step created in window whose attempt 2 served after until: Step counts as fallen back with 2 attempts; attempt 2 excluded from attempt groups.
      yield* insertAttempt({
        id: `${runId}-s3-a1`,
        workspaceId,
        teamId: publicTeamId,
        taskId,
        runId,
        stepKey: 'straddle-step',
        attempt: 1,
        status: 'failed',
        choiceRecord: {
          version: 1,
          agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
          candidates: [kitCandidate('codex', 'sol'), kitCandidate('claude', 'opus')],
          claim: {
            chosenIndex: 0,
            chosen: { harness: 'codex', model: 'sol', effort: 'medium' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: afterSince.toISOString()
          }
        },
        failureSummary: 'rate_limited',
        createdAt: afterSince
      })

      yield* insertAttempt({
        id: `${runId}-s3-a2`,
        workspaceId,
        teamId: publicTeamId,
        taskId,
        runId,
        stepKey: 'straddle-step',
        attempt: 2,
        status: 'completed',
        choiceRecord: {
          version: 1,
          agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
          candidates: [kitCandidate('codex', 'sol'), kitCandidate('claude', 'opus')],
          claim: {
            chosenIndex: 1,
            chosen: { harness: 'claude', model: 'opus', effort: 'medium' },
            skipped: [{ harness: 'codex', model: 'sol', reason: 'rate_limited' }],
            runnerId: 'r-1',
            claimedAt: afterUntil.toISOString()
          }
        },
        tokens: [100, 50, 0],
        createdAt: afterUntil,
        completedAt: toDate(afterUntil.getTime() + 1000)
      })

      const report = yield* reportAgents(db, {
        workspaceId,
        since: '2026-12-01T00:00:00.000Z',
        until: '2026-12-01T23:59:59.000Z',
        by: ['model'],
        reader: { person: memberId }
      })

      expect(report.groups.map(g => g.key.model)).toEqual(['early-step-model', 'sol', 'unknown'])
      expect(
        report.steps.map(s => ({
          model: s.key.model,
          steps: s.steps,
          fallbackRate: s.fallbackRate,
          ats: s.attemptsToServe.median
        }))
      ).toEqual([
        { model: 'sol', steps: 1, fallbackRate: 1, ats: 2 },
        { model: 'waiting-model', steps: 1, fallbackRate: undefined, ats: undefined }
      ])
    }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'skips malformed choice_record_json safely, reports all-failed Steps, and counts retry without fallback as not fallen back',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('edges')
        const t0 = toDate(Date.parse('2026-12-16T10:00:00.000Z'))
        const t1 = toDate(Date.parse('2026-12-16T10:01:00.000Z'))
        const t2 = toDate(Date.parse('2026-12-16T10:02:00.000Z'))
        const runId = `run-edges-${createId()}`

        const { taskId } = yield* seedRunWithTask({
          workspaceId,
          teamId: publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId,
          createdAt: t0
        })

        // Malformed Choice Record whose claimedAt matches the ISO prefix regex but fails timestamptz parsing.
        yield* db.insert(stepAttempts).values({
          id: `${runId}-malformed`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'malformed-step',
          sequence: 1,
          required: true,
          attempt: 1,
          status: 'completed',
          inputManifestJson: { manifestVersion: 1, assembledAt: t0.toISOString(), entries: [] },
          executionJson: { metadata: {} },
          outputRejections: 0,
          reviewEvidenceJson: [],
          launchJson: {
            role: 'review',
            agentId: 'reviewer',
            prompt: 'review',
            outputSchema: { type: 'object' }
          },
          choiceRecordJson: sql`'{"claim":{"claimedAt":"2026-99-99Tbad"}}'::jsonb`,
          tokensReported: true,
          inputTokens: 1000,
          outputTokens: 1000,
          cachedTokens: 0,
          createdAt: t0,
          completedAt: t1,
          updatedAt: t1
        })

        // All-failed Step: two failed attempts on the same candidate.
        for (const [attempt, at] of [
          [1, t0],
          [2, t1]
        ] as const)
          yield* insertAttempt({
            id: `${runId}-failed-${attempt}`,
            workspaceId,
            teamId: publicTeamId,
            taskId,
            runId,
            stepKey: 'all-failed-step',
            attempt,
            status: 'failed',
            choiceRecord: {
              version: 1,
              agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
              candidates: [kitCandidate('codex', 'failed-model')],
              claim: {
                chosenIndex: 0,
                chosen: { harness: 'codex', model: 'failed-model', effort: 'medium' },
                skipped: [],
                runnerId: 'r-1',
                claimedAt: at.toISOString()
              }
            },
            failureSummary: 'harness_error',
            createdAt: at,
            completedAt: toDate(at.getTime() + 5000)
          })

        // Retry without fallback: attempt 1 fails, attempt 2 succeeds with chosenIndex: 0.
        yield* insertAttempt({
          id: `${runId}-retry-1`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'retry-step',
          attempt: 1,
          status: 'failed',
          choiceRecord: {
            version: 1,
            agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
            candidates: [kitCandidate('claude', 'retry-model'), kitCandidate('codex', 'backup-model')],
            claim: {
              chosenIndex: 0,
              chosen: { harness: 'claude', model: 'retry-model', effort: 'medium' },
              skipped: [],
              runnerId: 'r-1',
              claimedAt: t0.toISOString()
            }
          },
          failureSummary: 'rate_limited',
          createdAt: t0,
          completedAt: t1
        })

        yield* insertAttempt({
          id: `${runId}-retry-2`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'retry-step',
          attempt: 2,
          status: 'completed',
          choiceRecord: {
            version: 1,
            agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
            candidates: [kitCandidate('claude', 'retry-model'), kitCandidate('codex', 'backup-model')],
            claim: {
              chosenIndex: 0,
              chosen: { harness: 'claude', model: 'retry-model', effort: 'medium' },
              skipped: [],
              runnerId: 'r-1',
              claimedAt: t1.toISOString()
            }
          },
          tokens: [100, 40, 10],
          createdAt: t1,
          completedAt: t2
        })

        const report = yield* reportAgents(db, {
          workspaceId,
          since: '2026-12-01T00:00:00.000Z',
          by: ['model'],
          reader: { person: memberId }
        })

        expect(
          report.groups.map(g => ({ model: g.key.model, attempts: g.attempts, served: g.served, failed: g.failed }))
        ).toEqual([
          { model: 'failed-model', attempts: 2, served: 0, failed: 2 },
          { model: 'retry-model', attempts: 2, served: 1, failed: 1 }
        ])

        expect(report.steps).toEqual([
          {
            key: { model: 'failed-model' },
            steps: 1,
            servedSteps: 0,
            fallenBackSteps: 0,
            fallbackUnknownSteps: 0,
            attemptsToServe: { reported: 0 },
            skipsByReason: {}
          },
          {
            key: { model: 'retry-model' },
            steps: 1,
            servedSteps: 1,
            fallenBackSteps: 0,
            fallbackUnknownSteps: 0,
            fallbackRate: 0,
            attemptsToServe: { median: 2, p90: 2, mean: 2, reported: 1 },
            skipsByReason: {}
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'KIT-834 AC1: returns the exact same numbers as S0 across pre- and post-signals_started_at attempts and Steps',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const stamp = toDate(Date.parse('2026-12-20T12:00:00.000Z'))
        const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('kit834-ac1', { signalsStartedAt: stamp })
        const runId = `run-kit834-ac1-${createId()}`
        const since = toDate(Date.parse('2026-12-20T00:00:00.000Z'))
        const until = toDate(Date.parse('2026-12-20T23:59:59.000Z'))

        const { taskId } = yield* seedRunWithTask({
          workspaceId,
          teamId: publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId,
          createdAt: since
        })

        const agentRef = {
          id: 'code-reviewer',
          kit: '@kitman-sh/software-engineering',
          kitVersion: '1.0.0',
          extendsChain: ['code-reviewer', 'reviewer']
        }

        const makeRecord = (
          candidates: readonly ReturnType<typeof kitCandidate>[],
          claim?: ChoiceRecord['claim']
        ): ChoiceRecord => ({
          version: 1,
          agent: agentRef,
          candidates: [...candidates],
          ...(claim === undefined ? undefined : { claim })
        })

        const at = (offsetMs: number) => toDate(stamp.getTime() + offsetMs)
        const sol = kitCandidate('codex', 'gpt-6.2-sol', 'high')
        const opus = kitCandidate('claude', 'claude-opus-5-5', 'high')
        const sonnet = kitCandidate('claude', 'claude-sonnet-5', 'medium')

        // 1. Pre-stamp fallback Step: a1 fails out_of_quota, a2 serves on Opus.
        yield* insertAttempt({
          id: `${runId}-pre-fb-a1`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'pre:fallback',
          attempt: 1,
          status: 'failed',
          choiceRecord: makeRecord([sol, opus], {
            chosenIndex: 0,
            chosen: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: at(-60_000).toISOString()
          }),
          tokens: 'unreported',
          failureSummary: 'codex with model gpt-6.2-sol is out of quota',
          createdAt: at(-60_000),
          completedAt: at(-50_000)
        })
        yield* insertAttempt({
          id: `${runId}-pre-fb-a2`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'pre:fallback',
          attempt: 2,
          status: 'completed',
          choiceRecord: makeRecord([sol, opus], {
            chosenIndex: 1,
            chosen: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
            skipped: [{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'high', reason: 'out_of_quota' }],
            runnerId: 'r-1',
            claimedAt: at(-45_000).toISOString()
          }),
          tokens: [1000, 200, 300],
          createdAt: at(-50_000),
          completedAt: at(-30_000)
        })

        // 2. Step straddling signals_started_at: a1 pre-stamp (failed), a2 post-stamp (completed).
        yield* insertAttempt({
          id: `${runId}-straddle-a1`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'straddle:step',
          attempt: 1,
          status: 'failed',
          choiceRecord: makeRecord([sol, sonnet], {
            chosenIndex: 0,
            chosen: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: at(-20_000).toISOString()
          }),
          tokens: [50, 10, 0],
          failureSummary: 'rate_limited',
          createdAt: at(-20_000),
          completedAt: at(-10_000)
        })
        yield* insertAttempt({
          id: `${runId}-straddle-a2`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'straddle:step',
          attempt: 2,
          status: 'completed',
          choiceRecord: makeRecord([sol, sonnet], {
            chosenIndex: 1,
            chosen: { harness: 'claude', model: 'claude-sonnet-5', effort: 'medium' },
            skipped: [{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'high', reason: 'rate_limited' }],
            runnerId: 'r-1',
            claimedAt: at(10_000).toISOString()
          }),
          tokens: [400, 100, 50],
          createdAt: at(5_000),
          completedAt: at(25_000)
        })

        // 3. Exact boundary attempt: claimed AT signals_started_at (must be Signal half).
        yield* insertAttempt({
          id: `${runId}-exact-stamp`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'post:exact',
          attempt: 1,
          status: 'completed',
          choiceRecord: makeRecord([opus], {
            chosenIndex: 0,
            chosen: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: stamp.toISOString()
          }),
          ranModel: 'claude-opus-5-5-snapshot',
          tokens: [500, 150, 100],
          createdAt: stamp,
          completedAt: at(12_000)
        })

        // 4. Post-stamp fallback Step with unreported tokens, unknown failure reason, and canceled attempt.
        yield* insertAttempt({
          id: `${runId}-post-fb-a1`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'post:fallback',
          attempt: 1,
          status: 'failed',
          choiceRecord: makeRecord([sol, opus], {
            chosenIndex: 0,
            chosen: { harness: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: at(30_000).toISOString()
          }),
          tokens: 'unreported',
          createdAt: at(30_000),
          completedAt: at(35_000)
        })
        yield* insertAttempt({
          id: `${runId}-post-fb-a2`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'post:fallback',
          attempt: 2,
          status: 'completed',
          choiceRecord: makeRecord([sol, opus], {
            chosenIndex: 1,
            chosen: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
            skipped: [{ harness: 'codex', model: 'gpt-6.2-sol', effort: 'high', reason: 'rate_limited' }],
            runnerId: 'r-1',
            claimedAt: at(40_000).toISOString()
          }),
          tokens: [0, 0, 0],
          createdAt: at(35_000),
          completedAt: at(40_000)
        })

        // 5. Post-stamp canceled attempt and unclaimed waiting attempt.
        yield* insertAttempt({
          id: `${runId}-post-canceled`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'post:canceled',
          attempt: 1,
          status: 'canceled',
          choiceRecord: makeRecord([sonnet], {
            chosenIndex: 0,
            chosen: { harness: 'claude', model: 'claude-sonnet-5', effort: 'medium' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: at(50_000).toISOString()
          }),
          tokens: [10, 5, 0],
          createdAt: at(50_000),
          completedAt: at(55_000)
        })
        yield* insertAttempt({
          id: `${runId}-post-waiting`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'post:waiting',
          attempt: 1,
          status: 'waiting',
          choiceRecord: makeRecord([sonnet]),
          createdAt: at(60_000)
        })

        // 6. Post-stamp attempt claimed inside [since, until] and completed AFTER until.
        yield* insertAttempt({
          id: `${runId}-post-after-until`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'post:after-until',
          attempt: 1,
          status: 'completed',
          choiceRecord: makeRecord([sonnet], {
            chosenIndex: 0,
            chosen: { harness: 'claude', model: 'claude-sonnet-5', effort: 'medium' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: toDate(until.getTime() - 10_000).toISOString()
          }),
          tokens: [250, 75, 25],
          createdAt: toDate(until.getTime() - 10_000),
          completedAt: toDate(until.getTime() + 60_000)
        })

        yield* insertFinding({
          lineage: runId,
          findingId: 'f-cross',
          workspaceId,
          reviewRunId: runId,
          raisedBy: [`${runId}-pre-fb-a2`, `${runId}-exact-stamp`, `${runId}-straddle-a2`],
          fate: 'fixed',
          now: at(40_000)
        })

        yield* catchUpSignals(db)

        // Confirm catch-up emitted Signals for the post-stamp attempts and Steps.
        const emitted = yield* db
          .select({ subjectKind: signals.subjectKind, subjectId: signals.subjectId })
          .from(signals)
          .where(eq(signals.workspaceId, workspaceId))

        expect(emitted.some(row => row.subjectKind === 'attempt' && row.subjectId === `${runId}-exact-stamp`)).toBe(
          true
        )
        expect(emitted.some(row => row.subjectKind === 'step' && row.subjectId === `${runId}:post:fallback`)).toBe(true)
        expect(emitted.some(row => row.subjectKind === 'attempt' && row.subjectId === `${runId}-pre-fb-a1`)).toBe(false)

        const rawAttempts = yield* db
          .select({
            id: stepAttempts.id,
            runId: stepAttempts.runId,
            stepKey: stepAttempts.stepKey,
            attempt: stepAttempts.attempt,
            status: stepAttempts.status,
            choiceRecordJson: stepAttempts.choiceRecordJson,
            ranModel: sql<string | null>`${stepAttempts.launchJson}->>'ranModel'`,
            tokensReported: stepAttempts.tokensReported,
            inputTokens: stepAttempts.inputTokens,
            outputTokens: stepAttempts.outputTokens,
            cachedTokens: stepAttempts.cachedTokens,
            failureSummary: stepAttempts.failureSummary,
            createdAt: stepAttempts.createdAt,
            completedAt: stepAttempts.completedAt
          })
          .from(stepAttempts)
          .where(eq(stepAttempts.workspaceId, workspaceId))

        const rawFindings = yield* db
          .select({ raisedBy: reviewFindings.raisedBy, fate: reviewFindings.fate })
          .from(reviewFindings)
          .where(eq(reviewFindings.workspaceId, workspaceId))

        for (const by of [['model'], ['agent', 'harness', 'model', 'effort']] as const) {
          const actual = yield* reportAgents(db, {
            workspaceId,
            since: since.toISOString(),
            until: until.toISOString(),
            by,
            reader: { person: memberId }
          })

          const expectedS0 = buildAgentReport({
            since,
            until,
            by,
            attempts: rawAttempts,
            findings: rawFindings
          })

          expect(actual).toEqual(expectedS0)
        }
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'KIT-834 AC2: counts an attempt claimed just before signals_started_at and completed after it exactly once',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const stamp = toDate(Date.parse('2026-12-21T12:00:00.000Z'))
        const { workspaceId, publicTeamId, memberId } = yield* seedWorkspace('kit834-ac2', { signalsStartedAt: stamp })
        const runId = `run-kit834-ac2-${createId()}`
        const claimedAt = toDate(stamp.getTime() - 1)
        const completedAt = toDate(stamp.getTime() + 5_000)

        const { taskId } = yield* seedRunWithTask({
          workspaceId,
          teamId: publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId,
          createdAt: claimedAt
        })

        yield* insertAttempt({
          id: `${runId}-straddle`,
          workspaceId,
          teamId: publicTeamId,
          taskId,
          runId,
          stepKey: 'review:code',
          attempt: 1,
          status: 'completed',
          choiceRecord: {
            version: 1,
            agent: { id: 'code-reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['code-reviewer', 'reviewer'] },
            candidates: [kitCandidate('claude', 'claude-opus-5-5', 'high')],
            claim: {
              chosenIndex: 0,
              chosen: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' },
              skipped: [],
              runnerId: 'r-1',
              claimedAt: claimedAt.toISOString()
            }
          },
          tokens: [300, 120, 60],
          createdAt: claimedAt,
          completedAt
        })

        yield* catchUpSignals(db)

        // Confirm catch-up DID emit Signals (since completedAt >= signals_started_at).
        const attemptSignals = yield* db
          .select({ name: signals.name })
          .from(signals)
          .where(
            and(
              eq(signals.workspaceId, workspaceId),
              eq(signals.subjectKind, 'attempt'),
              eq(signals.subjectId, `${runId}-straddle`)
            )
          )

        expect(attemptSignals.length).toBeGreaterThan(0)

        const report = yield* reportAgents(db, {
          workspaceId,
          since: toDate(stamp.getTime() - 60_000).toISOString(),
          until: toDate(stamp.getTime() + 60_000).toISOString(),
          by: ['model'],
          reader: { person: memberId }
        })

        expect(report.groups).toEqual([
          {
            key: { model: 'claude-opus-5-5' },
            attempts: 1,
            served: 1,
            failed: 0,
            failedByReason: {},
            tokens: { input: 300, output: 120, cached: 60, reported: 1, unknown: 0 },
            latency: { medianMs: 5_001, p90Ms: 5_001, reported: 1, unknown: 0 },
            reportedModels: [],
            findingFates: {}
          }
        ])
        expect(report.steps).toEqual([
          {
            key: { model: 'claude-opus-5-5' },
            steps: 1,
            servedSteps: 1,
            fallenBackSteps: 0,
            fallbackUnknownSteps: 0,
            fallbackRate: 0,
            attemptsToServe: { median: 1, p90: 1, mean: 1, reported: 1 },
            skipsByReason: {}
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'reads unsuperseded Signals after signals_started_at, respects missing Signals, and isolates Workspace cutovers',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const stampA = toDate(Date.parse('2026-12-22T12:00:00.000Z'))
        const stampB = toDate(Date.parse('2026-12-22T14:00:00.000Z'))
        const wsA = yield* seedWorkspace('kit834-sup-a', { signalsStartedAt: stampA })
        const wsB = yield* seedWorkspace('kit834-sup-b', { signalsStartedAt: stampB })
        const runA = `run-kit834-sup-a-${createId()}`
        const runB = `run-kit834-sup-b-${createId()}`
        const tA = toDate(stampA.getTime() + 10_000)
        const tB = toDate(stampA.getTime() + 10_000)

        const { taskId: taskA } = yield* seedRunWithTask({
          workspaceId: wsA.workspaceId,
          teamId: wsA.publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId: runA,
          createdAt: tA
        })

        const { taskId: taskB } = yield* seedRunWithTask({
          workspaceId: wsB.workspaceId,
          teamId: wsB.publicTeamId,
          teamKey: 'PUB',
          taskNumber: 1,
          loopId: 'review',
          runId: runB,
          createdAt: tB
        })

        const makeRecord = (model: string, claimedAt: Date): ChoiceRecord => ({
          version: 1,
          agent: { id: 'reviewer', kit: 'k', kitVersion: '1.0.0', extendsChain: ['reviewer'] },
          candidates: [kitCandidate('claude', model, 'medium')],
          claim: {
            chosenIndex: 0,
            chosen: { harness: 'claude', model, effort: 'medium' },
            skipped: [],
            runnerId: 'r-1',
            claimedAt: claimedAt.toISOString()
          }
        })

        // Workspace A: attempt 1 has superseded token Signals; attempt 2 has refused output Signals; attempt 3 has NO Signals.
        yield* insertAttempt({
          id: `${runA}-tokens`,
          workspaceId: wsA.workspaceId,
          teamId: wsA.publicTeamId,
          taskId: taskA,
          runId: runA,
          stepKey: 's-tokens',
          attempt: 1,
          status: 'completed',
          choiceRecord: makeRecord('tokens-model', tA),
          tokens: [10, 20, 30],
          createdAt: tA,
          completedAt: toDate(tA.getTime() + 4_000)
        })
        yield* insertAttempt({
          id: `${runA}-refused`,
          workspaceId: wsA.workspaceId,
          teamId: wsA.publicTeamId,
          taskId: taskA,
          runId: runA,
          stepKey: 's-refused',
          attempt: 1,
          status: 'completed',
          choiceRecord: makeRecord('refused-model', tA),
          tokens: [100, 50, 0],
          createdAt: tA,
          completedAt: toDate(tA.getTime() + 3_000)
        })

        // Workspace B: same timestamp as Workspace A, but BEFORE wsB.signalsStartedAt (Choice Record half).
        yield* insertAttempt({
          id: `${runB}-pre`,
          workspaceId: wsB.workspaceId,
          teamId: wsB.publicTeamId,
          taskId: taskB,
          runId: runB,
          stepKey: 's-pre',
          attempt: 1,
          status: 'completed',
          choiceRecord: makeRecord('wsb-model', tB),
          tokens: [77, 33, 11],
          createdAt: tB,
          completedAt: toDate(tB.getTime() + 2_000)
        })

        yield* catchUpSignals(db)

        // Supersede wsA token Signals with new numbers (must win over step_attempts columns 10/20/30).
        yield* supersedeAttemptTokenSignalsIn(
          db,
          {
            id: `${runA}-tokens`,
            workspaceId: wsA.workspaceId,
            teamId: wsA.publicTeamId,
            tokensReported: true,
            inputTokens: 111,
            outputTokens: 222,
            cachedTokens: 333,
            completedAt: toDate(tA.getTime() + 4_000)
          },
          toDate(tA.getTime() + 8_000)
        )

        // Flip wsA refused attempt to failed via Signals only (step_attempts row stays 'completed').
        yield* db
          .update(stepAttempts)
          .set({ status: 'failed', failureSummary: 'Output rejected' })
          .where(eq(stepAttempts.id, `${runA}-refused`))
        yield* supersedeRefusedAttemptSignalsIn(
          db,
          {
            id: `${runA}-refused`,
            workspaceId: wsA.workspaceId,
            teamId: wsA.publicTeamId,
            runId: runA,
            stepKey: 's-refused',
            failureSummary: 'Output rejected'
          },
          toDate(tA.getTime() + 9_000)
        )
        // Restore step_attempts row status to 'completed' to prove reportAgents reads Signals, not step_attempts.status.
        yield* db
          .update(stepAttempts)
          .set({ status: 'completed' })
          .where(eq(stepAttempts.id, `${runA}-refused`))

        // Insert a post-stamp completed attempt AFTER catch-up with NO Signals at all.
        yield* insertAttempt({
          id: `${runA}-no-sig`,
          workspaceId: wsA.workspaceId,
          teamId: wsA.publicTeamId,
          taskId: taskA,
          runId: runA,
          stepKey: 's-no-sig',
          attempt: 1,
          status: 'completed',
          choiceRecord: makeRecord('missing-signal-model', tA),
          tokens: [999, 999, 999],
          createdAt: tA,
          completedAt: toDate(tA.getTime() + 1_000)
        })

        const reportA = yield* reportAgents(db, {
          workspaceId: wsA.workspaceId,
          since: toDate(stampA.getTime() - 60_000).toISOString(),
          until: toDate(stampA.getTime() + 60_000).toISOString(),
          by: ['model'],
          reader: { person: wsA.memberId }
        })

        expect(reportA.groups).toEqual([
          {
            key: { model: 'missing-signal-model' },
            attempts: 1,
            served: 0,
            failed: 0,
            failedByReason: {},
            tokens: { reported: 0, unknown: 1 },
            latency: { reported: 0, unknown: 1 },
            reportedModels: [],
            findingFates: {}
          },
          {
            key: { model: 'refused-model' },
            attempts: 1,
            served: 0,
            failed: 1,
            failedByReason: { other: 1 },
            tokens: { input: 100, output: 50, cached: 0, reported: 1, unknown: 0 },
            latency: { reported: 0, unknown: 1 },
            reportedModels: [],
            findingFates: {}
          },
          {
            key: { model: 'tokens-model' },
            attempts: 1,
            served: 1,
            failed: 0,
            failedByReason: {},
            tokens: { input: 111, output: 222, cached: 333, reported: 1, unknown: 0 },
            latency: { medianMs: 4_000, p90Ms: 4_000, reported: 1, unknown: 0 },
            reportedModels: [],
            findingFates: {}
          }
        ])

        expect(reportA.steps).toEqual([
          {
            key: { model: 'missing-signal-model' },
            steps: 1,
            servedSteps: 0,
            fallenBackSteps: 0,
            fallbackUnknownSteps: 0,
            attemptsToServe: { reported: 0 },
            skipsByReason: {}
          },
          {
            key: { model: 'refused-model' },
            steps: 1,
            servedSteps: 0,
            fallenBackSteps: 0,
            fallbackUnknownSteps: 0,
            attemptsToServe: { reported: 0 },
            skipsByReason: {}
          },
          {
            key: { model: 'tokens-model' },
            steps: 1,
            servedSteps: 1,
            fallenBackSteps: 0,
            fallbackUnknownSteps: 0,
            fallbackRate: 0,
            attemptsToServe: { median: 1, p90: 1, mean: 1, reported: 1 },
            skipsByReason: {}
          }
        ])

        // Workspace B still uses Choice Record half (no Signals for wsB).
        const wsBSignals = yield* db
          .select({ id: signals.id })
          .from(signals)
          .where(eq(signals.workspaceId, wsB.workspaceId))

        expect(wsBSignals).toEqual([])

        const reportB = yield* reportAgents(db, {
          workspaceId: wsB.workspaceId,
          since: toDate(stampA.getTime() - 60_000).toISOString(),
          until: toDate(stampA.getTime() + 60_000).toISOString(),
          by: ['model'],
          reader: { person: wsB.memberId }
        })

        expect(reportB.groups).toEqual([
          {
            key: { model: 'wsb-model' },
            attempts: 1,
            served: 1,
            failed: 0,
            failedByReason: {},
            tokens: { input: 77, output: 33, cached: 11, reported: 1, unknown: 0 },
            latency: { medianMs: 2_000, p90Ms: 2_000, reported: 1, unknown: 0 },
            reportedModels: [],
            findingFates: {}
          }
        ])
      }).pipe(Effect.provide(testLayer))
  )
})
