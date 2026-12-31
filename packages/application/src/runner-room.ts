import {
  environmentWorkOf,
  hasHarnessUsageLeft,
  HarnessesInVm,
  stepWayIn,
  type HarnessSupply,
  type PolicyLevel,
  type ProjectPlatform,
  type RunnerAppliedSettings,
  type RunnerCapabilities,
  type RunnerHarnessHold,
  type RunnerHarnessUsageEntry,
  type RunnerSettings,
  type RunSandbox,
  type StoredRunnerAppliedSettings
} from '@kitman/core'
import {
  roomPlan,
  type RoomBackend,
  type RoomChoice,
  type RoomOccupant,
  type RoomPlan,
  type RoomPlanInput,
  type RoomQueued,
  type RoomReason
} from '@kitman/core/room-plan'
import {
  roomComparisonRetentionDays,
  roomDefaultDays,
  roomMaxDays,
  RoomProcessorFactor,
  runnerRoomNote,
  type RunnerRoom,
  type RunnerRoomItem,
  type RunnerRoomItemKind,
  type RunnerRoomMemorySum
} from '@kitman/core/runner-room'
import { NoPriority, claimRankOf, type ClaimTurn } from '@kitman/core/run-queue'
import {
  afterOutOfMemory,
  defaultSizeOf,
  type ReportedSize,
  type SizedWork,
  type VerificationToSize,
  type WorkSize
} from '@kitman/core/runner-size'
import { currentDate, parseDate, toDate } from '@kitman/core/time'
import {
  runnerRoomEntries,
  runnerRoomEnvironments,
  runnerRoomPeaks,
  runnerUnclaimedEnvironments,
  runs,
  runVerifications,
  stepAttempts,
  workUnits,
  type ProgramStepLaunch
} from '@kitman/db'
import { readableRun, TeamReader } from '@kitman/db/team-reader'
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'
import { expectedSize } from './expected-size'
import { offeredStep } from './program-run/agent-steps'
import { verificationSized, type EnvironmentClaim } from './program-run/environment-room'
import { offeredOrchestration } from './program-run/lifecycle'
import { liveHarnessUsage, liveHolds, placedStepChoices, stepNeeds } from './program-run/quota-wait'
import {
  claimOverdueSince,
  claimPriority,
  claimShips,
  claimUrgency,
  replicaClaimTurn,
  runRequester,
  type TeamReach
} from './program-run/shared'
import { offeredVerification } from './program-run/verifications'
import { runPlatform, worksInProject } from './project-platform'
import { readableRepositories } from './readable-repositories'
import { readSubscriptionsBlockedBy } from './subscription-policy'
import type { Transaction } from './program-journal'

const dayMs = 86_400_000

const gibMib = 1024

type RoomDb = Pick<Transaction, 'select' | 'selectDistinct' | 'insert' | 'update' | 'delete'>

/** Optional test hook controlling whether room comparison runs and which planner function it calls. */
export interface RunnerRoomHooksValue {
  readonly enabled: boolean
  readonly plan?: ((input: RoomPlanInput) => RoomPlan) | undefined
}

export const RunnerRoomHooks = Context.Reference<RunnerRoomHooksValue>('RunnerRoomHooks', {
  defaultValue: () => ({ enabled: true })
})

/** Whether a Runner runs both agents and checks in `vm`, which turns on the Step 2 `auto` comparison. */
export const runsRoomComparison = (runner: {
  readonly settings: Pick<RunnerSettings, 'sandbox' | 'checkSandbox'>
  readonly appliedSettings?: Pick<StoredRunnerAppliedSettings, 'sandbox' | 'checkSandbox' | 'programsInVm'> | undefined
}) => {
  const inEnvironments = environmentWorkOf(runner)

  return inEnvironments.includes('agents') && inEnvironments.includes('checks')
}

export interface RoomClaimant extends TeamReach, Omit<EnvironmentClaim, 'freeMemoryMib'> {
  readonly runnerId: string
  readonly runnerReplicaId?: string | undefined
  readonly pool?: 'io' | 'compute' | undefined
  readonly personalOwnerUserId?: string | undefined
  readonly settings: Pick<RunnerSettings, 'sandbox' | 'checkSandbox'>
  readonly appliedSettings?: StoredRunnerAppliedSettings | undefined
  readonly capabilities: HarnessSupply & Pick<RunnerCapabilities, 'sandboxBackends'>
  readonly measures?: boolean | undefined
  readonly resolves?: boolean | undefined
  readonly deploys?: boolean | undefined
  readonly deploysBesideSlots?: boolean | undefined
  readonly readsVersions?: boolean | undefined
  readonly compares?: boolean | undefined
  readonly readsProfileChanges?: boolean | undefined
  readonly readsReleaseBuilds?: boolean | undefined
  readonly runsCommands?: boolean | undefined
  readonly readsProfiles?: boolean | undefined
  readonly isolates?: boolean | undefined
  readonly pushesFinishedWork?: boolean | undefined
  readonly projectPlatforms?: readonly ProjectPlatform[] | undefined
  readonly buildArchitecture?: 'amd64' | 'arm64' | undefined
}

interface EntryMeta {
  readonly entryKey: string
  readonly workUnitId?: string | undefined
  readonly unclaimedId?: string | undefined
  readonly runId?: string | undefined
  readonly repoBindingId?: string | undefined
  readonly step?: string | undefined
  readonly kind: RunnerRoomItemKind
  readonly backend: RoomBackend
  readonly expectedMemoryMib: number
}

export interface RoomPlanSnapshot {
  readonly runnerId: string
  readonly now: Date
  readonly mayUseMemoryMib: number
  readonly plan: RoomPlan
  readonly entries: ReadonlyMap<string, EntryMeta>
  readonly waitsById: ReadonlyMap<string, RoomReason>
  readonly startsIds: ReadonlySet<string>
}

const workUnitEntryKey = (id: string) => `wu:${id}`

const unclaimedEntryKey = (id: string) => `unclaimed:${id}`

const retryEnvKey = (environment: string) => `env:${environment}`

const otherSandboxOf = (
  applied: Pick<RunnerAppliedSettings, 'sandbox' | 'checkSandbox'> | undefined,
  settings: Pick<RunnerSettings, 'sandbox' | 'checkSandbox'>,
  forChecks: boolean
): Exclude<RoomBackend, 'vm'> => {
  const chosen = forChecks
    ? (applied?.checkSandbox ?? settings.checkSandbox ?? applied?.sandbox ?? settings.sandbox)
    : (applied?.sandbox ?? settings.sandbox)

  return chosen === 'srt' || chosen === 'docker' || chosen === 'host' ? chosen : 'srt'
}

const agentBackendOf = (input: {
  readonly launch: ProgramStepLaunch | null
  readonly runSandbox: RunSandbox | null
  readonly inEnvironments: readonly string[]
  readonly subscriptionsBlockedBy: string | null
  readonly fallback: Exclude<RoomBackend, 'vm'>
}): RoomBackend => {
  const { launch, runSandbox, inEnvironments, subscriptionsBlockedBy, fallback } = input

  if (launch === null) return fallback

  if (launch.sandbox === 'docker') return launch.sandbox

  if (launch.applyChange !== undefined || launch.finishedWork === true) return fallback

  if (subscriptionsBlockedBy === null && (launch.secrets ?? []).some(name => name === 'CLAUDE_CODE_OAUTH_TOKEN'))
    return fallback

  const firstChoice = placedStepChoices(launch)[0]?.choice

  if (firstChoice?.harness !== undefined && !HarnessesInVm.includes(firstChoice.harness)) return fallback

  if (runSandbox === 'vm') return 'vm'

  if (runSandbox === 'current') return fallback

  return inEnvironments.includes('agents') ? 'vm' : fallback
}

const verificationWorkOf = (
  row: Pick<
    typeof runVerifications.$inferSelect,
    | 'checksJson'
    | 'requestJson'
    | 'measureJson'
    | 'commandJson'
    | 'deployJson'
    | 'resolveJson'
    | 'versionsJson'
    | 'compareJson'
    | 'profileChangeJson'
    | 'releaseBuildJson'
    | 'heldWorkJson'
  >
): (SizedWork | VerificationToSize) | undefined => {
  if (
    row.deployJson !== null ||
    row.resolveJson !== null ||
    row.versionsJson !== null ||
    row.compareJson !== null ||
    row.profileChangeJson !== null ||
    row.releaseBuildJson !== null ||
    row.heldWorkJson !== null
  )
    return undefined

  return verificationSized(row)
}

const kindOfWork = (work: SizedWork | VerificationToSize): RunnerRoomItemKind => {
  switch (work.kind) {
    case 'agent':
      return 'agent'
    case 'verification':
      return 'verification'
    case 'program':
      return 'program'
    case 'measure':
      return 'measure'
    case 'command':
      return 'command'
    case 'after_merge':
      return 'after_merge'
    case 'preparation':
      return 'preparation'
    case 'check':
    case 'setup':
      return 'verification'
  }
}

const capMemory = (expected: WorkSize, limitMib: number | undefined): WorkSize =>
  limitMib === undefined ? expected : { ...expected, memoryMib: Math.min(expected.memoryMib, limitMib) }

const expectedFor = (
  db: RoomDb,
  claimant: RoomClaimant,
  input: {
    readonly backend: RoomBackend
    readonly work: SizedWork | VerificationToSize
    readonly repoBindingId: string | null | undefined
    readonly ranOutAtMib?: number | undefined
  }
): Effect.Effect<WorkSize, Error> =>
  input.backend === 'vm'
    ? Effect.map(
        expectedSize(db, {
          runnerId: claimant.runnerId,
          repoBindingId: input.repoBindingId ?? undefined,
          work: input.work
        }),
        learned => capMemory(afterOutOfMemory(learned, input.ranOutAtMib ?? 0), claimant.environmentMemoryMib)
      )
    : Effect.succeed(defaultSizeOf(input.work))

const agentChoicesOf = (input: {
  readonly supply: HarnessSupply
  readonly launch: ProgramStepLaunch
  readonly projectPlatform: ProjectPlatform | null
  readonly runSandbox: RunSandbox | null
  readonly requestedByUserId: string | null
  readonly subscriptionsBlockedBy: PolicyLevel | null
  readonly readings: readonly RunnerHarnessUsageEntry[]
  readonly holds: readonly RunnerHarnessHold[]
  readonly now: Date
}): readonly RoomChoice[] => {
  const placed = placedStepChoices(input.launch)

  const needs = stepNeeds(input.launch, input.projectPlatform, {
    requestedByUserId: input.requestedByUserId,
    subscriptionsBlockedBy: input.subscriptionsBlockedBy,
    sandbox: input.runSandbox
  })

  return placed.flatMap(({ choice }): RoomChoice[] => {
    const harness = choice.harness ?? input.supply.defaultHarness ?? input.supply.harnesses[0]

    if (harness === undefined) return []

    const wayIn = stepWayIn(input.supply, needs, harness)

    const usageLeft = hasHarnessUsageLeft({
      harness,
      model: choice.model ?? '',
      wayIn,
      readings: input.readings,
      holds: input.holds,
      now: input.now
    })

    return [
      {
        harness,
        ...(choice.model === undefined ? undefined : { model: choice.model }),
        usageLeft
      }
    ]
  })
}

const roomWorkToPlan = (
  work: SizedWork | VerificationToSize
):
  | { readonly kind: 'verification'; readonly checks?: readonly string[]; readonly setup?: boolean }
  | { readonly kind: 'program' | 'measure' | 'command' }
  | undefined => {
  if (work.kind === 'verification') return work

  if (work.kind === 'program' || work.kind === 'measure' || work.kind === 'command') return { kind: work.kind }

  return undefined
}

const medianOf = (values: readonly number[]): number | undefined => {
  if (values.length === 0) return undefined
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
}

interface EnvSpan {
  readonly envKey: string
  readonly workUnitId: string | null
  readonly backend: RoomBackend
  readonly expectedMemoryMib: number
  readonly peakMemoryMib: number | null
  readonly mayUseMemoryMib: number | null
  readonly startedAt: Date
  readonly endedAt: Date | null
}

/**
 * Computes the highest concurrent expected and real peak memory sums across `spans` over `[since, now]`.
 * Sequential back-to-back spans (`a.endedAt === b.startedAt`) do not overlap.
 * Non-`vm` spans count in the expected sum at their recorded default size and are left out of the real sum.
 */
export const computeRoomMemorySums = (spans: readonly EnvSpan[], now: Date) => {
  type Event = { readonly at: number; readonly kind: -1 | 1; readonly span: EnvSpan }

  const events: Event[] = []

  for (const span of spans) {
    const start = span.startedAt.getTime()
    const end = Math.max(start, span.endedAt?.getTime() ?? now.getTime())

    events.push({ at: start, kind: 1, span })
    events.push({ at: end, kind: -1, span })
  }

  events.sort((a, b) => a.at - b.at || a.kind - b.kind)

  const active = new Map<string, EnvSpan>()
  let highestExpectedMib = 0
  let highestExpectedMayUseMib: number | undefined
  let highestExpectedAt: number | undefined
  let highestRealMib = 0
  let highestRealMayUseMib: number | undefined
  let highestRealAt: number | undefined

  const sample = (at: number) => {
    let expected = 0
    let real = 0
    let mayUse: number | undefined

    for (const span of active.values()) {
      expected += span.expectedMemoryMib

      if (span.backend === 'vm' && span.peakMemoryMib !== null) real += span.peakMemoryMib

      if (span.mayUseMemoryMib !== null)
        mayUse = mayUse === undefined ? span.mayUseMemoryMib : Math.min(mayUse, span.mayUseMemoryMib)
    }

    if (expected > highestExpectedMib || (expected > 0 && highestExpectedAt === undefined)) {
      highestExpectedMib = expected
      highestExpectedMayUseMib = mayUse
      highestExpectedAt = at
    }

    if (real > highestRealMib || (real > 0 && highestRealAt === undefined)) {
      highestRealMib = real
      highestRealMayUseMib = mayUse
      highestRealAt = at
    }
  }

  for (let i = 0; i < events.length;) {
    const at = events[i]?.at ?? 0

    while (i < events.length && events[i]?.at === at) {
      const event = events[i]

      if (event === undefined) break

      if (event.kind === -1) active.delete(event.span.envKey)
      else active.set(event.span.envKey, event.span)
      i += 1
    }

    sample(at)
  }

  const usedMoreThanReserved = spans.filter(
    span => span.backend === 'vm' && span.peakMemoryMib !== null && span.peakMemoryMib > span.expectedMemoryMib
  ).length

  const otherBackendWorkUnits = new Set(
    spans.flatMap(span => (span.backend !== 'vm' ? [span.workUnitId ?? span.envKey] : []))
  )

  return {
    highestExpected: {
      memoryMib: highestExpectedMib,
      ...(highestExpectedMayUseMib === undefined ? undefined : { mayUseMemoryMib: highestExpectedMayUseMib }),
      ...(highestExpectedAt === undefined ? undefined : { at: toDate(highestExpectedAt).toISOString() })
    } satisfies RunnerRoomMemorySum,
    highestReal: {
      memoryMib: highestRealMib,
      ...(highestRealMayUseMib === undefined ? undefined : { mayUseMemoryMib: highestRealMayUseMib }),
      ...(highestRealAt === undefined ? undefined : { at: toDate(highestRealAt).toISOString() })
    } satisfies RunnerRoomMemorySum,
    usedMoreThanReserved,
    otherBackendCount: otherBackendWorkUnits.size
  }
}

const refreshRunnerPeaks = (db: RoomDb, runnerId: string, now: Date) =>
  Effect.gen(function* () {
    const cutoff = toDate(now.getTime() - roomComparisonRetentionDays * dayMs)

    const spans = yield* db
      .select({
        envKey: runnerRoomEnvironments.envKey,
        workUnitId: runnerRoomEnvironments.workUnitId,
        backend: runnerRoomEnvironments.backend,
        expectedMemoryMib: runnerRoomEnvironments.expectedMemoryMib,
        peakMemoryMib: runnerRoomEnvironments.peakMemoryMib,
        mayUseMemoryMib: runnerRoomEnvironments.mayUseMemoryMib,
        startedAt: runnerRoomEnvironments.startedAt,
        endedAt: runnerRoomEnvironments.endedAt
      })
      .from(runnerRoomEnvironments)
      .where(
        and(
          eq(runnerRoomEnvironments.runnerId, runnerId),
          or(isNull(runnerRoomEnvironments.endedAt), gte(runnerRoomEnvironments.endedAt, cutoff))
        )
      )

    const { highestExpected, highestReal } = computeRoomMemorySums(spans, now)

    yield* db
      .insert(runnerRoomPeaks)
      .values({
        runnerId,
        highestExpectedMib: highestExpected.memoryMib,
        highestExpectedMayUseMib: highestExpected.mayUseMemoryMib ?? null,
        highestExpectedAt: highestExpected.at === undefined ? null : toDate(highestExpected.at),
        highestRealMib: highestReal.memoryMib,
        highestRealMayUseMib: highestReal.mayUseMemoryMib ?? null,
        highestRealAt: highestReal.at === undefined ? null : toDate(highestReal.at),
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: [runnerRoomPeaks.runnerId],
        set: {
          highestExpectedMib: highestExpected.memoryMib,
          highestExpectedMayUseMib: highestExpected.mayUseMemoryMib ?? null,
          highestExpectedAt: highestExpected.at === undefined ? null : toDate(highestExpected.at),
          highestRealMib: highestReal.memoryMib,
          highestRealMayUseMib: highestReal.mayUseMemoryMib ?? null,
          highestRealAt: highestReal.at === undefined ? null : toDate(highestReal.at),
          updatedAt: now
        }
      })
  })

const upsertEntry = (
  db: RoomDb,
  runnerId: string,
  meta: EntryMeta,
  mayUseMemoryMib: number,
  now: Date,
  update: {
    readonly autoStartedAt?: Date | undefined
    readonly waitedFor?: RoomReason | undefined
    readonly startedAt?: Date | undefined
    readonly heldReason?: RoomReason | undefined
  }
) =>
  Effect.gen(function* () {
    const [existing] = yield* db
      .select({
        autoStartedAt: runnerRoomEntries.autoStartedAt,
        waitedFor: runnerRoomEntries.waitedFor,
        startedAt: runnerRoomEntries.startedAt,
        heldReason: runnerRoomEntries.heldReason
      })
      .from(runnerRoomEntries)
      .where(and(eq(runnerRoomEntries.runnerId, runnerId), eq(runnerRoomEntries.entryKey, meta.entryKey)))
      .limit(1)

    const autoStartedAt = existing?.autoStartedAt ?? update.autoStartedAt ?? null
    // Keep the reason it waited for until `auto` would have started it.

    const waitedFor =
      existing?.autoStartedAt != null ? existing.waitedFor : (update.waitedFor ?? existing?.waitedFor ?? null)

    const startedAt = existing?.startedAt ?? update.startedAt ?? null

    const heldReason =
      existing?.heldReason ?? (autoStartedAt === null && startedAt !== null ? (update.heldReason ?? null) : null)

    if (existing === undefined) {
      yield* db
        .insert(runnerRoomEntries)
        .values({
          runnerId,
          entryKey: meta.entryKey,
          workUnitId: meta.workUnitId ?? null,
          unclaimedId: meta.unclaimedId ?? null,
          runId: meta.runId ?? null,
          repoBindingId: meta.repoBindingId ?? null,
          step: meta.step ?? null,
          kind: meta.kind,
          backend: meta.backend,
          expectedMemoryMib: meta.expectedMemoryMib,
          mayUseMemoryMib,
          autoStartedAt,
          waitedFor,
          startedAt,
          heldReason,
          firstSeenAt: now,
          lastSeenAt: now
        })
        .onConflictDoNothing()
    } else {
      yield* db
        .update(runnerRoomEntries)
        .set({
          expectedMemoryMib: meta.expectedMemoryMib,
          mayUseMemoryMib,
          autoStartedAt,
          waitedFor,
          startedAt,
          heldReason,
          lastSeenAt: now
        })
        .where(and(eq(runnerRoomEntries.runnerId, runnerId), eq(runnerRoomEntries.entryKey, meta.entryKey)))
    }
  })

const upsertRunningEnvironment = (
  db: RoomDb,
  input: {
    readonly runnerId: string
    readonly envKey: string
    readonly workUnitId?: string | undefined
    readonly unclaimedId?: string | undefined
    readonly environment?: string | undefined
    readonly kind: RunnerRoomItemKind
    readonly backend: RoomBackend
    readonly expectedMemoryMib: number
    readonly mayUseMemoryMib: number | null
    readonly startedAt: Date
  }
) =>
  db
    .insert(runnerRoomEnvironments)
    .values({
      runnerId: input.runnerId,
      envKey: input.envKey,
      workUnitId: input.workUnitId ?? null,
      unclaimedId: input.unclaimedId ?? null,
      environment: input.environment ?? null,
      kind: input.kind,
      backend: input.backend,
      expectedMemoryMib: input.expectedMemoryMib,
      peakMemoryMib: null,
      mayUseMemoryMib: input.mayUseMemoryMib,
      startedAt: input.startedAt,
      endedAt: null
    })
    .onConflictDoUpdate({
      target: [runnerRoomEnvironments.runnerId, runnerRoomEnvironments.envKey],
      set: {
        environment: sql`coalesce(${runnerRoomEnvironments.environment}, excluded.environment)`,
        expectedMemoryMib: input.expectedMemoryMib,
        mayUseMemoryMib: sql`CASE
          WHEN ${runnerRoomEnvironments.mayUseMemoryMib} IS NULL THEN excluded.may_use_memory_mib
          WHEN excluded.may_use_memory_mib IS NULL THEN ${runnerRoomEnvironments.mayUseMemoryMib}
          ELSE least(${runnerRoomEnvironments.mayUseMemoryMib}, excluded.may_use_memory_mib)
        END`
      }
    })

/**
 * Runs `roomPlan` for a Runner whose agents and checks both run in `vm`, recording only comparison data.
 * Never changes any claim decision; callers wrap errors/defects so failures are logged and ignored.
 */
export const recordRoomPlan = (
  db: RoomDb,
  claimant: RoomClaimant,
  options?: {
    readonly now?: Date | undefined
    readonly plan?: ((input: RoomPlanInput) => RoomPlan) | undefined
    readonly turn?: ClaimTurn | undefined
  }
): Effect.Effect<RoomPlanSnapshot | undefined, Error> =>
  Effect.gen(function* () {
    if (!runsRoomComparison(claimant)) return undefined

    const mayUseMemoryGib = claimant.appliedSettings?.memoryGib
    const mayUseCores = claimant.appliedSettings?.cpuCores

    if (mayUseMemoryGib === undefined || mayUseCores === undefined) return undefined

    const now = options?.now ?? (yield* currentDate)
    const mayUseMemoryMib = mayUseMemoryGib * gibMib
    const inEnvironments = environmentWorkOf(claimant)
    const agentFallback = otherSandboxOf(claimant.appliedSettings, claimant.settings, false)
    const checkFallback = otherSandboxOf(claimant.appliedSettings, claimant.settings, true)
    const isPersonal = claimant.personalOwnerUserId !== undefined

    const [holds, readings, turn] = yield* Effect.all([
      liveHolds(db, [claimant.runnerId], now),
      liveHarnessUsage(db, [claimant.runnerId], now),
      options?.turn !== undefined
        ? Effect.succeed(options.turn)
        : claimant.runnerReplicaId !== undefined && claimant.pool !== undefined
          ? replicaClaimTurn(db, claimant.runnerReplicaId, claimant.pool)
          : Effect.succeed<ClaimTurn>('overdue')
    ])

    const activeWork = yield* db
      .select({
        id: workUnits.id,
        kind: workUnits.kind,
        runId: runs.id,
        createdAt: workUnits.createdAt,
        outOfMemoryJson: workUnits.outOfMemoryJson,
        runSandbox: runs.sandbox,
        stepRepoBindingId: stepAttempts.repoBindingId,
        stepStartedAt: stepAttempts.startedAt,
        stepLaunchJson: stepAttempts.launchJson,
        stepKey: stepAttempts.stepKey,
        stepCheckout: stepAttempts.checkout,
        verificationRepoBindingId: runVerifications.repoBindingId,
        verificationStep: runVerifications.step,
        checksJson: runVerifications.checksJson,
        requestJson: runVerifications.requestJson,
        measureJson: runVerifications.measureJson,
        commandJson: runVerifications.commandJson,
        deployJson: runVerifications.deployJson,
        resolveJson: runVerifications.resolveJson,
        versionsJson: runVerifications.versionsJson,
        compareJson: runVerifications.compareJson,
        profileChangeJson: runVerifications.profileChangeJson,
        releaseBuildJson: runVerifications.releaseBuildJson,
        heldWorkJson: runVerifications.heldWorkJson
      })
      .from(workUnits)
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
      .leftJoin(runVerifications, eq(runVerifications.id, workUnits.id))
      .where(
        and(
          eq(workUnits.leaseOwnerId, claimant.runnerId),
          eq(workUnits.status, 'active'),
          isNotNull(workUnits.leaseId),
          gt(workUnits.leaseExpiresAt, now)
        )
      )

    const existingEnvStarts =
      activeWork.length === 0
        ? new Map<string, Date>()
        : new Map(
            (yield* db
              .select({
                workUnitId: runnerRoomEnvironments.workUnitId,
                startedAt: runnerRoomEnvironments.startedAt
              })
              .from(runnerRoomEnvironments)
              .where(
                and(
                  eq(runnerRoomEnvironments.runnerId, claimant.runnerId),
                  isNull(runnerRoomEnvironments.endedAt),
                  inArray(
                    runnerRoomEnvironments.workUnitId,
                    activeWork.map(row => row.id)
                  )
                )
              )).flatMap(row => (row.workUnitId === null ? [] : [[row.workUnitId, row.startedAt] as const]))
          )

    const occupants: RoomOccupant[] = []
    const runningWorkUnitIds = new Set<string>()
    const activeEnvWorkUnitIds = new Set<string>()

    for (const row of activeWork) {
      runningWorkUnitIds.add(row.id)
      const ranOutAtMib = row.outOfMemoryJson?.memoryMib

      if (row.kind === 'orchestration') {
        if (isPersonal) continue
        const backend: RoomBackend = inEnvironments.includes('programs') ? 'vm' : 'host'

        const expected = yield* expectedFor(db, claimant, {
          backend,
          work: { kind: 'program' },
          repoBindingId: undefined,
          ranOutAtMib
        })

        const startedAt = existingEnvStarts.get(row.id) ?? row.createdAt
        activeEnvWorkUnitIds.add(row.id)
        occupants.push({
          id: workUnitEntryKey(row.id),
          backend,
          work: { kind: 'program' },
          expected,
          state: 'running',
          runningForMillis: Math.max(0, now.getTime() - startedAt.getTime())
        })
        yield* upsertRunningEnvironment(db, {
          runnerId: claimant.runnerId,
          envKey: workUnitEntryKey(row.id),
          workUnitId: row.id,
          kind: 'program',
          backend,
          expectedMemoryMib: expected.memoryMib,
          mayUseMemoryMib,
          startedAt
        })
      } else if (row.kind === 'agent_step') {
        const subscriptionsBlockedBy = yield* readSubscriptionsBlockedBy(db, {
          runId: row.runId,
          repoBindingId: row.stepRepoBindingId
        })

        const backend = agentBackendOf({
          launch: row.stepLaunchJson,
          runSandbox: row.runSandbox,
          inEnvironments,
          subscriptionsBlockedBy,
          fallback: agentFallback
        })

        const expected = yield* expectedFor(db, claimant, {
          backend,
          work: { kind: 'agent' },
          repoBindingId: row.stepRepoBindingId,
          ranOutAtMib
        })

        const largestVerification =
          row.stepRepoBindingId === null
            ? undefined
            : {
                backend: inEnvironments.includes('checks') ? ('vm' as const) : checkFallback,
                expected: yield* expectedFor(db, claimant, {
                  backend: inEnvironments.includes('checks') ? 'vm' : checkFallback,
                  work: { kind: 'verification' },
                  repoBindingId: row.stepRepoBindingId
                })
              }

        const startedAt = existingEnvStarts.get(row.id) ?? row.stepStartedAt ?? row.createdAt
        activeEnvWorkUnitIds.add(row.id)
        occupants.push({
          id: workUnitEntryKey(row.id),
          backend,
          work: {
            kind: 'agent',
            runId: row.runId,
            ...(largestVerification === undefined ? undefined : { largestVerification })
          },
          expected,
          state: 'running',
          runningForMillis: Math.max(0, now.getTime() - startedAt.getTime())
        })
        yield* upsertRunningEnvironment(db, {
          runnerId: claimant.runnerId,
          envKey: workUnitEntryKey(row.id),
          workUnitId: row.id,
          kind: 'agent',
          backend,
          expectedMemoryMib: expected.memoryMib,
          mayUseMemoryMib,
          startedAt
        })
      } else {
        const work = verificationWorkOf({
          checksJson: row.checksJson ?? [],
          requestJson: row.requestJson,
          measureJson: row.measureJson,
          commandJson: row.commandJson,
          deployJson: row.deployJson,
          resolveJson: row.resolveJson,
          versionsJson: row.versionsJson,
          compareJson: row.compareJson,
          profileChangeJson: row.profileChangeJson,
          releaseBuildJson: row.releaseBuildJson,
          heldWorkJson: row.heldWorkJson
        })

        if (work === undefined) continue
        const planWork = roomWorkToPlan(work)

        if (planWork === undefined) continue

        const backend: RoomBackend =
          row.runSandbox === 'vm' || (row.runSandbox === null && inEnvironments.includes('checks'))
            ? 'vm'
            : checkFallback

        const expected = yield* expectedFor(db, claimant, {
          backend,
          work,
          repoBindingId: row.verificationRepoBindingId,
          ranOutAtMib
        })

        const startedAt = existingEnvStarts.get(row.id) ?? row.createdAt
        activeEnvWorkUnitIds.add(row.id)
        occupants.push({
          id: workUnitEntryKey(row.id),
          backend,
          work: planWork,
          expected,
          state: 'running',
          runningForMillis: Math.max(0, now.getTime() - startedAt.getTime())
        })
        yield* upsertRunningEnvironment(db, {
          runnerId: claimant.runnerId,
          envKey: workUnitEntryKey(row.id),
          workUnitId: row.id,
          kind: kindOfWork(work),
          backend,
          expectedMemoryMib: expected.memoryMib,
          mayUseMemoryMib,
          startedAt
        })
      }
    }

    // Active and queued unclaimed environments (`after_merge` and `preparation`).
    const unclaimedRows = yield* db
      .select({
        id: runnerUnclaimedEnvironments.id,
        kind: runnerUnclaimedEnvironments.kind,
        repoBindingId: runnerUnclaimedEnvironments.repoBindingId,
        workUnitId: runnerUnclaimedEnvironments.workUnitId,
        environment: runnerUnclaimedEnvironments.environment,
        wantedAt: runnerUnclaimedEnvironments.wantedAt,
        startedAt: runnerUnclaimedEnvironments.startedAt,
        endedAt: runnerUnclaimedEnvironments.endedAt
      })
      .from(runnerUnclaimedEnvironments)
      .where(
        and(eq(runnerUnclaimedEnvironments.runnerId, claimant.runnerId), isNull(runnerUnclaimedEnvironments.endedAt))
      )

    const activeUnclaimedIds = new Set<string>()
    const queue: RoomQueued[] = []
    const entries = new Map<string, EntryMeta>()

    const claimOrderFields = {
      claimRank: workUnits.claimRank,
      ships: claimShips,
      urgency: claimUrgency(now),
      overdueSince: claimOverdueSince(now, claimant),
      priority: claimPriority,
      rootRunCreatedAt: workUnits.rootRunCreatedAt,
      createdAt: workUnits.createdAt
    }

    const unclaimedWorkUnitIds = unclaimedRows.flatMap(row => (row.workUnitId === null ? [] : [row.workUnitId]))

    const unclaimedOrders =
      unclaimedWorkUnitIds.length === 0
        ? new Map<
            string,
            {
              readonly runId: string
              readonly urgency: number
              readonly overdueSince: Date | null
              readonly priority: number
              readonly rootRunCreatedAt: Date
              readonly createdAt: Date
            }
          >()
        : new Map(
            (yield* db
              .select({
                id: workUnits.id,
                runId: workUnits.runId,
                urgency: claimOrderFields.urgency,
                overdueSince: claimOrderFields.overdueSince,
                priority: claimOrderFields.priority,
                rootRunCreatedAt: claimOrderFields.rootRunCreatedAt,
                createdAt: claimOrderFields.createdAt
              })
              .from(workUnits)
              .where(inArray(workUnits.id, unclaimedWorkUnitIds))).map(row => [row.id, row] as const)
          )

    for (const row of unclaimedRows) {
      const entryKey = unclaimedEntryKey(row.id)

      const expected = yield* expectedFor(db, claimant, {
        backend: 'vm',
        work: { kind: row.kind },
        repoBindingId: row.repoBindingId
      })

      const order = row.workUnitId === null ? undefined : unclaimedOrders.get(row.workUnitId)

      entries.set(entryKey, {
        entryKey,
        unclaimedId: row.id,
        workUnitId: row.workUnitId ?? undefined,
        runId: order?.runId ?? undefined,
        repoBindingId: row.repoBindingId,
        kind: row.kind,
        backend: 'vm',
        expectedMemoryMib: expected.memoryMib
      })

      if (row.startedAt !== null) {
        activeUnclaimedIds.add(row.id)
        occupants.push({
          id: entryKey,
          backend: 'vm',
          work: { kind: row.kind },
          expected,
          state: 'running',
          runningForMillis: Math.max(0, now.getTime() - row.startedAt.getTime())
        })
        yield* upsertRunningEnvironment(db, {
          runnerId: claimant.runnerId,
          envKey: entryKey,
          unclaimedId: row.id,
          workUnitId: row.workUnitId ?? undefined,
          environment: row.environment ?? undefined,
          kind: row.kind,
          backend: 'vm',
          expectedMemoryMib: expected.memoryMib,
          mayUseMemoryMib,
          startedAt: row.startedAt
        })
      } else if (row.wantedAt !== null) {
        if (row.kind === 'after_merge') {
          queue.push({
            id: entryKey,
            backend: 'vm',
            work: { kind: 'after_merge' },
            expected,
            urgency: order?.urgency ?? NoPriority,
            overdueSince: order?.overdueSince ?? null,
            priority: order?.priority ?? NoPriority,
            rootRunCreatedAt: order?.rootRunCreatedAt ?? row.wantedAt,
            createdAt: row.wantedAt
          })
        } else {
          queue.push({
            id: entryKey,
            backend: 'vm',
            work: { kind: 'preparation' },
            expected,
            createdAt: row.wantedAt
          })
        }
      }
    }

    // Close open room environments for work/unclaimed envs that are no longer running.
    const openEnvs = yield* db
      .select({
        envKey: runnerRoomEnvironments.envKey,
        workUnitId: runnerRoomEnvironments.workUnitId,
        unclaimedId: runnerRoomEnvironments.unclaimedId
      })
      .from(runnerRoomEnvironments)
      .where(and(eq(runnerRoomEnvironments.runnerId, claimant.runnerId), isNull(runnerRoomEnvironments.endedAt)))

    for (const openEnv of openEnvs) {
      const stillRunning =
        openEnv.unclaimedId !== null
          ? activeUnclaimedIds.has(openEnv.unclaimedId)
          : openEnv.workUnitId !== null
            ? activeEnvWorkUnitIds.has(openEnv.workUnitId)
            : false

      if (!stillRunning) {
        yield* db
          .update(runnerRoomEnvironments)
          .set({ endedAt: now })
          .where(
            and(
              eq(runnerRoomEnvironments.runnerId, claimant.runnerId),
              eq(runnerRoomEnvironments.envKey, openEnv.envKey)
            )
          )
      }
    }

    // Build full queue the Runner could take under `auto` (no withoutEnvironments/withoutAgents/withoutChecks limits).
    const fullClaimantBase = {
      ...claimant,
      ...claimant.capabilities,
      inEnvironments,
      environmentMemoryMib: claimant.environmentMemoryMib,
      withoutEnvironments: false,
      withoutAgents: false,
      withoutChecks: false,
      withoutPrograms: false
    }

    // Note: pass pool: 'io' for orchestration/steps where needed; query both pools so checks waiting on compute are included.
    const queuedOrchestrations = isPersonal
      ? []
      : yield* db
          .select({
            id: workUnits.id,
            runId: runs.id,
            outOfMemoryJson: workUnits.outOfMemoryJson,
            ...claimOrderFields
          })
          .from(workUnits)
          .innerJoin(runs, eq(runs.id, workUnits.runId))
          .where(offeredOrchestration(db, fullClaimantBase, now))

    const queuedSteps = yield* db
      .select({
        id: workUnits.id,
        runId: runs.id,
        outOfMemoryJson: workUnits.outOfMemoryJson,
        stepKey: stepAttempts.stepKey,
        repoBindingId: stepAttempts.repoBindingId,
        checkout: stepAttempts.checkout,
        launchJson: stepAttempts.launchJson,
        runSandbox: runs.sandbox,
        projectPlatform: runPlatform,
        requestedByUserId: runRequester,
        ...claimOrderFields
      })
      .from(workUnits)
      .innerJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .where(
        or(
          offeredStep(db, { ...fullClaimantBase, pool: 'io' }, now),
          offeredStep(db, { ...fullClaimantBase, pool: 'compute' }, now)
        )
      )

    const queuedVerifications = yield* db
      .select({
        id: workUnits.id,
        runId: runs.id,
        outOfMemoryJson: workUnits.outOfMemoryJson,
        runSandbox: runs.sandbox,
        repoBindingId: runVerifications.repoBindingId,
        step: runVerifications.step,
        checksJson: runVerifications.checksJson,
        requestJson: runVerifications.requestJson,
        measureJson: runVerifications.measureJson,
        commandJson: runVerifications.commandJson,
        deployJson: runVerifications.deployJson,
        resolveJson: runVerifications.resolveJson,
        versionsJson: runVerifications.versionsJson,
        compareJson: runVerifications.compareJson,
        profileChangeJson: runVerifications.profileChangeJson,
        releaseBuildJson: runVerifications.releaseBuildJson,
        heldWorkJson: runVerifications.heldWorkJson,
        ...claimOrderFields
      })
      .from(workUnits)
      .innerJoin(runVerifications, eq(runVerifications.id, workUnits.id))
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .where(
        or(
          offeredVerification(db, { ...fullClaimantBase, pool: 'io' }, now),
          offeredVerification(db, { ...fullClaimantBase, pool: 'compute' }, now)
        )
      )

    for (const row of queuedOrchestrations) {
      const entryKey = workUnitEntryKey(row.id)
      const backend: RoomBackend = inEnvironments.includes('programs') ? 'vm' : 'host'

      const expected = yield* expectedFor(db, claimant, {
        backend,
        work: { kind: 'program' },
        repoBindingId: undefined,
        ranOutAtMib: row.outOfMemoryJson?.memoryMib
      })

      entries.set(entryKey, {
        entryKey,
        workUnitId: row.id,
        runId: row.runId,
        kind: 'program',
        backend,
        expectedMemoryMib: expected.memoryMib
      })
      queue.push({
        id: entryKey,
        backend,
        work: { kind: 'program' },
        expected,
        rank: claimRankOf(row.claimRank, row.ships),
        urgency: row.urgency,
        overdueSince: row.overdueSince,
        priority: row.priority,
        rootRunCreatedAt: row.rootRunCreatedAt,
        createdAt: row.createdAt
      })
    }

    for (const row of queuedSteps) {
      if (row.launchJson === null) continue
      const entryKey = workUnitEntryKey(row.id)

      const subscriptionsBlockedBy = yield* readSubscriptionsBlockedBy(db, {
        runId: row.runId,
        repoBindingId: row.repoBindingId
      })

      const backend = agentBackendOf({
        launch: row.launchJson,
        runSandbox: row.runSandbox,
        inEnvironments,
        subscriptionsBlockedBy,
        fallback: agentFallback
      })

      const expected = yield* expectedFor(db, claimant, {
        backend,
        work: { kind: 'agent' },
        repoBindingId: row.repoBindingId,
        ranOutAtMib: row.outOfMemoryJson?.memoryMib
      })

      const largestVerification =
        row.repoBindingId === null
          ? undefined
          : {
              backend: inEnvironments.includes('checks') ? ('vm' as const) : checkFallback,
              expected: yield* expectedFor(db, claimant, {
                backend: inEnvironments.includes('checks') ? 'vm' : checkFallback,
                work: { kind: 'verification' },
                repoBindingId: row.repoBindingId
              })
            }

      const projectPlatform = worksInProject(row) ? row.projectPlatform : null

      const choices = agentChoicesOf({
        supply: claimant.capabilities,
        launch: row.launchJson,
        projectPlatform,
        runSandbox: row.runSandbox,
        requestedByUserId: row.requestedByUserId,
        subscriptionsBlockedBy,
        readings,
        holds,
        now
      })

      entries.set(entryKey, {
        entryKey,
        workUnitId: row.id,
        runId: row.runId,
        repoBindingId: row.repoBindingId ?? undefined,
        step: row.stepKey,
        kind: 'agent',
        backend,
        expectedMemoryMib: expected.memoryMib
      })
      queue.push({
        id: entryKey,
        backend,
        work: {
          kind: 'agent',
          choices,
          ...(largestVerification === undefined ? undefined : { largestVerification })
        },
        expected,
        rank: claimRankOf(row.claimRank, row.ships),
        urgency: row.urgency,
        overdueSince: row.overdueSince,
        priority: row.priority,
        rootRunCreatedAt: row.rootRunCreatedAt,
        createdAt: row.createdAt
      })
    }

    for (const row of queuedVerifications) {
      const work = verificationWorkOf(row)

      if (work === undefined) continue
      const planWork = roomWorkToPlan(work)

      if (planWork === undefined) continue
      const entryKey = workUnitEntryKey(row.id)

      const backend: RoomBackend =
        row.runSandbox === 'vm' || (row.runSandbox === null && inEnvironments.includes('checks')) ? 'vm' : checkFallback

      const expected = yield* expectedFor(db, claimant, {
        backend,
        work,
        repoBindingId: row.repoBindingId,
        ranOutAtMib: row.outOfMemoryJson?.memoryMib
      })

      entries.set(entryKey, {
        entryKey,
        workUnitId: row.id,
        runId: row.runId,
        repoBindingId: row.repoBindingId,
        step: row.step,
        kind: kindOfWork(work),
        backend,
        expectedMemoryMib: expected.memoryMib
      })
      queue.push({
        id: entryKey,
        backend,
        work: planWork.kind === 'verification' ? { ...planWork, runId: row.runId } : planWork,
        expected,
        rank: claimRankOf(row.claimRank, row.ships),
        urgency: row.urgency,
        overdueSince: row.overdueSince,
        priority: row.priority,
        rootRunCreatedAt: row.rootRunCreatedAt,
        createdAt: row.createdAt
      })
    }

    const planFn = options?.plan ?? roomPlan

    const plan = planFn({
      queue,
      occupants,
      mayUse: { memoryMib: mayUseMemoryMib, cores: mayUseCores, processorFactor: RoomProcessorFactor },
      turn
    })

    const startsIds = new Set(plan.starts.map(start => start.id))
    const waitsById = new Map(plan.waits.map(wait => [wait.id, wait.reason]))

    for (const start of plan.starts) {
      const meta = entries.get(start.id)

      if (meta !== undefined)
        yield* upsertEntry(db, claimant.runnerId, meta, mayUseMemoryMib, now, { autoStartedAt: now })
    }

    for (const wait of plan.waits) {
      const meta = entries.get(wait.id)

      if (meta !== undefined)
        yield* upsertEntry(db, claimant.runnerId, meta, mayUseMemoryMib, now, { waitedFor: wait.reason })
    }

    yield* refreshRunnerPeaks(db, claimant.runnerId, now)

    return { runnerId: claimant.runnerId, now, mayUseMemoryMib, plan, entries, waitsById, startsIds }
  })

/**
 * Records that the set numbers started `workUnitId` at `snapshot.now`, noting `heldReason` if `auto` would have held
 * it at that moment and never started it earlier.
 */
export const recordRoomClaimStarted = (
  db: RoomDb,
  input: {
    readonly runnerId: string
    readonly snapshot: RoomPlanSnapshot | undefined
    readonly workUnitId: string
    readonly now?: Date | undefined
  }
) =>
  Effect.gen(function* () {
    const { snapshot, runnerId, workUnitId } = input

    if (snapshot === undefined) return
    const now = input.now ?? snapshot.now
    const entryKey = workUnitEntryKey(workUnitId)
    const meta = snapshot.entries.get(entryKey)

    if (meta === undefined) return
    const waitReason = snapshot.waitsById.get(entryKey)

    yield* upsertEntry(db, runnerId, meta, snapshot.mayUseMemoryMib, now, {
      startedAt: now,
      ...(snapshot.startsIds.has(entryKey) ? { autoStartedAt: now } : { heldReason: waitReason })
    })
    yield* upsertRunningEnvironment(db, {
      runnerId,
      envKey: entryKey,
      workUnitId,
      kind: meta.kind,
      backend: meta.backend,
      expectedMemoryMib: meta.expectedMemoryMib,
      mayUseMemoryMib: snapshot.mayUseMemoryMib,
      startedAt: now
    })
    yield* refreshRunnerPeaks(db, runnerId, now)
  })

/** Updates room comparison records when an unclaimed Environment transitions (`wanted`, `started`, `ended`). */
export const recordRoomUnclaimedTransition = (
  db: RoomDb,
  claimant: RoomClaimant,
  input: {
    readonly id: string
    readonly state: 'wanted' | 'started' | 'ended'
    readonly at: Date
    readonly environment?: string | undefined
    readonly now?: Date | undefined
    readonly plan?: ((input: RoomPlanInput) => RoomPlan) | undefined
  }
) =>
  Effect.gen(function* () {
    if (!runsRoomComparison(claimant)) return
    const now = input.now ?? (yield* currentDate)
    const entryKey = unclaimedEntryKey(input.id)

    if (input.state === 'started') {
      const [row] = yield* db
        .select({
          kind: runnerUnclaimedEnvironments.kind,
          repoBindingId: runnerUnclaimedEnvironments.repoBindingId,
          workUnitId: runnerUnclaimedEnvironments.workUnitId,
          environment: runnerUnclaimedEnvironments.environment,
          startedAt: runnerUnclaimedEnvironments.startedAt
        })
        .from(runnerUnclaimedEnvironments)
        .where(
          and(eq(runnerUnclaimedEnvironments.runnerId, claimant.runnerId), eq(runnerUnclaimedEnvironments.id, input.id))
        )
        .limit(1)

      if (row !== undefined) {
        const expected = yield* expectedFor(db, claimant, {
          backend: 'vm',
          work: { kind: row.kind },
          repoBindingId: row.repoBindingId
        })

        const mayUseMemoryMib =
          claimant.appliedSettings?.memoryGib === undefined ? null : claimant.appliedSettings.memoryGib * gibMib

        const [existing] = yield* db
          .select({ autoStartedAt: runnerRoomEntries.autoStartedAt, waitedFor: runnerRoomEntries.waitedFor })
          .from(runnerRoomEntries)
          .where(and(eq(runnerRoomEntries.runnerId, claimant.runnerId), eq(runnerRoomEntries.entryKey, entryKey)))
          .limit(1)

        const startedAt = row.startedAt ?? input.at

        yield* upsertEntry(
          db,
          claimant.runnerId,
          {
            entryKey,
            unclaimedId: input.id,
            workUnitId: row.workUnitId ?? undefined,
            repoBindingId: row.repoBindingId,
            kind: row.kind,
            backend: 'vm',
            expectedMemoryMib: expected.memoryMib
          },
          mayUseMemoryMib ?? 0,
          now,
          {
            startedAt,
            ...(existing?.autoStartedAt == null && existing?.waitedFor != null
              ? { heldReason: existing.waitedFor }
              : undefined)
          }
        )
        yield* upsertRunningEnvironment(db, {
          runnerId: claimant.runnerId,
          envKey: entryKey,
          unclaimedId: input.id,
          workUnitId: row.workUnitId ?? undefined,
          environment: input.environment ?? row.environment ?? undefined,
          kind: row.kind,
          backend: 'vm',
          expectedMemoryMib: expected.memoryMib,
          mayUseMemoryMib,
          startedAt
        })
      }
    } else if (input.state === 'ended') {
      yield* db
        .update(runnerRoomEnvironments)
        .set({ endedAt: input.at })
        .where(and(eq(runnerRoomEnvironments.runnerId, claimant.runnerId), eq(runnerRoomEnvironments.envKey, entryKey)))
    }

    yield* recordRoomPlan(db, claimant, { now, plan: input.plan })
  })

/** Records real peak memory from reported sizes onto matching `runner_room_environments` rows and updates Runner peaks. */
export const syncRoomEnvironmentSizes = (
  db: RoomDb,
  input: { readonly runnerId: string; readonly sizes: readonly ReportedSize[]; readonly now?: Date | undefined }
) =>
  Effect.gen(function* () {
    if (input.sizes.length === 0) return
    const now = input.now ?? (yield* currentDate)
    let updatedAny = false

    for (const size of input.sizes) {
      const byEnvironment = yield* db
        .select({
          envKey: runnerRoomEnvironments.envKey,
          peakMemoryMib: runnerRoomEnvironments.peakMemoryMib,
          endedAt: runnerRoomEnvironments.endedAt
        })
        .from(runnerRoomEnvironments)
        .where(
          and(
            eq(runnerRoomEnvironments.runnerId, input.runnerId),
            eq(runnerRoomEnvironments.environment, size.environment)
          )
        )
        .limit(1)

      if (byEnvironment[0] !== undefined) {
        const current = byEnvironment[0]

        yield* db
          .update(runnerRoomEnvironments)
          .set({ peakMemoryMib: Math.max(current.peakMemoryMib ?? 0, size.peakMemoryMib) })
          .where(
            and(eq(runnerRoomEnvironments.runnerId, input.runnerId), eq(runnerRoomEnvironments.envKey, current.envKey))
          )
        updatedAny = true
        continue
      }

      if (size.workUnitId === undefined) continue

      const matchingByUnit = yield* db
        .select({
          envKey: runnerRoomEnvironments.envKey,
          environment: runnerRoomEnvironments.environment,
          kind: runnerRoomEnvironments.kind,
          backend: runnerRoomEnvironments.backend,
          expectedMemoryMib: runnerRoomEnvironments.expectedMemoryMib,
          mayUseMemoryMib: runnerRoomEnvironments.mayUseMemoryMib,
          peakMemoryMib: runnerRoomEnvironments.peakMemoryMib,
          startedAt: runnerRoomEnvironments.startedAt
        })
        .from(runnerRoomEnvironments)
        .where(
          and(
            eq(runnerRoomEnvironments.runnerId, input.runnerId),
            eq(runnerRoomEnvironments.workUnitId, size.workUnitId)
          )
        )
        .orderBy(asc(runnerRoomEnvironments.startedAt))

      const unassigned = matchingByUnit.find(row => row.environment === null)

      if (unassigned !== undefined) {
        yield* db
          .update(runnerRoomEnvironments)
          .set({
            environment: size.environment,
            peakMemoryMib: Math.max(unassigned.peakMemoryMib ?? 0, size.peakMemoryMib)
          })
          .where(
            and(
              eq(runnerRoomEnvironments.runnerId, input.runnerId),
              eq(runnerRoomEnvironments.envKey, unassigned.envKey)
            )
          )
        updatedAny = true
      } else if (matchingByUnit[0] !== undefined) {
        // Retry in a separate Environment for the same Work Unit: record it as its own Environment row.
        const first = matchingByUnit[0]
        const endedAt = toDate(Math.min((parseDate(size.endedAt) ?? now).getTime(), now.getTime()))
        const startedAt = toDate(Math.max(0, endedAt.getTime() - size.durationMillis))

        yield* db
          .insert(runnerRoomEnvironments)
          .values({
            runnerId: input.runnerId,
            envKey: retryEnvKey(size.environment),
            workUnitId: size.workUnitId,
            unclaimedId: null,
            environment: size.environment,
            kind: first.kind,
            backend: first.backend,
            expectedMemoryMib: first.expectedMemoryMib,
            peakMemoryMib: size.peakMemoryMib,
            mayUseMemoryMib: first.mayUseMemoryMib,
            startedAt,
            endedAt
          })
          .onConflictDoUpdate({
            target: [runnerRoomEnvironments.runnerId, runnerRoomEnvironments.envKey],
            set: {
              peakMemoryMib: sql`greatest(coalesce(${runnerRoomEnvironments.peakMemoryMib}, 0), ${size.peakMemoryMib})`
            }
          })
        updatedAny = true
      }
    }

    if (updatedAny) yield* refreshRunnerPeaks(db, input.runnerId, now)
  })

/** Returns the Step 2 `auto` comparison for a Runner over the last `days` (default 7, max 30). */
export const runnerRoomOf = (
  db: Pick<Transaction, 'select'>,
  input: {
    readonly runnerId: string
    readonly workspaceIds: readonly string[]
    readonly days?: number | undefined
    readonly now?: Date | undefined
  }
): Effect.Effect<RunnerRoom, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)
    const days = Math.min(roomMaxDays, Math.max(1, Math.trunc(input.days ?? roomDefaultDays)))
    const since = toDate(now.getTime() - days * dayMs)
    const reader = yield* TeamReader

    const rows = yield* db
      .select()
      .from(runnerRoomEntries)
      .where(and(eq(runnerRoomEntries.runnerId, input.runnerId), gte(runnerRoomEntries.lastSeenAt, since)))
      .orderBy(
        desc(
          sql`coalesce(${runnerRoomEntries.startedAt}, ${runnerRoomEntries.autoStartedAt}, ${runnerRoomEntries.lastSeenAt})`
        ),
        asc(runnerRoomEntries.entryKey)
      )

    const envSpans = yield* db
      .select({
        envKey: runnerRoomEnvironments.envKey,
        workUnitId: runnerRoomEnvironments.workUnitId,
        backend: runnerRoomEnvironments.backend,
        expectedMemoryMib: runnerRoomEnvironments.expectedMemoryMib,
        peakMemoryMib: runnerRoomEnvironments.peakMemoryMib,
        mayUseMemoryMib: runnerRoomEnvironments.mayUseMemoryMib,
        startedAt: runnerRoomEnvironments.startedAt,
        endedAt: runnerRoomEnvironments.endedAt
      })
      .from(runnerRoomEnvironments)
      .where(
        and(
          eq(runnerRoomEnvironments.runnerId, input.runnerId),
          or(isNull(runnerRoomEnvironments.endedAt), gte(runnerRoomEnvironments.endedAt, since))
        )
      )

    const { highestExpected, highestReal, usedMoreThanReserved, otherBackendCount } = computeRoomMemorySums(
      envSpans,
      now
    )

    const runIds = [...new Set(rows.flatMap(row => (row.runId === null ? [] : [row.runId])))]

    const readableRunIds =
      runIds.length === 0 || input.workspaceIds.length === 0
        ? new Set<string>()
        : new Set(
            (yield* db
              .select({ id: runs.id })
              .from(runs)
              .where(
                and(inArray(runs.id, runIds), inArray(runs.workspaceId, input.workspaceIds), readableRun(reader))
              )).map(row => row.id)
          )

    const repositories =
      rows.some(row => row.repoBindingId !== null) && input.workspaceIds.length > 0
        ? yield* readableRepositories(db, input.workspaceIds)
        : new Map<string, never>()

    const items: RunnerRoomItem[] = []
    let hidden = 0
    let heldCount = 0
    const diffs: number[] = []

    for (const row of rows) {
      const diff =
        row.autoStartedAt !== null && row.startedAt !== null
          ? row.autoStartedAt.getTime() - row.startedAt.getTime()
          : undefined

      if (diff !== undefined) diffs.push(diff)

      if (row.heldReason !== null && row.startedAt !== null) heldCount += 1

      const canRead =
        row.runId !== null
          ? readableRunIds.has(row.runId) && (row.repoBindingId === null || repositories.has(row.repoBindingId))
          : row.repoBindingId !== null && repositories.has(row.repoBindingId)

      if (!canRead) {
        hidden += 1
        continue
      }

      const repository = row.repoBindingId === null ? undefined : repositories.get(row.repoBindingId)

      items.push({
        id: row.unclaimedId ?? row.workUnitId ?? row.entryKey,
        kind: row.kind,
        ...(row.workUnitId === null ? undefined : { workUnitId: row.workUnitId }),
        ...(row.runId === null ? undefined : { runId: row.runId }),
        ...(row.step === null ? undefined : { step: row.step }),
        ...(repository === undefined ? undefined : { repository }),
        backend: row.backend,
        ...(row.autoStartedAt === null ? undefined : { autoStartedAt: row.autoStartedAt.toISOString() }),
        ...(row.waitedFor === null ? undefined : { waitedFor: row.waitedFor }),
        ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() }),
        ...(row.heldReason === null ? undefined : { heldReason: row.heldReason }),
        ...(diff === undefined ? undefined : { differenceMillis: diff })
      })
    }

    const median = medianOf(diffs)
    const total = diffs.length === 0 ? undefined : diffs.reduce((sum, d) => sum + d, 0)

    return {
      days,
      since: since.toISOString(),
      note: runnerRoomNote,
      items,
      hidden,
      ...(median === undefined ? undefined : { earlierOrLaterMedianMillis: median }),
      ...(total === undefined ? undefined : { earlierOrLaterTotalMillis: total }),
      heldCount,
      usedMoreThanReserved,
      highestExpected,
      highestReal,
      otherBackendCount
    }
  })

/** Deletes room comparison records older than `retentionDays` (default 30 days). */
export const pruneRunnerRoom = (options?: { readonly retentionDays?: number }) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const retentionDays = options?.retentionDays ?? roomComparisonRetentionDays
    const cutoff = toDate((yield* currentDate).getTime() - retentionDays * dayMs)

    const entries = yield* db
      .delete(runnerRoomEntries)
      .where(sql`${runnerRoomEntries.lastSeenAt} < ${cutoff.toISOString()}::timestamp`)
      .returning({ key: runnerRoomEntries.entryKey })

    const environments = yield* db
      .delete(runnerRoomEnvironments)
      .where(
        sql`coalesce(${runnerRoomEnvironments.endedAt}, ${runnerRoomEnvironments.startedAt}) < ${cutoff.toISOString()}::timestamp`
      )
      .returning({ key: runnerRoomEnvironments.envKey })

    const peaks = yield* db
      .delete(runnerRoomPeaks)
      .where(sql`${runnerRoomPeaks.updatedAt} < ${cutoff.toISOString()}::timestamp`)
      .returning({ id: runnerRoomPeaks.runnerId })

    return { entries: entries.length, environments: environments.length, peaks: peaks.length }
  })
