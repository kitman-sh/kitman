import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { createId, QuotaAccountIdentityUnavailable, QuotaAccountLabel, QuotaEstimateLabel } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  harnessResetEvents,
  organizations,
  runnerHarnessHolds,
  runners,
  runs,
  signals,
  stepAttempts,
  teamMembers,
  teams,
  users,
  workUnits
} from '@kitman/db'
import { scratchDatabase } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { holdHarness } from './program-run/agent-steps'
import { readQuotaView } from './quota'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const testLayer = Layer.suspend(() => {
  const client = scratchDatabase(`quota-${createId()}`)
  const database = KitmanDbLive.pipe(Layer.provide(client))

  return Layer.mergeAll(database, BunServices.layer)
})

const DAY_MS = 24 * 60 * 60 * 1000

const WEEK_MS = 7 * DAY_MS

const makeLaunch = (harness: string, model?: string) =>
  // SAFETY: test double supplies only the harness and model fields read by holdHarness.
  ({
    role: 'builder',
    agentId: 'builder',
    harness,
    ...(model === undefined ? undefined : { model }),
    prompt: 'test',
    outputSchema: { type: 'object' }
  }) as never

contract('quota reset events and quota.view real-postgres contract', () => {
  const seedWorkspaceAndRunner = (input: {
    readonly workspaceId: string
    readonly userId: string
    readonly runnerId: string
    readonly runnerName: string
    readonly scopeKind?: 'workspace' | 'personal'
    readonly ownerUserId?: string
    readonly now: Date
  }) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const hostId = `${input.runnerId}-host`
      const agentId = `${input.runnerId}-agent`

      yield* db
        .insert(users)
        .values({
          id: input.userId,
          name: input.userId,
          email: `${input.userId}@example.test`,
          emailVerified: true,
          createdAt: input.now,
          updatedAt: input.now
        })
        .onConflictDoNothing()

      yield* db
        .insert(organizations)
        .values({
          id: input.workspaceId,
          name: input.workspaceId,
          slug: input.workspaceId,
          createdAt: input.now
        })
        .onConflictDoNothing()

      yield* db.insert(agentHosts).values({
        id: hostId,
        name: input.runnerName,
        userId: input.userId,
        createdAt: input.now,
        updatedAt: input.now
      })

      yield* db.insert(agents).values({
        id: agentId,
        name: input.runnerName,
        hostId,
        publicKey: '{}',
        mode: 'autonomous',
        status: 'active',
        createdAt: input.now,
        updatedAt: input.now
      })

      yield* db.insert(runners).values({
        id: input.runnerId,
        workspaceId: input.workspaceId,
        name: input.runnerName,
        agentIdentityId: agentId,
        scopeKind: input.scopeKind ?? 'workspace',
        scopeTeamId: null,
        ownerUserId: input.scopeKind === 'personal' ? (input.ownerUserId ?? input.userId) : null,
        teamAccessMode: 'all',
        status: 'active',
        labels: [],
        capabilitiesJson: {
          harnesses: ['codex', 'antigravity'],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: []
        },
        lastHeartbeatAt: input.now,
        createdAt: input.now,
        updatedAt: input.now
      })
    })

  it.live(
    'AC1: two codex resets a week apart estimate a 1-week window labelled estimated; repeats collapse (including NULL model); one reset gives no estimate',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const workspaceId = `ws-${createId()}`
        const userId = `u-${createId()}`
        const runnerId = `r-${createId()}`
        const t0 = toDate('2027-01-01T12:00:00.000Z')
        const reset1 = toDate(t0.getTime() + 1 * DAY_MS)
        const reset2 = toDate(t0.getTime() + 8 * DAY_MS)

        yield* seedWorkspaceAndRunner({ workspaceId, userId, runnerId, runnerName: 'codex-box', now: t0 })

        // First reported reset (model-specific: codex / gpt-5-codex)
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('codex', 'gpt-5-codex'), attemptId: 'att-1' },
            { reason: 'out_of_quota', until: reset1.toISOString() },
            t0
          )
        )

        // Repeat of the exact same reset collapses to 1 row
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('codex', 'gpt-5-codex'), attemptId: 'att-1-dup' },
            { reason: 'out_of_quota', until: reset1.toISOString() },
            toDate(t0.getTime() + 5 * 60_000)
          )
        )

        const afterOne = yield* db
          .select()
          .from(harnessResetEvents)
          .where(and(eq(harnessResetEvents.runnerId, runnerId), eq(harnessResetEvents.harness, 'codex')))

        expect(afterOne).toHaveLength(1)
        expect(afterOne[0]?.model).toBe('gpt-5-codex')

        const viewOne = yield* readQuotaView(db, {
          workspaceId,
          userId,
          reader: { person: userId },
          now: t0
        })

        expect(viewOne.accountGrouping).toBe(QuotaAccountLabel)
        expect(viewOne.accountIdentity).toBe(QuotaAccountIdentityUnavailable)
        expect(viewOne.items).toHaveLength(1)
        expect(viewOne.items[0]?.estimatedWindow).toBeNull()
        expect(viewOne.items[0]?.account).toEqual({
          label: QuotaAccountLabel,
          identity: QuotaAccountIdentityUnavailable
        })

        // Second reported reset a week later
        const t1 = toDate(t0.getTime() + 1 * DAY_MS + 60_000)

        yield* db.update(runners).set({ lastHeartbeatAt: t1 }).where(eq(runners.id, runnerId))

        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('codex', 'gpt-5-codex'), attemptId: 'att-2' },
            { reason: 'out_of_quota', until: reset2.toISOString() },
            t1
          )
        )

        // Also test Harness-wide (model = NULL) deduplication via UNIQUE NULLS NOT DISTINCT
        const wideReset = toDate(t1.getTime() + 2 * DAY_MS)

        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('antigravity'), attemptId: 'att-wide-1' },
            { reason: 'out_of_quota', until: wideReset.toISOString() },
            t1
          )
        )
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('antigravity'), attemptId: 'att-wide-2' },
            { reason: 'out_of_quota', until: wideReset.toISOString() },
            toDate(t1.getTime() + 2 * 60_000)
          )
        )

        const wideEvents = yield* db
          .select()
          .from(harnessResetEvents)
          .where(and(eq(harnessResetEvents.runnerId, runnerId), eq(harnessResetEvents.harness, 'antigravity')))

        expect(wideEvents).toHaveLength(1)
        expect(wideEvents[0]?.model).toBeNull()

        const viewTwo = yield* readQuotaView(db, {
          workspaceId,
          userId,
          reader: { person: userId },
          now: t1
        })

        const codexBucket = viewTwo.items.find(item => item.harness === 'codex' && item.model === 'gpt-5-codex')
        const wideBucket = viewTwo.items.find(item => item.harness === 'antigravity' && item.model === null)

        expect(codexBucket?.recentResets).toHaveLength(2)
        expect(codexBucket?.estimatedWindow).toEqual({
          lengthMs: WEEK_MS,
          label: QuotaEstimateLabel,
          gapCount: 1
        })
        expect(wideBucket?.currentHold).not.toBeNull()
        expect(wideBucket?.currentHold?.model).toBeNull()
        expect(wideBucket?.recentResets).toHaveLength(1)
        expect(wideBucket?.estimatedWindow).toBeNull()
      }).pipe(Effect.provide(testLayer))
  )

  it.live('AC2: 30-minute stand-in holds and non-quota hold reasons write no reset event', () =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `ws-${createId()}`
      const userId = `u-${createId()}`
      const runnerId = `r-${createId()}`
      const now = toDate('2027-01-02T12:00:00.000Z')

      yield* seedWorkspaceAndRunner({ workspaceId, userId, runnerId, runnerName: 'standin-box', now })

      // 1. out_of_quota with no until -> 30-minute stand-in
      yield* db.transaction(tx =>
        holdHarness(
          tx,
          { runnerId, launch: makeLaunch('codex', 'gpt-5-codex'), attemptId: 'att-standin-none' },
          { reason: 'out_of_quota' },
          now
        )
      )

      // 2. out_of_quota with past until -> 30-minute stand-in
      yield* db.transaction(tx =>
        holdHarness(
          tx,
          { runnerId, launch: makeLaunch('codex', 'gpt-5-mini'), attemptId: 'att-standin-past' },
          { reason: 'out_of_quota', until: toDate(now.getTime() - 60_000).toISOString() },
          now
        )
      )

      // 3. out_of_quota with implausibly far future until (> 8 days) -> 30-minute stand-in
      yield* db.transaction(tx =>
        holdHarness(
          tx,
          { runnerId, launch: makeLaunch('codex', 'gpt-5-far'), attemptId: 'att-standin-far' },
          { reason: 'out_of_quota', until: toDate(now.getTime() + 30 * DAY_MS).toISOString() },
          now
        )
      )

      // 4. Other hold reasons with explicit future until -> never written
      for (const reason of ['rate_limited', 'login_refused', 'failed_to_start'] as const) {
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('antigravity', `model-${reason}`), attemptId: `att-${reason}` },
            { reason, until: toDate(now.getTime() + 2 * 60 * 60_000).toISOString() },
            now
          )
        )
      }

      const holds = yield* db.select().from(runnerHarnessHolds).where(eq(runnerHarnessHolds.runnerId, runnerId))
      const events = yield* db.select().from(harnessResetEvents).where(eq(harnessResetEvents.runnerId, runnerId))

      expect(holds.length).toBeGreaterThanOrEqual(4)
      expect(events).toHaveLength(0)
    }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'whitespace-only model in holdHarness collapses to NULL without failing CHECK and deduplicates with NULL model',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const workspaceId = `ws-${createId()}`
        const userId = `u-${createId()}`
        const runnerId = `r-${createId()}`
        const now = toDate('2027-01-02T12:00:00.000Z')
        const resetAt = toDate(now.getTime() + 2 * DAY_MS)

        yield* seedWorkspaceAndRunner({ workspaceId, userId, runnerId, runnerName: 'trim-box', now })

        // Whitespace-only model must not violate harness_reset_events_model_nonempty_check
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('antigravity', '   '), attemptId: 'att-ws-model' },
            { reason: 'out_of_quota', until: resetAt.toISOString() },
            now
          )
        )

        // Same reset with absent model (NULL) collapses into the single NULL-model row
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('antigravity'), attemptId: 'att-null-model' },
            { reason: 'out_of_quota', until: resetAt.toISOString() },
            toDate(now.getTime() + 60_000)
          )
        )

        // Leading/trailing whitespace around a model name trims to match normalizeModel
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('codex', '  gpt-5-codex  '), attemptId: 'att-padded' },
            { reason: 'out_of_quota', until: resetAt.toISOString() },
            now
          )
        )
        yield* db.transaction(tx =>
          holdHarness(
            tx,
            { runnerId, launch: makeLaunch('codex', 'gpt-5-codex'), attemptId: 'att-clean' },
            { reason: 'out_of_quota', until: resetAt.toISOString() },
            toDate(now.getTime() + 60_000)
          )
        )

        const antigravityEvents = yield* db
          .select()
          .from(harnessResetEvents)
          .where(and(eq(harnessResetEvents.runnerId, runnerId), eq(harnessResetEvents.harness, 'antigravity')))

        expect(antigravityEvents).toHaveLength(1)
        expect(antigravityEvents[0]?.model).toBeNull()

        const codexEvents = yield* db
          .select()
          .from(harnessResetEvents)
          .where(and(eq(harnessResetEvents.runnerId, runnerId), eq(harnessResetEvents.harness, 'codex')))

        expect(codexEvents).toHaveLength(1)
        expect(codexEvents[0]?.model).toBe('gpt-5-codex')
      }).pipe(Effect.provide(testLayer))
  )

  it.live(
    'AC3: tokens and price.usd since last reset sum only readable attempts after the last reset, tracking unknown prices honestly',
    () =>
      Effect.gen(function* () {
        const db = yield* KitmanDb
        const workspaceId = `ws-${createId()}`
        const memberUser = `member-${createId()}`
        const outsiderUser = `outsider-${createId()}`
        const teamPublic = `team-pub-${createId()}`
        const teamPrivate = `team-priv-${createId()}`
        const runnerId = `r-${createId()}`
        const now = toDate('2027-01-02T12:00:00.000Z')
        const reportedAt = toDate(now.getTime() - 4 * 60 * 60_000)
        const lastResetAt = toDate(now.getTime() - 2 * 60 * 60_000)
        const beforeReset = toDate(lastResetAt.getTime() - 10 * 60_000)
        const afterReset1 = toDate(lastResetAt.getTime() + 10 * 60_000)
        const afterReset2 = toDate(lastResetAt.getTime() + 20 * 60_000)
        const afterReset3 = toDate(lastResetAt.getTime() + 30 * 60_000)

        yield* seedWorkspaceAndRunner({ workspaceId, userId: memberUser, runnerId, runnerName: 'shared-box', now })

        yield* db.insert(users).values({
          id: outsiderUser,
          name: outsiderUser,
          email: `${outsiderUser}@example.test`,
          emailVerified: true,
          createdAt: now,
          updatedAt: now
        })

        yield* db.insert(teams).values([
          {
            id: teamPublic,
            name: 'Public Team',
            organizationId: workspaceId,
            visibility: 'workspace',
            createdAt: now
          },
          {
            id: teamPrivate,
            name: 'Private Team',
            organizationId: workspaceId,
            visibility: 'private',
            createdAt: now
          }
        ])

        yield* db.insert(teamMembers).values({
          id: `tm-${createId()}`,
          teamId: teamPrivate,
          userId: memberUser,
          createdAt: now
        })

        yield* db.insert(harnessResetEvents).values({
          id: `hre-${createId()}`,
          runnerId,
          workspaceId,
          harness: 'codex',
          model: 'gpt-5-codex',
          reason: 'out_of_quota',
          reportedResetAt: lastResetAt,
          reportedAt,
          attemptId: 'att-trigger'
        })

        const seedAttempt = (input: {
          readonly id: string
          readonly teamId: string
          readonly completedAt: Date
          readonly inputTokens: number
          readonly outputTokens: number
          readonly cachedTokens: number
          readonly price?: { readonly kind: 'number'; readonly value: number } | { readonly kind: 'unknown' }
        }) =>
          Effect.gen(function* () {
            const runId = `run-${input.id}`

            yield* db.insert(runs).values({
              id: runId,
              workspaceId,
              teamId: input.teamId,
              loopId: 'build',
              resourceVersion: 1,
              status: 'completed',
              claimable: false,
              resumeRequested: false,
              attempt: 1,
              triggerJson: {
                event: 'manual.requested',
                eventId: `evt-${runId}`,
                occurredAt: input.completedAt.toISOString(),
                metadata: {}
              },
              stateJson: { stepStates: [], resultMetadata: {} },
              inputJson: null,
              outputJson: null,
              createdAt: input.completedAt,
              updatedAt: input.completedAt,
              completedAt: input.completedAt
            })

            yield* db.insert(workUnits).values({
              id: input.id,
              workspaceId,
              teamId: input.teamId,
              runId,
              kind: 'agent_step',
              status: 'completed',
              leaseOwnerId: runnerId,
              createdAt: input.completedAt,
              updatedAt: input.completedAt,
              settledAt: input.completedAt
            })

            yield* db.insert(stepAttempts).values({
              id: input.id,
              workspaceId,
              teamId: input.teamId,
              runId,
              stepKey: 'implement',
              sequence: 1,
              required: true,
              attempt: 1,
              status: 'completed',
              launchJson: {
                role: 'builder',
                agentId: 'builder',
                harness: 'codex',
                model: 'gpt-5-codex',
                prompt: 'work',
                outputSchema: { type: 'object' }
              },
              inputManifestJson: { manifestVersion: 1, assembledAt: input.completedAt.toISOString(), entries: [] },
              executionJson: { metadata: {} },
              tokensReported: true,
              inputTokens: input.inputTokens,
              outputTokens: input.outputTokens,
              cachedTokens: input.cachedTokens,
              startedAt: input.completedAt,
              completedAt: input.completedAt,
              createdAt: input.completedAt,
              updatedAt: input.completedAt
            })

            if (input.price !== undefined) {
              yield* db.insert(signals).values({
                id: `sig-${input.id}`,
                workspaceId,
                teamId: input.teamId,
                subjectKind: 'attempt',
                subjectId: input.id,
                name: 'price.usd',
                valueKind: input.price.kind,
                valueNumber: input.price.kind === 'number' ? input.price.value : null,
                valueBoolean: null,
                valueEnum: null,
                unit: input.price.kind === 'number' ? 'usd' : null,
                at: input.completedAt,
                source: 'attempt.ended',
                key: input.id,
                supersedes: null,
                attributionJson: null
              })
            }
          })

        // Before last reset -> excluded for everyone
        yield* seedAttempt({
          id: `a-before-${createId()}`,
          teamId: teamPublic,
          completedAt: beforeReset,
          inputTokens: 900,
          outputTokens: 100,
          cachedTokens: 0,
          price: { kind: 'number', value: 9.99 }
        })

        // Public Team, priced -> included for both member and outsider
        const pubPricedAttemptId = `a-pub-priced-${createId()}`

        yield* seedAttempt({
          id: pubPricedAttemptId,
          teamId: teamPublic,
          completedAt: afterReset1,
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 10,
          price: { kind: 'number', value: 0.25 }
        })

        // Defense-in-depth: a price.usd Signal with key !== subjectId must be ignored
        yield* db.insert(signals).values({
          id: `sig-wrong-key-${pubPricedAttemptId}`,
          workspaceId,
          teamId: teamPublic,
          subjectKind: 'attempt',
          subjectId: pubPricedAttemptId,
          name: 'price.usd',
          valueKind: 'number',
          valueNumber: 99.99,
          valueBoolean: null,
          valueEnum: null,
          unit: 'usd',
          at: toDate(afterReset1.getTime() + 1_000),
          source: 'attempt.ended',
          key: 'other-key',
          supersedes: null,
          attributionJson: null
        })

        // Public Team, unknown price -> tokens included, unpricedAttempts incremented
        yield* seedAttempt({
          id: `a-pub-unknown-${createId()}`,
          teamId: teamPublic,
          completedAt: afterReset2,
          inputTokens: 20,
          outputTokens: 5,
          cachedTokens: 0,
          price: { kind: 'unknown' }
        })

        // Private Team, priced -> included for member ONLY, excluded for outsider
        yield* seedAttempt({
          id: `a-priv-priced-${createId()}`,
          teamId: teamPrivate,
          completedAt: afterReset3,
          inputTokens: 500,
          outputTokens: 200,
          cachedTokens: 50,
          price: { kind: 'number', value: 1.5 }
        })

        const memberView = yield* readQuotaView(db, {
          workspaceId,
          userId: memberUser,
          reader: { person: memberUser },
          now
        })

        const outsiderView = yield* readQuotaView(db, {
          workspaceId,
          userId: outsiderUser,
          reader: { person: outsiderUser },
          now
        })

        expect(memberView.items[0]?.usageSinceLastReset).toEqual({
          inputTokens: 620,
          outputTokens: 255,
          cachedTokens: 60,
          totalTokens: 935,
          priceUsd: 1.75,
          pricedAttempts: 2,
          unpricedAttempts: 1,
          attemptCount: 3
        })

        expect(outsiderView.items[0]?.usageSinceLastReset).toEqual({
          inputTokens: 120,
          outputTokens: 55,
          cachedTokens: 10,
          totalTokens: 185,
          priceUsd: 0.25,
          pricedAttempts: 1,
          unpricedAttempts: 1,
          attemptCount: 2
        })
      }).pipe(Effect.provide(testLayer))
  )
})
