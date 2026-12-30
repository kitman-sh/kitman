import { networkHostReaches, refuseNetworkHost, type NetworkHostReach, type NetworkHostScope } from '@kitman/core'
import { members, type questions, runs } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import {
  addNetworkHostIn,
  blockingLevelOf,
  effectiveNetworkHosts,
  requireNetworkHostsChangeable
} from './network-host.store'
import type { Transaction } from './program-journal'
import { requireRunResponder } from './run-responder'
import { steerAnswer } from './steering'

type RunRow = typeof runs.$inferSelect

/** Whose hosts an answer adds to; undefined where the Run has no such level. */
const scopeOf = (level: NetworkHostReach['level'], run: RunRow): NetworkHostScope | undefined => {
  switch (level) {
    case 'run':
      return { runId: run.id }
    case 'team':
      return run.teamId === null ? undefined : { teamId: run.teamId }
    case 'workspace':
      return { level: 'workspace' }
  }
}

/** The answers a Question about a host of the Run offers, each with what it does. */
export const networkHostAnswers = (run: RunRow) => [
  ...networkHostReaches.flatMap(reach =>
    scopeOf(reach.level, run) === undefined
      ? []
      : [
          {
            answer: reach.answer,
            description: 'takes' in reach ? `${reach.touches} ${reach.takes}` : reach.touches
          }
        ]
  ),
  { answer: refuseNetworkHost, description: 'The agent goes on without it, and cannot ask for it again in this Run.' }
]

/** The person who answers, with their role in the Workspace. */
const responderIn = (tx: Transaction, workspaceId: string, person: string) =>
  Effect.gen(function* () {
    const [membership] = yield* tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.organizationId, workspaceId), eq(members.userId, person)))
      .limit(1)

    if (membership === undefined)
      return yield* new ApplicationError('forbidden', "Only a member of the Workspace may answer the Run's Questions")

    return { actorType: 'human' as const, actorId: person, userId: person, workspaceRole: membership.role }
  })

const toldAgent = (host: string, answer: string) =>
  answer === refuseNetworkHost
    ? `A person refused ${host} for this Run. Go on without it, and do not ask for it again.`
    : `A person allowed ${host} for ${answer.replace('This', 'this')}. Your next connections to it go through, within a few seconds, unless its address is private: only the kitman.config.ts of the repository opens such a host.`

/**
 * Does what a person's answer to a Question about a host says, on its locked Run: adds the host at the level it names,
 * if that person may, and tells each agent that asked.
 */
export const allowThroughQuestionIn = (
  tx: Transaction,
  question: typeof questions.$inferSelect & { readonly networkHost: string },
  answer: { readonly value: string; readonly answeredByUserId?: string | undefined },
  now: Date
) =>
  Effect.gen(function* () {
    const { networkHost: host, workspaceId, runId } = question

    if (answer.answeredByUserId === undefined)
      return yield* new ApplicationError('HumanOnly', 'Only a person may allow a network host')

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    const actor = yield* responderIn(tx, workspaceId, answer.answeredByUserId)
    yield* requireRunResponder(tx, { workspaceId, runId, actor }, 'network hosts')

    if (answer.value !== refuseNetworkHost) {
      const reach = networkHostReaches.find(offered => offered.answer === answer.value)
      const scope = reach === undefined ? undefined : scopeOf(reach.level, run)

      if (scope === undefined)
        return yield* new ApplicationError('answer_not_offered', `${answer.value} is no level of this Run`)

      const change = { ...scope, workspaceId, host, actor }
      yield* requireNetworkHostsChangeable(tx, change)

      const { blocked } = yield* effectiveNetworkHosts(tx, { workspaceId, teamId: run.teamId, runId })
      const level = blockingLevelOf(blocked, host)

      if (level !== undefined)
        return yield* new ApplicationError(
          'validation_failed',
          `No answer can open ${host}: the ${level === 'team' ? 'Team' : 'Workspace'} blocks ${host}. Lift that block first, or refuse`
        )

      yield* addNetworkHostIn(tx, change, now)
    }

    if (run.status !== 'running') return

    yield* steerAnswer(tx, {
      runId,
      stepAttemptIds: question.networkHostStepAttemptIdsJson ?? [],
      text: toldAgent(host, answer.value),
      sender: { actorType: 'human', actorId: actor.userId },
      idempotencyKey: `network-host:${question.id}`,
      now
    })
  })
