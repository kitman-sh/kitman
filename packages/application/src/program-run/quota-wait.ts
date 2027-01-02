import {
  choicesThatCanRun,
  ClassifierNeeds,
  claudeSubscriptionVariable,
  harnessesThatCanRun,
  hasHarnessUsageLeft,
  firstHoldToEnd,
  JudgementNeeds,
  liveUsageWindows,
  type HarnessSupply,
  type HarnessUsageReading,
  type HarnessWayIn,
  type LoopCheckout,
  launchChoices,
  loginNeeds,
  offeredChoice,
  type AgentChoice,
  type RunnerHarnessHold,
  type RunnerHarnessUsageEntry,
  type SkippedChoice,
  stepWayIn,
  projectNeeds,
  type PolicyLevel,
  type ProjectPlatform,
  type RunSandbox,
  type StepNeeds
} from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { kitVersions, runnerHarnessHolds, runnerHarnessUsage, runners, runs, type ProgramStepLaunch } from '@kitman/db'
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import { runPlatform, worksInProject } from '../project-platform'
import { readSubscriptionsBlockedBy } from '../subscription-policy'
import { agentStepCapabilities, agentStepRunSandbox, claimantsOf, onlineRunnersOf, type WorkNeed } from '../runner-fit'
import { runRequester } from './shared'

export type StepChoices = AgentChoice & Pick<ProgramStepLaunch, 'choices' | 'failedToStart' | 'cannotServe'>

type Harnessed = { readonly harness: string; readonly model: string }

const runsOn = (choice: AgentChoice, { harness, model }: Harnessed) =>
  choice.harness === harness && (choice.model ?? '') === model

const refusals = (launch: StepChoices): readonly (RunnerHarnessHold & { readonly offDefault?: true })[] => [
  ...(launch.failedToStart ?? []).map(failed => ({ ...failed, reason: 'failed_to_start' as const })),
  ...(launch.cannotServe ?? [])
]

export const passedOver = (launch: StepChoices, now: Date) =>
  refusals(launch).filter(refused => refused.until === undefined || toDate(refused.until) > now)

/**
 * The Step's choices, each with its place among the Agent's. One that names no Harness stays on the default it was
 * refused on, so that no Runner with another default offers it: not while it is passed over, nor once a quota that is
 * not the Runner's default's resets. `offeredAttempt` reads the same in SQL.
 */
export const placedStepChoices = (
  launch: StepChoices
): readonly { readonly choice: AgentChoice; readonly place: number }[] => {
  const choices = launchChoices(launch)

  return choices.flatMap((choice, place) => {
    if (choice.harness !== undefined) return [{ choice, place }]

    const refused = refusedAs(launch, choice)

    return refused.length === 0
      ? [{ choice, place }]
      : refused
          .filter(each => !choices.some(pinned => runsOn(pinned, each)))
          .map(({ harness }) => ({ choice: { ...choice, harness }, place }))
  })
}

/** What of its Run decides how a Step may sign in. */
interface StepRun {
  readonly requestedByUserId: string | null
  /** The level that blocks subscription logins for the Step, null for none. */
  readonly subscriptionsBlockedBy: PolicyLevel | null
}

/**
 * What a launch needs of its Harness, for whoever requested its Run and the level that blocks subscription logins for
 * it: a Judgement's runs with no tools but Kitman's.
 */
export const stepNeeds = (
  launch: Pick<
    ProgramStepLaunch,
    'agentId' | 'untrustedEvidence' | 'toolless' | 'sandbox' | 'finishedWork' | 'secrets'
  >,
  projectPlatform: ProjectPlatform | null,
  run: StepRun & { readonly sandbox: RunSandbox | null }
): StepNeeds => ({
  ...(launch.toolless === true ? ClassifierNeeds : launch.untrustedEvidence !== undefined ? JudgementNeeds : undefined),
  ...projectNeeds(projectPlatform),
  ...(launch.finishedWork !== true && run.sandbox !== null ? { sandbox: run.sandbox } : undefined),
  ...launchLoginNeeds(launch, run)
})

const launchLoginNeeds = (
  launch: Pick<ProgramStepLaunch, 'sandbox' | 'finishedWork' | 'secrets'>,
  { requestedByUserId, subscriptionsBlockedBy }: StepRun
) =>
  loginNeeds({
    requestedByUserId,
    subscriptionsBlockedBy,
    secrets: launch.secrets ?? [],
    finishedWork: launch.finishedWork === true,
    sandbox: launch.sandbox ?? null
  })

/** What a Step that may launch on `choices` needs of its Runner. */
export const launchNeed = (
  step: StepRun & {
    readonly launch: Pick<ProgramStepLaunch, 'sandbox' | 'applyChange' | 'surfaces' | 'finishedWork' | 'secrets'>
    readonly choices: readonly AgentChoice[]
    readonly repoBindingId: string | null
    readonly projectPlatform: ProjectPlatform | null
    readonly runSandbox: RunSandbox | null
  }
): Extract<WorkNeed, { readonly kind: 'agent_step' }> => {
  const { launch, choices, projectPlatform, runSandbox } = step
  const sandbox = launch.sandbox ?? null
  const appliesChange = launch.applyChange !== undefined
  const usesSurfaces = launch.surfaces !== undefined
  const finishedWork = launch.finishedWork === true

  return {
    kind: 'agent_step',
    choices,
    sandbox,
    projectPlatform,
    capabilities: agentStepCapabilities({
      appliesChange,
      usesSurfaces,
      finishedWork,
      inRepository: step.repoBindingId !== null
    }),
    ...agentStepRunSandbox({
      finishedWork,
      onSubscription:
        step.subscriptionsBlockedBy === null && launch.secrets?.includes(claudeSubscriptionVariable) === true,
      sandbox,
      stepPlatform: projectPlatform,
      runSandbox
    }),
    ...launchLoginNeeds(launch, step)
  }
}

export const stepChoices = (launch: StepChoices): readonly AgentChoice[] =>
  placedStepChoices(launch).map(({ choice }) => choice)

const refusedAs = (launch: StepChoices, choice: AgentChoice) =>
  refusals(launch).filter(each =>
    choice.harness === undefined
      ? each.offDefault === undefined && each.model === (choice.model ?? '')
      : runsOn(choice, each)
  )

/**
 * Why a claim that offered `skipped` before its choice passed over the Agent's first choice, when that choice is a later
 * one; undefined when it is the first. A first choice `stepChoices` leaves out was refused, by this attempt or an
 * earlier one.
 */
export const firstPassedOver = (
  launch: StepChoices,
  placed: ReturnType<typeof placedStepChoices>,
  skipped: readonly SkippedChoice[]
) => {
  const place = placed[skipped.length]?.place ?? 0

  return { place, ...(place === 0 ? undefined : { firstPassedOver: firstChoicePassedOver(launch, placed, skipped) }) }
}

const firstChoicePassedOver = (
  launch: StepChoices,
  placed: ReturnType<typeof placedStepChoices>,
  skipped: readonly SkippedChoice[]
): SkippedChoice | undefined => {
  const shown = skipped.find((_, index) => placed[index]?.place === 0)

  if (shown !== undefined) return shown
  const first = launchChoices(launch)[0] ?? {}
  const [refused] = refusedAs(launch, first)

  return refused === undefined
    ? undefined
    : {
        ...first,
        harness: refused.harness,
        reason: refused.reason,
        ...(refused.until === undefined ? undefined : { until: refused.until })
      }
}

/** The Step's choices that a Runner may launch now or once a quota resets. */
export const openChoices = (launch: StepChoices) =>
  stepChoices(launch).filter(
    choice => !refusals(launch).some(refused => refused.until === undefined && runsOn(choice, refused))
  )

export const hasUntriedChoice = (launch: StepChoices, now: Date) =>
  stepChoices(launch).some(choice => !passedOver(launch, now).some(refused => runsOn(choice, refused)))

const earliest = (dates: readonly Date[]) => dates.toSorted((a, b) => a.getTime() - b.getTime())[0]

export const nextReset = (launch: StepChoices, now: Date) =>
  earliest(passedOver(launch, now).flatMap(({ until }) => (until === undefined ? [] : [toDate(until)])))

/** Whether no choice that names no Harness was refused on `refused`, by this attempt or an earlier one. */
export const refusedOffDefault = (launch: ProgramStepLaunch, refused: Harnessed) =>
  launch.offDefault === true &&
  refusals(launch).every(
    each => each.harness !== refused.harness || each.model !== refused.model || each.offDefault === true
  )

/** When the first known reset gives a Step that passes over its every choice one back. */
export const quotaWait = (launch: StepChoices, now: Date) =>
  hasUntriedChoice(launch, now) ? undefined : nextReset(launch, now)

export const liveHolds = (
  tx: Pick<Transaction, 'select'>,
  runnerIds: readonly string[],
  now: Date
): Effect.Effect<readonly (RunnerHarnessHold & { readonly runnerId: string })[], Error> =>
  runnerIds.length === 0
    ? Effect.succeed([])
    : Effect.map(
        tx
          .select({
            runnerId: runnerHarnessHolds.runnerId,
            harness: runnerHarnessHolds.harness,
            model: runnerHarnessHolds.model,
            wayIn: runnerHarnessHolds.wayIn,
            reason: runnerHarnessHolds.reason,
            until: runnerHarnessHolds.until
          })
          .from(runnerHarnessHolds)
          .where(and(inArray(runnerHarnessHolds.runnerId, [...runnerIds]), gt(runnerHarnessHolds.until, now))),
        rows =>
          rows.map(
            row =>
              ({
                runnerId: row.runnerId,
                harness: row.harness,
                model: row.model,
                ...(row.wayIn === null ? undefined : { wayIn: row.wayIn }),
                reason: row.reason,
                until: row.until.toISOString()
              }) satisfies RunnerHarnessHold & { readonly runnerId: string }
          )
      )

/**
 * Records a Runner's usage reading for the Step's `(harness, model, wayIn)`.
 * Keeps only window shares, durations, and reset/read timestamps; the newest reading of the same way in wins.
 */
export const recordHarnessUsage = (
  tx: Pick<Transaction, 'insert'>,
  at: { readonly runnerId: string; readonly launch: Pick<ProgramStepLaunch, 'harness' | 'model' | 'wayIn'> | null },
  reading: HarnessUsageReading | undefined,
  now: Date
) =>
  Effect.gen(function* () {
    const harness = at.launch?.harness
    const wayIn = at.launch?.wayIn

    if (reading === undefined || harness === undefined || wayIn === undefined) return
    const readAtMs = Date.parse(reading.readAt)

    if (!Number.isFinite(readAtMs)) return

    const windows = reading.windows.map(window => ({
      usedPercent: window.usedPercent,
      windowMinutes: window.windowMinutes,
      ...(window.resetsAt === undefined ? undefined : { resetsAt: window.resetsAt })
    }))

    if (windows.length === 0) return
    const readAt = toDate(readAtMs)

    yield* tx
      .insert(runnerHarnessUsage)
      .values({
        runnerId: at.runnerId,
        workspaceId: sql`(SELECT ${runners.workspaceId} FROM ${runners} WHERE ${runners.id} = ${at.runnerId})`,
        harness,
        model: at.launch?.model ?? '',
        wayIn,
        windowsJson: windows,
        readAt,
        createdAt: now,
        updatedAt: now
      })
      .onConflictDoUpdate({
        target: [
          runnerHarnessUsage.runnerId,
          runnerHarnessUsage.harness,
          runnerHarnessUsage.model,
          runnerHarnessUsage.wayIn
        ],
        set: {
          windowsJson: sql`excluded.windows_json`,
          readAt: sql`excluded.read_at`,
          updatedAt: now
        },
        setWhere: sql`excluded.read_at >= ${runnerHarnessUsage.readAt}`
      })
  })

/** Live usage readings for `runnerIds` at `now`, dropping windows past their reset and empty entries. */
export const liveHarnessUsage = (
  tx: Pick<Transaction, 'select'>,
  runnerIds: readonly string[],
  now: Date
): Effect.Effect<readonly (RunnerHarnessUsageEntry & { readonly runnerId: string })[], Error> =>
  runnerIds.length === 0
    ? Effect.succeed([])
    : Effect.map(
        tx
          .select({
            runnerId: runnerHarnessUsage.runnerId,
            harness: runnerHarnessUsage.harness,
            model: runnerHarnessUsage.model,
            wayIn: runnerHarnessUsage.wayIn,
            windowsJson: runnerHarnessUsage.windowsJson,
            readAt: runnerHarnessUsage.readAt
          })
          .from(runnerHarnessUsage)
          .where(inArray(runnerHarnessUsage.runnerId, [...runnerIds]))
          .orderBy(asc(runnerHarnessUsage.harness), asc(runnerHarnessUsage.model), asc(runnerHarnessUsage.wayIn)),
        rows =>
          rows.flatMap(row => {
            const windows = liveUsageWindows(row.windowsJson, now)

            if (windows.length === 0) return []

            return [
              {
                runnerId: row.runnerId,
                harness: row.harness,
                model: row.model,
                wayIn: row.wayIn,
                windows: [...windows],
                readAt: row.readAt.toISOString()
              }
            ]
          })
      )

/**
 * Whether `runnerId` has usage left for `(harness, model)` at `now`, either for an explicit `wayIn` or for the way in
 * a Step with `supply` and `needs` would use (decided by `stepWayIn`, the same function `login-own-runs` uses).
 */
export const runnerHarnessUsageLeft = (
  tx: Pick<Transaction, 'select'>,
  input: {
    readonly runnerId: string
    readonly harness: string
    readonly model?: string | undefined
    readonly now: Date
  } & ({ readonly wayIn: HarnessWayIn | undefined } | { readonly supply: HarnessSupply; readonly needs: StepNeeds })
): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const wayIn = 'wayIn' in input ? input.wayIn : stepWayIn(input.supply, input.needs, input.harness)

    const [holds, readings] = yield* Effect.all([
      liveHolds(tx, [input.runnerId], input.now),
      liveHarnessUsage(tx, [input.runnerId], input.now)
    ])

    return hasHarnessUsageLeft({
      harness: input.harness,
      model: input.model ?? '',
      wayIn,
      readings,
      holds,
      now: input.now
    })
  })

/**
 * When one of the Step's choices can first be launched: once its known reset and the hold of a Runner that offers it
 * have both passed, or at its reset when no online Runner offers it. Undefined when the Step has no choice left.
 * `reportedBy` counts while it drains.
 */
export const launchableAt = (
  tx: Transaction,
  step: {
    readonly runId: string
    readonly repoBindingId: string | null
    readonly checkout: LoopCheckout | null
    readonly launch: StepChoices &
      Pick<
        ProgramStepLaunch,
        | 'agentId'
        | 'sandbox'
        | 'untrustedEvidence'
        | 'toolless'
        | 'applyChange'
        | 'surfaces'
        | 'finishedWork'
        | 'secrets'
      >
  },
  reportedBy: string,
  now: Date
) =>
  Effect.gen(function* () {
    const [run] = yield* tx
      .select({
        projectPlatform: runPlatform,
        sandbox: runs.sandbox,
        workspaceId: runs.workspaceId,
        teamId: runs.teamId,
        requestedByUserId: runRequester,
        heldFor: kitVersions.deployedForUserId,
        heldIn: kitVersions.workspaceId
      })
      .from(runs)
      .leftJoin(kitVersions, and(eq(kitVersions.id, runs.kitVersionId), eq(kitVersions.status, 'dev')))
      .where(eq(runs.id, step.runId))
      .limit(1)

    if (run === undefined) return undefined

    const projectPlatform = worksInProject(step) ? run.projectPlatform : null
    const subscriptionsBlockedBy = yield* readSubscriptionsBlockedBy(tx, step)
    const needs = stepNeeds(step.launch, projectPlatform, { ...run, subscriptionsBlockedBy })
    const choices = choicesThatCanRun(openChoices(step.launch), needs)

    if (choices.length === 0) return undefined

    const online = yield* onlineRunnersOf(tx, {
      workspaceId: run.workspaceId,
      teamIds: run.teamId === null ? [] : [run.teamId],
      now
    })

    const holds = yield* liveHolds(
      tx,
      online.map(runner => runner.id),
      now
    )

    const passed = passedOver(step.launch, now)
    const counted = online.map(runner => (runner.id === reportedBy ? { ...runner, takesWork: true } : runner))

    const launches = choices.map(choice => {
      const offering = claimantsOf(
        counted,
        run,
        launchNeed({
          launch: step.launch,
          choices: [choice],
          repoBindingId: step.repoBindingId,
          projectPlatform,
          runSandbox: run.sandbox,
          requestedByUserId: run.requestedByUserId,
          subscriptionsBlockedBy
        })
      )

      const ends = offering.flatMap(({ id, capabilities, disabledModels }) => {
        const held = [...holds.filter(hold => hold.runnerId === id), ...passed]

        const runnable = harnessesThatCanRun(capabilities, needs)

        if (offeredChoice(runnable, [choice], held, disabledModels) !== undefined) return [now]
        const end = firstHoldToEnd(runnable, [choice], held, disabledModels)

        return end === undefined ? [] : [toDate(end.until)]
      })

      const reset = passed.find(refused => runsOn(choice, refused))?.until

      return earliest(ends) ?? (reset === undefined ? now : toDate(reset))
    })

    return earliest(launches)
  })
