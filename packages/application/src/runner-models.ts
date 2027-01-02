import {
  claimCapabilities,
  ClassifierNeeds,
  DefaultRunnerHeartbeatStaleAfterSeconds,
  harnessesThatCanRun,
  runnerOwnershipFromStorage,
  type RunnerHarnessModelReason,
  type RunnerModelsList
} from '@kitman/core'
import { runners, runnerTeamGrants } from '@kitman/db'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

const heartbeatLive = (lastHeartbeatAt: Date | null, now: Date) =>
  lastHeartbeatAt !== null &&
  now.getTime() - lastHeartbeatAt.getTime() <= DefaultRunnerHeartbeatStaleAfterSeconds * 1000

/**
 * Online Runners eligible for the Workspace or Team (shared by `runners.models` and `quota.view`).
 */
export const eligibleRunnerRowsForOwner = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly userId: string
    readonly now: Date
  }
) =>
  Effect.gen(function* () {
    const { workspaceId, teamId, userId, now } = input

    const rows = yield* db
      .select()
      .from(runners)
      .where(and(eq(runners.workspaceId, workspaceId), eq(runners.status, 'active'), isNull(runners.role)))

    const onlineRows = rows.filter(row => heartbeatLive(row.lastHeartbeatAt, now))

    const grantedRunnerIds =
      teamId === undefined || onlineRows.length === 0
        ? new Set<string>()
        : new Set(
            (yield* db
              .select({ runnerId: runnerTeamGrants.runnerId })
              .from(runnerTeamGrants)
              .where(
                and(
                  eq(runnerTeamGrants.workspaceId, workspaceId),
                  eq(runnerTeamGrants.teamId, teamId),
                  inArray(
                    runnerTeamGrants.runnerId,
                    onlineRows.map(row => row.id)
                  )
                )
              )).map(grant => grant.runnerId)
          )

    return onlineRows.filter(row => {
      const ownership = runnerOwnershipFromStorage(row)

      if (ownership.kind === 'workspace')
        return ownership.teamAccess === 'all' || (teamId !== undefined && grantedRunnerIds.has(row.id))

      if (ownership.kind === 'team') return teamId !== undefined && ownership.teamId === teamId

      const ownsPersonal = ownership.ownerUserId === userId

      if (teamId !== undefined && grantedRunnerIds.has(row.id)) return true

      return teamId === undefined ? ownsPersonal : ownsPersonal && ownership.teamAccess === 'all'
    })
  })

/**
 * The union of models offered by online Runners eligible for the Workspace or Team,
 * plus Harnesses whose list is unknown. Shared by `runners.models` and Model Profile validation.
 */
export const ownerRunnerModelsList = (
  db: Reader,
  input: {
    readonly workspaceId: string
    readonly teamId?: string | undefined
    readonly userId: string
    readonly now: Date
  }
): Effect.Effect<RunnerModelsList, Error> =>
  Effect.gen(function* () {
    const { workspaceId, teamId } = input
    const eligibleRows = yield* eligibleRunnerRowsForOwner(db, input)

    type MutableModel = {
      readonly id: string
      label?: string
      contextWindow?: number
      readonly runners: Map<string, { readonly runnerId: string; readonly name: string }>
    }

    type MutableUnknown = {
      readonly runnerId: string
      readonly name: string
      readonly listedAt?: string
      readonly why?: RunnerHarnessModelReason
    }

    const byHarness = new Map<
      string,
      {
        readonly models: Map<string, MutableModel>
        readonly unknownOn: Map<string, MutableUnknown>
        readonly toollessRunners: Map<string, { readonly runnerId: string; readonly name: string }>
      }
    >()

    const ensureHarness = (harness: string) => {
      let entry = byHarness.get(harness)

      if (entry === undefined) {
        entry = { models: new Map(), unknownOn: new Map(), toollessRunners: new Map() }
        byHarness.set(harness, entry)
      }

      return entry
    }

    for (const row of eligibleRows) {
      const capabilities = claimCapabilities(
        row.capabilitiesJson,
        row.preferredHarness,
        row.settingsJson?.disabledHarnesses
      )

      const toollessHarnesses = new Set(harnessesThatCanRun(capabilities, ClassifierNeeds).harnesses)

      const disabledModels = new Set(row.settingsJson?.disabledModels ?? [])

      const isModelDisabled = (harness: string, id: string) =>
        disabledModels.has(id) || disabledModels.has(`${harness}/${id}`)

      const reportsByHarness = new Map((capabilities.harnessModels ?? []).map(report => [report.harness, report]))

      for (const harness of capabilities.harnesses) {
        const bucket = ensureHarness(harness)

        if (toollessHarnesses.has(harness)) {
          bucket.toollessRunners.set(row.id, { runnerId: row.id, name: row.name })
        }

        const report = reportsByHarness.get(harness)

        if (report === undefined) {
          bucket.unknownOn.set(row.id, { runnerId: row.id, name: row.name })
          continue
        }

        if (report.models === 'unknown') {
          bucket.unknownOn.set(row.id, {
            runnerId: row.id,
            name: row.name,
            listedAt: report.listedAt,
            ...(report.why === undefined ? undefined : { why: report.why })
          })
          continue
        }

        for (const model of report.models) {
          if (isModelDisabled(harness, model.id)) continue
          let existing = bucket.models.get(model.id)

          if (existing === undefined) {
            existing = {
              id: model.id,
              ...(model.label === undefined ? undefined : { label: model.label }),
              ...(model.contextWindow === undefined ? undefined : { contextWindow: model.contextWindow }),
              runners: new Map()
            }
            bucket.models.set(model.id, existing)
          } else {
            if (existing.label === undefined && model.label !== undefined) existing.label = model.label

            if (existing.contextWindow === undefined && model.contextWindow !== undefined)
              existing.contextWindow = model.contextWindow
          }

          existing.runners.set(row.id, { runnerId: row.id, name: row.name })
        }
      }
    }

    const byRunnerName = (
      a: { readonly name: string; readonly runnerId: string },
      b: { readonly name: string; readonly runnerId: string }
    ) => a.name.localeCompare(b.name) || a.runnerId.localeCompare(b.runnerId)

    const harnesses = [...byHarness.entries()]
      .filter(([, bucket]) => bucket.models.size > 0 || bucket.unknownOn.size > 0)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([harness, bucket]) => ({
        harness,
        models: [...bucket.models.values()]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(model => ({
            id: model.id,
            ...(model.label === undefined ? undefined : { label: model.label }),
            ...(model.contextWindow === undefined ? undefined : { contextWindow: model.contextWindow }),
            runners: [...model.runners.values()].sort(byRunnerName)
          })),
        unknownOn: [...bucket.unknownOn.values()].sort(byRunnerName),
        toollessRunners: [...bucket.toollessRunners.values()].sort(byRunnerName)
      }))

    return {
      workspaceId,
      ...(teamId === undefined ? undefined : { teamId }),
      harnesses
    } satisfies RunnerModelsList
  })
