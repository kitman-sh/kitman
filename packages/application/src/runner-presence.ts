import type { RunnerPresence } from '@kitman/core'
import { runnerReplicas } from '@kitman/db'
import { toDate } from '@kitman/core/time'
import { and, gte, inArray, ne, sql } from 'drizzle-orm'

/** A replica that has not heartbeated for this long is not online. */
const replicaStaleMillis = 120_000

const liveHealth = ['healthy', 'degraded'] as const

const isLiveHealth = (health: string) => liveHealth.some(live => live === health)

const heldLive = and(ne(runnerReplicas.status, 'disabled'), inArray(runnerReplicas.healthStatus, [...liveHealth]))

/** A replica heartbeating at `now`; a degraded one, under host pressure, is online though it may take no work. */
export const liveReplica = (now: Date) =>
  and(heldLive, gte(runnerReplicas.lastHeartbeatAt, toDate(now.getTime() - replicaStaleMillis)))

const instant = (at: Date) => sql`${at.toISOString()}::timestamp`

const staleAt = sql`${runnerReplicas.lastHeartbeatAt} + ${`${replicaStaleMillis} milliseconds`}::interval`

/** Set where a write stops a replica from being live, in the statement that does: when it stopped, if it had not before. */
export const replicaEnded = (now: Date) => ({
  liveEndedAt: sql`case when ${heldLive} and ${runnerReplicas.lastHeartbeatAt} is not null then least(${staleAt}, ${instant(now)}) else ${runnerReplicas.liveEndedAt} end`
})

/** The latest that the stretch the replica was live in before a heartbeat at `now` brings it back can have ended. */
const lastLiveUntil = (now: Date) =>
  sql`case when ${heldLive} then ${replicaEnded(now).liveEndedAt} else coalesce(${runnerReplicas.liveEndedAt}, ${runnerReplicas.lastHeartbeatAt}) end`

/** Set with a replica's heartbeat at `now`, which reports `health` when that changed: the stretch it is live in. */
export const replicaHeartbeat = (health: string | undefined, now: Date) => {
  const staysLive = sql`(${runnerReplicas.status} <> 'disabled' and ${health === undefined ? inArray(runnerReplicas.healthStatus, [...liveHealth]) : sql`${isLiveHealth(health)}::boolean`})`

  const returns = sql`${staysLive} and (${liveReplica(now)}) is not true`

  return {
    liveSince: sql`case when ${returns} then ${instant(now)} else ${runnerReplicas.liveSince} end`,
    liveBeforeUntil: sql`case when ${returns} then ${lastLiveUntil(now)} else ${runnerReplicas.liveBeforeUntil} end`,
    liveEndedAt: sql`case when ${staysLive} then null else ${replicaEnded(now).liveEndedAt} end`
  }
}

export const presenceColumns = {
  status: runnerReplicas.status,
  healthStatus: runnerReplicas.healthStatus,
  lastHeartbeatAt: runnerReplicas.lastHeartbeatAt,
  liveSince: runnerReplicas.liveSince,
  liveEndedAt: runnerReplicas.liveEndedAt,
  liveBeforeUntil: runnerReplicas.liveBeforeUntil
}

type PresenceRow = Pick<typeof runnerReplicas.$inferSelect, keyof typeof presenceColumns>

/** The stretches the replica was live in, but for those before the one it returned from; none if it never heartbeated. */
export const presencesOf = (replica: PresenceRow): readonly RunnerPresence[] => {
  if (replica.lastHeartbeatAt === null) return []

  const from = replica.liveSince?.toISOString() ?? null
  const stale = toDate(replica.lastHeartbeatAt.getTime() + replicaStaleMillis).toISOString()
  const live = replica.status !== 'disabled' && isLiveHealth(replica.healthStatus)

  return [
    ...(replica.liveBeforeUntil === null
      ? []
      : [{ from: null, until: replica.liveBeforeUntil.toISOString(), untilKnown: true }]),
    live || replica.liveEndedAt === null
      ? { from, until: stale, untilKnown: live }
      : { from, until: replica.liveEndedAt.toISOString(), untilKnown: true }
  ]
}

/** What of the stretch fell after a Runner came to reach the work at `reachedAt`; none when it had ended by then. */
export const presenceFrom = (presence: RunnerPresence, reachedAt: Date): readonly RunnerPresence[] => {
  if (Date.parse(presence.until) <= reachedAt.getTime()) return []

  return presence.from === null || Date.parse(presence.from) >= reachedAt.getTime()
    ? [presence]
    : [{ ...presence, from: reachedAt.toISOString() }]
}
