import { loginNeeds, type PolicyLevel } from '@kitman/core'
import type { ProjectPlatform } from '@kitman/core/project-platform'
import { inGib } from '@kitman/core/run-queue'
import { type RanOutOfMemory, sizedWorkName } from '@kitman/core/runner-size'
import { currentDate } from '@kitman/core/time'
import { kitVersions, runs, runVerifications, stepAttempts, workUnits } from '@kitman/db'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import {
  ableRunners,
  agentStepCapabilities,
  agentStepEnvironment,
  agentStepNeedColumns,
  agentStepRunSandbox,
  environmentMemoryOf,
  onlineRunnersOf,
  openNetwork,
  verificationNeed,
  verificationNeedColumns,
  type WorkNeed
} from '../runner-fit'
import { givesMoreThan } from './environment-room'
import { noLease, type ProgramLease, requireLease } from './shared'

/** Work that runs out of memory this many times fails. */
const outOfMemoryLimit = 3

const needColumns = {
  ...verificationNeedColumns,
  ...agentStepNeedColumns,
  kind: sql<WorkNeed['kind']>`${workUnits.kind}`.as('kind'),
  openNetwork,
  launch: stepAttempts.launchJson
}

type NeedRow = Omit<Parameters<typeof verificationNeed>[0], 'outOfMemory'> &
  Parameters<typeof agentStepCapabilities>[0] &
  Pick<Parameters<typeof agentStepEnvironment>[0], 'onSubscription'> & {
    readonly kind: WorkNeed['kind']
    readonly openNetwork: boolean
    readonly launch: typeof stepAttempts.$inferSelect.launchJson
    readonly secrets: readonly string[]
    readonly stepPlatform: ProjectPlatform | null
    readonly subscriptionsBlockedBy: PolicyLevel | null
  }

/** What the work needs of a Runner besides memory; an agent Step goes on with the Harness and model it launched on. */
const needOf = (row: NeedRow): WorkNeed => {
  switch (row.kind) {
    case 'orchestration':
      return { kind: 'orchestration', openNetwork: row.openNetwork, environment: 'programs' }
    case 'agent_step': {
      const { harness, model, sandbox = null } = row.launch ?? {}

      return {
        kind: 'agent_step',
        choices: [
          { ...(harness === undefined ? undefined : { harness }), ...(model === undefined ? undefined : { model }) }
        ],
        sandbox,
        capabilities: agentStepCapabilities(row),
        projectPlatform: row.stepPlatform,
        ...agentStepEnvironment({ ...row, sandbox }),
        ...agentStepRunSandbox({ ...row, sandbox }),
        ...loginNeeds({ ...row, sandbox })
      }
    }

    case 'verification':
      return verificationNeed({ ...row, outOfMemory: null })
    case 'capture':
      return { kind: 'capture' }
  }
}

/** The most memory an online Runner that can run the Work Unit gives an Environment; undefined when none says. */
const mostMemoryFor = (tx: Transaction, workUnitId: string, now: Date) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({
        workspaceId: workUnits.workspaceId,
        teamId: workUnits.teamId,
        heldFor: sql<string | null>`CASE WHEN ${kitVersions.status} = 'dev' THEN ${kitVersions.deployedForUserId} END`,
        heldIn: sql<string | null>`CASE WHEN ${kitVersions.status} = 'dev' THEN ${kitVersions.workspaceId} END`,
        ...needColumns
      })
      .from(workUnits)
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .leftJoin(runVerifications, eq(runVerifications.id, workUnits.id))
      .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
      .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
      .where(eq(workUnits.id, workUnitId))
      .limit(1)

    if (row === undefined) return undefined

    const online = yield* onlineRunnersOf(tx, {
      workspaceId: row.workspaceId,
      teamIds: row.teamId === null ? [] : [row.teamId],
      now
    })

    const need = needOf(row)
    const given = ableRunners(online, row, need).flatMap(runner => environmentMemoryOf(runner, need) ?? [])

    return given.length === 0 ? undefined : Math.max(...given)
  })

/** Why a Work Unit that ran out of memory `times` times may not run again; undefined when it may. */
export const outOfMemoryFailure = (
  tx: Transaction,
  workUnitId: string,
  ran: RanOutOfMemory & { readonly times: number },
  now: Date
) =>
  Effect.gen(function* () {
    const mostMib = yield* mostMemoryFor(tx, workUnitId, now)

    if (ran.times < outOfMemoryLimit && givesMoreThan(mostMib, ran.memoryMib)) return undefined

    const often = ran.times === 1 ? '' : ` ${ran.times} times, the last`

    const most =
      mostMib === undefined ? 'no Runner that can run it is online' : `the most any Runner has is ${inGib(mostMib)}`

    return `${sizedWorkName(ran.work)} ran out of memory${often} with ${inGib(ran.memoryMib)}; ${most}`
  })

/** Records on an agent Step's or a program's Work Unit that it ran out of memory, and gives why it may not go on. */
export const recordOutOfMemory = (
  tx: Transaction,
  unit: Pick<typeof workUnits.$inferSelect, 'id' | 'outOfMemoryJson'>,
  ran: RanOutOfMemory,
  now: Date
) =>
  Effect.gen(function* () {
    const outOfMemoryJson = { ...ran, times: (unit.outOfMemoryJson?.times ?? 0) + 1 }

    yield* tx.update(workUnits).set({ outOfMemoryJson }).where(eq(workUnits.id, unit.id))

    return yield* outOfMemoryFailure(tx, unit.id, outOfMemoryJson, now)
  })

/**
 * Gives back a program that ran out of memory, to replay its journal with more: no crash of its own. One that may not go
 * on keeps its lease, so its Run can be finished under it, for `failure`.
 */
export const releaseProgramOutOfMemory = (tx: Transaction, lease: ProgramLease, ran: RanOutOfMemory) =>
  Effect.gen(function* () {
    const unit = yield* requireLease(tx, lease, 'orchestration')
    const now = yield* currentDate
    const failure = yield* recordOutOfMemory(tx, unit, ran, now)

    if (failure === undefined)
      yield* tx
        .update(workUnits)
        .set({ ...noLease, unrecordedLeases: 0, updatedAt: now })
        .where(eq(workUnits.id, unit.id))

    return { runId: unit.runId, failure }
  })
