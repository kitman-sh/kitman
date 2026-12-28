import type {
  AgentStepWorkUnit,
  VerificationWorkUnit,
  WorkUnitHeartbeatResult,
  WorkUnitNetworkHosts
} from '@kitman/core'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import { programLease } from '@kitman-sh/sdk/program'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Queue from 'effect/Queue'
import type * as Scope from 'effect/Scope'
import * as SubscriptionRef from 'effect/SubscriptionRef'

/** The hosts Kitman lets a Work Unit reach and those it blocks for it, without its repository's or its Runner's own. */
export type ListedHosts = Pick<WorkUnitNetworkHosts, 'allowed' | 'blocked'>

type FollowedWork = Pick<AgentStepWorkUnit | VerificationWorkUnit, 'id' | 'lease' | 'hosts' | 'blockedHosts'>

/** Keeps the hosts of a Work Unit as Kitman lists them, from the list it was claimed with, until the scope closes. */
export type FollowNetworkHosts = (
  work: FollowedWork
) => Effect.Effect<SubscriptionRef.SubscriptionRef<ListedHosts>, never, Scope.Scope>

/** The list a Work Unit was claimed with, which nothing changes. */
export const hostsAtClaim = ({ hosts = [], blockedHosts = [] }: Pick<FollowedWork, 'hosts' | 'blockedHosts'>) =>
  SubscriptionRef.make<ListedHosts>({ allowed: hosts, blocked: blockedHosts })

export const rpcNetworkHosts = (rpc: Pick<RunnerRpcClient, 'networkHosts'>) => (work: FollowedWork) =>
  rpc.networkHosts({ lease: programLease(work) })

type Followed = {
  readonly workUnitId: string
  /** The revision last read; none before the first read, as a claim names none. */
  revision: string | undefined
  readonly due: Queue.Queue<void>
}

/**
 * Follows the network hosts of the Work Units a Runner has Environments for. A signal, a heartbeat that names another
 * revision and a reconnection each only make a read due, and the reads of one Work Unit take turns, so that the newest
 * list wins whatever order they come in. A read that fails is made good at the next heartbeat.
 */
export const makeNetworkHostWatch = (read: (work: FollowedWork) => Effect.Effect<WorkUnitNetworkHosts, Error>) => {
  const following = new Set<Followed>()

  // A Kitman from before network hosts were followed names no revision, and must not be asked for them.
  let served = false

  const readDue = (which: (followed: Followed) => boolean) =>
    Effect.suspend(() =>
      Effect.forEach([...following].filter(which), ({ due }) => Queue.offer(due, undefined), { discard: true })
    )

  const heard = (workUnitId: string, revision: string | undefined) =>
    Effect.suspend(() => {
      // Kitman also names none when it could not read the hosts this once.
      if (revision === undefined) return Effect.void
      served = true

      return readDue(followed => followed.workUnitId === workUnitId && followed.revision !== revision)
    })

  const follow: FollowNetworkHosts = work =>
    Effect.gen(function* () {
      const listed = yield* hostsAtClaim(work)
      const due = yield* Queue.sliding<void>(1)
      const followed: Followed = { workUnitId: work.id, revision: undefined, due }

      yield* Effect.acquireRelease(
        Effect.sync(() => following.add(followed)),
        () => Effect.sync(() => following.delete(followed))
      )

      const readAgain = read(work).pipe(
        Effect.flatMap(({ revision, allowed, blocked }) => {
          if (revision === followed.revision) return Effect.void
          followed.revision = revision

          return SubscriptionRef.set(listed, { allowed, blocked })
        }),
        Effect.catchCause(cause =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning('network_hosts_unread', { workUnitId: work.id, reason: Cause.pretty(cause) })
        )
      )

      // The list may have changed between the claim and now.
      if (served) yield* Queue.offer(due, undefined)
      yield* Queue.take(due).pipe(Effect.andThen(readAgain), Effect.forever, Effect.forkScoped)

      return listed
    })

  return {
    follow,
    /** Kitman signalled that the hosts of a Work Unit may have changed. */
    changed: (workUnitId: string) => readDue(followed => followed.workUnitId === workUnitId),
    /** The Runner listens to Kitman again, and may have missed a signal. */
    reconnected: Effect.suspend(() => (served ? readDue(() => true) : Effect.void)),
    /** `heartbeat`, whose answer says whether the list last read is still the one there is. */
    heartbeating:
      <I extends { readonly workUnitId: string }, E>(
        heartbeat: (input: I) => Effect.Effect<WorkUnitHeartbeatResult, E>
      ) =>
      (input: I) =>
        Effect.tap(heartbeat(input), ({ settled, networkRevision }) =>
          settled ? Effect.void : heard(input.workUnitId, networkRevision)
        )
  }
}

export type NetworkHostWatch = ReturnType<typeof makeNetworkHostWatch>
