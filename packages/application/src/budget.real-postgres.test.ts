import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, resolveAgentRules, type AgentRule, type ChoiceRecord, type ModelProfile } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { organizations, runs, signals, stepAttempts, teams, users } from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { budgetHistory, deleteBudget, listBudgets, setBudget, showBudget } from './budget'
import { KitmanDb, KitmanDbLive } from './db'
import { stepFacts } from './facts'
import { buildChoiceRecord } from './program-run/choice-record'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`budgets-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, BunServices.layer)
})

const choiceRecordFor = (agentId: string, extendsChain: readonly string[] = [agentId]): ChoiceRecord => ({
  version: 1,
  agent: {
    id: agentId,
    kit: 'core',
    kitVersion: '1.0.0',
    extendsChain: [...extendsChain]
  },
  candidates: [
    { harness: 'claude', model: 'opus', source: { kind: 'kit_agent', kit: 'core', agent: agentId, fields: {} } }
  ],
  claim: {
    chosenIndex: 0,
    chosen: { harness: 'claude', model: 'opus' },
    skipped: [],
    runnerId: 'runner-1',
    claimedAt: '2027-01-02T10:00:00.000Z'
  }
})

const seedWorkspace = (prefix: string, now: Date) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const workspaceId = `${prefix}-ws`
    const openTeamId = `${prefix}-team-open`
    const otherTeamId = `${prefix}-team-other`
    const privateTeamId = `${prefix}-team-priv`
    const userId = `${prefix}-user`

    yield* db.insert(organizations).values({
      id: workspaceId,
      name: `WS ${prefix}`,
      slug: workspaceId,
      createdAt: now,
      signalsStartedAt: toDate(now.getTime() - 86_400_000 * 60)
    })

    yield* db.insert(users).values({
      id: userId,
      name: 'Budget Tester',
      email: `${userId}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now
    })

    yield* db.insert(teams).values([
      { id: openTeamId, name: 'open', organizationId: workspaceId, visibility: 'workspace', createdAt: now },
      { id: otherTeamId, name: 'other', organizationId: workspaceId, visibility: 'workspace', createdAt: now },
      { id: privateTeamId, name: 'secret', organizationId: workspaceId, visibility: 'private', createdAt: now }
    ])

    return { workspaceId, openTeamId, otherTeamId, privateTeamId, userId }
  })

const seedRun = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly loopId?: string
  readonly now: Date
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(runs).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      loopId: input.loopId ?? 'build',
      resourceVersion: 1,
      status: 'completed',
      claimable: false,
      resumeRequested: false,
      attempt: 1,
      triggerJson: {
        event: 'manual.requested',
        eventId: `evt-${input.id}`,
        occurredAt: input.now.toISOString(),
        metadata: {}
      },
      stateJson: { stepStates: [], resultMetadata: {} },
      inputJson: null,
      outputJson: null,
      createdAt: input.now,
      updatedAt: input.now,
      completedAt: input.now
    })
  })

const seedAttempt = (input: {
  readonly id: string
  readonly workspaceId: string
  readonly teamId: string
  readonly runId: string
  readonly at: Date
  readonly status?: 'completed' | 'failed' | 'canceled' | 'running'
  readonly agentId?: string
  readonly extendsChain?: readonly string[]
  readonly price?: number | 'unknown' | 'missing'
  readonly signalKey?: string
  readonly supersedeWith?: number | 'unknown'
}) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    yield* db.insert(stepAttempts).values({
      id: input.id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: input.runId,
      stepKey: `step-${input.id}`,
      sequence: 0,
      required: true,
      attempt: 1,
      status: input.status ?? 'completed',
      inputManifestJson: { manifestVersion: 1, assembledAt: input.at.toISOString(), entries: [] },
      executionJson: { metadata: {} },
      choiceRecordJson: choiceRecordFor(input.agentId ?? 'coder', input.extendsChain),
      completedAt: (input.status ?? 'completed') === 'running' ? null : input.at,
      startedAt: input.at,
      createdAt: input.at,
      updatedAt: input.at
    })

    if (input.price !== undefined && input.price !== 'missing') {
      const rootId = createId()

      yield* db.insert(signals).values({
        id: rootId,
        workspaceId: input.workspaceId,
        teamId: input.teamId,
        subjectKind: 'attempt',
        subjectId: input.id,
        name: 'price.usd',
        valueKind: input.price === 'unknown' ? 'unknown' : 'number',
        valueNumber: input.price === 'unknown' ? null : input.price,
        at: input.at,
        source: 'test',
        key: input.signalKey ?? input.id,
        supersedes: null
      })

      if (input.supersedeWith !== undefined) {
        yield* db.insert(signals).values({
          id: createId(),
          workspaceId: input.workspaceId,
          teamId: input.teamId,
          subjectKind: 'attempt',
          subjectId: input.id,
          name: 'price.usd',
          valueKind: input.supersedeWith === 'unknown' ? 'unknown' : 'number',
          valueNumber: input.supersedeWith === 'unknown' ? null : input.supersedeWith,
          at: toDate(input.at.getTime() + 1000),
          source: 'test-supersede',
          key: input.signalKey ?? input.id,
          supersedes: rootId
        })
      }
    }
  })

contract('budgets real-postgres contract', () => {
  it.live('sums matching period price.usd Signals, starts at 0 complete, and resets at UTC boundaries (AC #1)', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const prefix = `bgt1-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`
      const dayNow = toDate(Date.parse('2027-01-06T12:00:00.000Z')) // Wednesday
      const { workspaceId, openTeamId, userId } = yield* seedWorkspace(prefix, dayNow)

      yield* setBudget(db, { workspaceId }, 'daily', { amountUsd: 10, period: 'day', userId, now: dayNow })
      yield* setBudget(db, { workspaceId }, 'weekly', { amountUsd: 20, period: 'week', userId, now: dayNow })
      yield* setBudget(db, { workspaceId }, 'monthly', { amountUsd: 50, period: 'month', userId, now: dayNow })
      yield* setBudget(db, { workspaceId }, 'coder-exact', {
        amountUsd: 10,
        period: 'day',
        match: { agent: 'coder', exact: true, loop: 'build' },
        userId,
        now: dayNow
      })
      yield* setBudget(db, { workspaceId }, 'coder-family', {
        amountUsd: 10,
        period: 'day',
        match: { agent: 'coder', loop: 'build' },
        userId,
        now: dayNow
      })

      // Starts at 0 complete
      const initial = yield* showBudget(db, { workspaceId }, 'daily', { now: dayNow })

      expect(initial.status).toMatchObject({
        spentUsd: 0,
        remainingUsd: 10,
        spentShare: 0,
        complete: true,
        unpriced: 0,
        priced: 0
      })

      const runBuild = `${prefix}-run-build`
      const runReview = `${prefix}-run-review`

      yield* seedRun({ id: runBuild, workspaceId, teamId: openTeamId, loopId: 'build', now: dayNow })
      yield* seedRun({ id: runReview, workspaceId, teamId: openTeamId, loopId: 'review', now: dayNow })

      // Previous day (same ISO week, same month)
      yield* seedAttempt({
        id: `${prefix}-prev-day`,
        workspaceId,
        teamId: openTeamId,
        runId: runBuild,
        at: toDate(Date.parse('2027-01-05T23:59:59.999Z')),
        price: 3.0
      })
      // Current day, coder exact, build loop (superseded from 99 -> 2.5)
      yield* seedAttempt({
        id: `${prefix}-today-coder`,
        workspaceId,
        teamId: openTeamId,
        runId: runBuild,
        at: toDate(Date.parse('2027-01-06T00:00:00.000Z')),
        agentId: 'coder',
        extendsChain: ['coder'],
        price: 99,
        supersedeWith: 2.5
      })
      // Current day, coder-child extends coder, build loop
      yield* seedAttempt({
        id: `${prefix}-today-child`,
        workspaceId,
        teamId: openTeamId,
        runId: runBuild,
        at: toDate(Date.parse('2027-01-06T08:00:00.000Z')),
        agentId: 'coder-child',
        extendsChain: ['coder-child', 'coder'],
        price: 1.5
      })
      // Current day, wrong loop
      yield* seedAttempt({
        id: `${prefix}-today-review`,
        workspaceId,
        teamId: openTeamId,
        runId: runReview,
        at: toDate(Date.parse('2027-01-06T09:00:00.000Z')),
        price: 4.0
      })
      // Previous ISO week (still same month: Sunday Jan 3)
      yield* seedAttempt({
        id: `${prefix}-prev-week`,
        workspaceId,
        teamId: openTeamId,
        runId: runBuild,
        at: toDate(Date.parse('2027-01-03T23:59:59.000Z')),
        price: 7.0
      })
      // Previous month (Dec 31)
      yield* seedAttempt({
        id: `${prefix}-prev-month`,
        workspaceId,
        teamId: openTeamId,
        runId: runBuild,
        at: toDate(Date.parse('2026-12-31T23:59:59.000Z')),
        price: 100.0
      })
      // In-flight running attempt must NOT mark complete false
      yield* seedAttempt({
        id: `${prefix}-running`,
        workspaceId,
        teamId: openTeamId,
        runId: runBuild,
        at: toDate(Date.parse('2027-01-06T11:00:00.000Z')),
        status: 'running',
        price: 'missing'
      })

      const daily = yield* showBudget(db, { workspaceId }, 'daily', { now: dayNow })
      const weekly = yield* showBudget(db, { workspaceId }, 'weekly', { now: dayNow })
      const monthly = yield* showBudget(db, { workspaceId }, 'monthly', { now: dayNow })
      const exact = yield* showBudget(db, { workspaceId }, 'coder-exact', { now: dayNow })
      const family = yield* showBudget(db, { workspaceId }, 'coder-family', { now: dayNow })

      expect(daily.status).toMatchObject({
        spentUsd: 8.0,
        remainingUsd: 2.0,
        spentShare: 0.8,
        complete: true,
        unpriced: 0
      })
      expect(weekly.status).toMatchObject({ spentUsd: 11.0, remainingUsd: 9.0, complete: true, unpriced: 0 })
      expect(monthly.status).toMatchObject({ spentUsd: 18.0, remainingUsd: 32.0, complete: true, unpriced: 0 })
      expect(exact.status).toMatchObject({ spentUsd: 2.5, remainingUsd: 7.5, complete: true, unpriced: 0 })
      expect(family.status).toMatchObject({ spentUsd: 4.0, remainingUsd: 6.0, complete: true, unpriced: 0 })

      // After UTC midnight reset -> 0 complete again
      const nextDay = yield* showBudget(db, { workspaceId }, 'daily', {
        now: toDate(Date.parse('2027-01-07T00:00:00.000Z'))
      })

      expect(nextDay.status).toMatchObject({
        spentUsd: 0,
        remainingUsd: 10,
        spentShare: 0,
        complete: true,
        unpriced: 0
      })
    }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'routes via documented fallback rule on low remaining and unknown price with Choice Record Facts (AC #2)',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const prefix = `bgt2-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`
        const now = toDate(Date.parse('2027-01-06T12:00:00.000Z'))
        const { workspaceId, openTeamId, userId } = yield* seedWorkspace(prefix, now)
        const runId = `${prefix}-run`

        yield* seedRun({ id: runId, workspaceId, teamId: openTeamId, now })
        yield* setBudget(db, { workspaceId }, 'x', { amountUsd: 10, period: 'day', userId, now })

        const cheap: ModelProfile = {
          id: 'prof-cheap',
          owner: { workspaceId },
          name: 'cheap',
          harness: 'claude',
          model: 'haiku',
          revision: 1,
          createdBy: userId,
          createdAt: now.toISOString()
        }

        const rule: AgentRule = {
          id: 'rule-fallback',
          owner: { workspaceId },
          match: {
            facts: {
              any: [
                { fact: 'budget.x.remaining', lt: 3 },
                { fact: 'budget.x.remaining', unknown: true }
              ]
            }
          },
          set: { candidates: ['cheap'] },
          position: 0,
          revision: 1,
          flags: [],
          createdBy: userId,
          createdAt: now.toISOString()
        }

        const evalStep = () =>
          Effect.gen(function* () {
            const facts = yield* stepFacts(db, {
              id: `${prefix}-next`,
              runId,
              attempt: 1,
              agentId: 'coder',
              role: 'build',
              now
            })

            const resolution = resolveAgentRules({
              target: { agent: { id: 'coder', extendsChain: ['coder'] } },
              workspaceRules: [rule],
              teamRules: [],
              profiles: [cheap],
              facts
            })

            const record = buildChoiceRecord({
              agentId: 'coder',
              choices: resolution.candidates?.map(c => c.choice) ?? [{ harness: 'claude', model: 'opus' }],
              ruleCandidates: resolution.candidates,
              rules: resolution.evaluatedRules,
              profiles: resolution.profiles,
              facts: resolution.readFacts
            })

            return { resolution, record }
          })

        // 1) Low remaining (spent 8 -> remaining 2 < 3)
        yield* seedAttempt({ id: `${prefix}-a1`, workspaceId, teamId: openTeamId, runId, at: now, price: 8 })
        const low = yield* evalStep()

        expect(low.record.candidates[0]?.model).toBe('haiku')
        expect(low.record.facts).toEqual({
          'budget.x.complete': { status: 'known', value: true },
          'budget.x.remaining': { status: 'known', value: 2 },
          'budget.x.unpriced': { status: 'known', value: 0 }
        })

        // 2) Raise budget to 100 -> remaining 92 >= 3 -> keeps default
        yield* setBudget(db, { workspaceId }, 'x', { amountUsd: 100, period: 'day', userId, now })
        const roomy = yield* evalStep()

        expect(roomy.record.candidates[0]?.model).toBe('opus')
        expect(roomy.record.facts).toEqual({
          'budget.x.complete': { status: 'known', value: true },
          'budget.x.remaining': { status: 'known', value: 92 },
          'budget.x.unpriced': { status: 'known', value: 0 }
        })

        // 3) Add attempt with missing price.usd -> remaining becomes unknown -> routes to cheaper Profile
        yield* seedAttempt({ id: `${prefix}-a2`, workspaceId, teamId: openTeamId, runId, at: now, price: 'missing' })
        // Wrong-key price.usd must be ignored (treated as unpriced)
        yield* seedAttempt({
          id: `${prefix}-a3`,
          workspaceId,
          teamId: openTeamId,
          runId,
          at: now,
          price: 5,
          signalKey: 'spoofed-wrong-key'
        })
        const incomplete = yield* evalStep()

        expect(incomplete.record.candidates[0]?.model).toBe('haiku')
        expect(incomplete.record.facts).toEqual({
          'budget.x.complete': { status: 'known', value: false },
          'budget.x.remaining': { status: 'unknown' },
          'budget.x.unpriced': { status: 'known', value: 2 }
        })
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'computes overspend negative remaining/spent_share > 1, shadows Team over Workspace, isolates private Teams (AC #3)',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const prefix = `bgt3-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`
        const now = toDate(Date.parse('2027-01-06T12:00:00.000Z'))
        const { workspaceId, openTeamId, privateTeamId, userId } = yield* seedWorkspace(prefix, now)
        const openRun = `${prefix}-run-open`
        const privRun = `${prefix}-run-priv`

        yield* seedRun({ id: openRun, workspaceId, teamId: openTeamId, now })
        yield* seedRun({ id: privRun, workspaceId, teamId: privateTeamId, now })

        yield* setBudget(db, { workspaceId }, 'cap', { amountUsd: 10, period: 'day', userId, now })
        yield* setBudget(db, { workspaceId, teamId: openTeamId }, 'cap', { amountUsd: 5, period: 'day', userId, now })
        yield* setBudget(db, { workspaceId, teamId: privateTeamId }, 'secret-cap', {
          amountUsd: 20,
          period: 'day',
          userId,
          now
        })

        // Open team spent 12.50; private team spent 100.00 (must NOT leak into Workspace budget)
        yield* seedAttempt({
          id: `${prefix}-open-1`,
          workspaceId,
          teamId: openTeamId,
          runId: openRun,
          at: now,
          price: 12.5
        })
        yield* seedAttempt({
          id: `${prefix}-priv-1`,
          workspaceId,
          teamId: privateTeamId,
          runId: privRun,
          at: now,
          price: 100
        })

        const wsCap = yield* showBudget(db, { workspaceId }, 'cap', { now })
        const teamCap = yield* showBudget(db, { workspaceId, teamId: openTeamId }, 'cap', { now })
        const privCap = yield* showBudget(db, { workspaceId, teamId: privateTeamId }, 'secret-cap', { now })

        // Workspace budget excludes private team spend, shows overspend (12.5 / 10 = 1.25)
        expect(wsCap.status).toMatchObject({
          spentUsd: 12.5,
          remainingUsd: -2.5,
          spentShare: 1.25,
          complete: true,
          unpriced: 0
        })

        // Team budget shadows Workspace budget of the same name
        expect(teamCap.owner.teamId).toBe(openTeamId)
        expect(teamCap.amountUsd).toBe(5)
        expect(teamCap.status).toMatchObject({
          spentUsd: 12.5,
          remainingUsd: -7.5,
          spentShare: 2.5,
          complete: true,
          unpriced: 0
        })

        // Private team's own budget includes its own attempts
        expect(privCap.status).toMatchObject({ spentUsd: 100, remainingUsd: -80, spentShare: 5, complete: true })

        // listBudgets for open team shows the shadowed Team budget (amount 5), not Workspace (amount 10)
        const teamList = yield* listBudgets(db, { workspaceId, teamId: openTeamId }, { now })

        expect(teamList.items.filter(item => item.name === 'cap').map(item => item.amountUsd)).toEqual([5])

        // stepFacts for open team uses the shadowed Team budget
        const facts = yield* stepFacts(db, {
          id: `${prefix}-next`,
          runId: openRun,
          attempt: 1,
          agentId: 'coder',
          role: 'build',
          now
        })

        expect(facts['budget.cap.remaining']).toEqual({ status: 'known', value: -7.5 })
        expect(facts['budget.cap.spent_share']).toEqual({ status: 'known', value: 2.5 })
      }).pipe(Effect.provide(testLayer))
  )

  it.live('serializes concurrent first-time setBudget calls and preserves history across delete/recreate', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const prefix = `bgt4-${wallClockMillis().toString(36)}-${createId().slice(0, 6)}`
      const now = toDate(Date.parse('2027-01-06T12:00:00.000Z'))
      const { workspaceId, userId } = yield* seedWorkspace(prefix, now)

      const results = yield* Effect.all(
        [
          setBudget(db, { workspaceId }, 'concurrent', { amountUsd: 15, period: 'day', userId, now }),
          setBudget(db, { workspaceId }, 'concurrent', { amountUsd: 30, period: 'week', userId, now })
        ],
        { concurrency: 'unbounded' }
      )

      expect(results).toHaveLength(2)

      const deleted = yield* deleteBudget(db, { workspaceId }, 'concurrent', userId)

      expect(deleted.deleted).toBe(true)
      expect(deleted.revision).toBe(3)

      const recreated = yield* setBudget(db, { workspaceId }, 'concurrent', {
        amountUsd: 40,
        period: 'month',
        userId,
        now
      })

      expect(recreated.revision).toBe(4)

      const history = yield* budgetHistory(db, { workspaceId }, 'concurrent')

      expect(history.deleted).toBe(false)
      expect(history.items.map(item => [item.revision, item.action])).toEqual([
        [1, 'created'],
        [2, 'updated'],
        [3, 'deleted'],
        [4, 'created']
      ])
    }).pipe(Effect.provide(testLayer))
  )
})
