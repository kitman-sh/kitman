import { inGib } from '@kitman/core/run-queue'
import { type RanOutOfMemory, sizedWorkName } from '@kitman/core/runner-size'
import { kitVersions, runs, runVerifications, workUnits } from '@kitman/db'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from '../program-journal'
import {
  ableRunners,
  environmentMemoryOf,
  onlineRunnersOf,
  verificationNeed,
  verificationNeedColumns
} from '../runner-fit'
import { givesMoreThan } from './environment-room'

/** A Verification that runs out of memory this many times fails. */
const outOfMemoryLimit = 3

/** The most memory an online Runner that can run a Verification gives an Environment; undefined when none says. */
const mostMemoryFor = (tx: Transaction, verificationId: string, now: Date) =>
  Effect.gen(function* () {
    const [row] = yield* tx
      .select({
        workspaceId: runVerifications.workspaceId,
        teamId: runVerifications.teamId,
        heldFor: sql<string | null>`CASE WHEN ${kitVersions.status} = 'dev' THEN ${kitVersions.deployedForUserId} END`,
        heldIn: sql<string | null>`CASE WHEN ${kitVersions.status} = 'dev' THEN ${kitVersions.workspaceId} END`,
        ...verificationNeedColumns
      })
      .from(runVerifications)
      .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
      .innerJoin(runs, eq(runs.id, runVerifications.runId))
      .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
      .where(eq(runVerifications.id, verificationId))
      .limit(1)

    if (row === undefined) return undefined

    const online = yield* onlineRunnersOf(tx, {
      workspaceId: row.workspaceId,
      teamIds: row.teamId === null ? [] : [row.teamId],
      now
    })

    const need = verificationNeed({ ...row, outOfMemory: null })
    const given = ableRunners(online, row, need).flatMap(runner => environmentMemoryOf(runner, need.runSandbox) ?? [])

    return given.length === 0 ? undefined : Math.max(...given)
  })

/** Why a Verification that ran out of memory `times` times may not run again; undefined when it may. */
export const outOfMemoryFailure = (
  tx: Transaction,
  verificationId: string,
  ran: RanOutOfMemory & { readonly times: number },
  now: Date
) =>
  Effect.gen(function* () {
    const mostMib = yield* mostMemoryFor(tx, verificationId, now)

    if (ran.times < outOfMemoryLimit && givesMoreThan(mostMib, ran.memoryMib)) return undefined

    const often = ran.times === 1 ? '' : ` ${ran.times} times, the last`

    const most =
      mostMib === undefined ? 'no Runner that can run it is online' : `the most any Runner has is ${inGib(mostMib)}`

    return `${sizedWorkName(ran.work)} ran out of memory${often} with ${inGib(ran.memoryMib)}; ${most}`
  })
