import { teamWhenClauses } from '@kitman/db'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

/** A Team's switch for one Loop's When Clause on one Event type. */
export type WhenClauseSwitch = { readonly loop: string; readonly event: string }

/** Whether a When Clause starts Runs: as the Team switched it, else on unless it is opt-in. */
export type WhenClauseSwitches = (clause: WhenClauseSwitch & { readonly optIn?: boolean | undefined }) => boolean

const key = (clause: WhenClauseSwitch) => JSON.stringify([clause.loop, clause.event])

/** An Event with no Team starts no opt-in When Clause, since only a Team turns one on. */
export const teamWhenClauseSwitches = (db: Reader, teamId: string | undefined) =>
  Effect.gen(function* () {
    const rows =
      teamId === undefined
        ? []
        : yield* db
            .select({ loop: teamWhenClauses.loopSlug, event: teamWhenClauses.eventType, on: teamWhenClauses.on })
            .from(teamWhenClauses)
            .where(eq(teamWhenClauses.teamId, teamId))

    const switched = new Map(rows.map(row => [key(row), row.on]))

    const isOn: WhenClauseSwitches = clause => switched.get(key(clause)) ?? clause.optIn !== true

    return isOn
  })

/** Turns a Loop's When Clause on or off for a Team, recording who did. */
export const setTeamWhenClause = (
  tx: Transaction,
  input: WhenClauseSwitch & {
    readonly workspaceId: string
    readonly teamId: string
    readonly on: boolean
    readonly userId: string
  }
) =>
  tx
    .insert(teamWhenClauses)
    .values({
      teamId: input.teamId,
      workspaceId: input.workspaceId,
      loopSlug: input.loop,
      eventType: input.event,
      on: input.on,
      changedByUserId: input.userId
    })
    .onConflictDoUpdate({
      target: [teamWhenClauses.teamId, teamWhenClauses.loopSlug, teamWhenClauses.eventType],
      set: { on: input.on, changedByUserId: input.userId, updatedAt: sql`now()` }
    })
    .pipe(Effect.asVoid)
