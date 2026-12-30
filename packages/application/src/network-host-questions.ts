import type { NetworkHostProposal, NetworkHostScope } from '@kitman/core'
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
import { proposeNetworkHostIn, proposesNetworkHostsIn } from './network-host-proposals'
import type { Transaction } from './program-journal'
import { requireRunResponder } from './run-responder'
import { steerAnswer } from './steering'

type RunRow = typeof runs.$inferSelect

type NetworkHostLevel = {
  readonly answer: string
  readonly description: string
  /** Whose hosts the answer adds to; undefined where the Run has no such level. */
  readonly scopeOf: (run: RunRow) => NetworkHostScope | undefined
  /** It also proposes the host for the Run's repository, so it is offered only where that can be. */
  readonly proposes?: true
}

export const thisRun = 'This Run'

const thisRepository = 'This repository'

export const refuseHost = 'Refuse'

const levels: readonly NetworkHostLevel[] = [
  {
    answer: thisRun,
    description: 'Until it settles, for it and its Child Runs.',
    scopeOf: run => ({ runId: run.id })
  },
  {
    answer: thisRepository,
    description:
      'For this Run at once. For later Runs, a ChangeRequest adds it to `network` in kitman.config.ts, and it counts once a person merges that.',
    scopeOf: run => ({ runId: run.id }),
    proposes: true
  },
  {
    answer: 'This Team',
    description:
      "For all the Team's agent Steps and checks, until someone removes it. Takes a member of the Team, or a Workspace owner or admin.",
    scopeOf: run => (run.teamId === null ? undefined : { teamId: run.teamId })
  },
  {
    answer: 'This Workspace',
    description:
      "For all the Workspace's agent Steps and checks, until someone removes it. Takes a Workspace owner or admin.",
    scopeOf: () => ({ level: 'workspace' })
  }
]

/** The answers a Question about a host of the Run offers, each with what it does. */
export const networkHostAnswersIn = (tx: Transaction, run: RunRow) =>
  Effect.map(proposesNetworkHostsIn(tx, run), proposable => [
    ...levels.flatMap(({ answer, description, scopeOf, proposes }) =>
      scopeOf(run) === undefined || (proposes === true && !proposable) ? [] : [{ answer, description }]
    ),
    { answer: refuseHost, description: 'The agent goes on without it, and cannot ask for it again in this Run.' }
  ])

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

const allowedFor = (answer: string) =>
  answer === thisRepository
    ? 'this Run, and a ChangeRequest proposes it for this repository, so do not add it to kitman.config.ts yourself'
    : answer.replace('This', 'this')

const toldAgent = (host: string, answer: string) =>
  answer === refuseHost
    ? `A person refused ${host} for this Run. Go on without it, and do not ask for it again.`
    : `A person allowed ${host} for ${allowedFor(answer)}. Your next connections to it go through, within a few seconds, unless its address is private: only the kitman.config.ts of the repository opens such a host.`

/**
 * Does what a person's answer to a Question about a host says, on its locked Run: adds the host at the level it names,
 * if that person may, proposes it for the repository where the answer says so, and tells each agent that asked. Gives
 * what proposes it.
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

    let proposal: NetworkHostProposal | undefined

    if (answer.value !== refuseHost) {
      const chosen = levels.find(level => level.answer === answer.value)
      const scope = chosen?.scopeOf(run)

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

      if (chosen?.proposes === true)
        proposal = yield* proposeNetworkHostIn(tx, {
          run,
          host,
          reason: question.networkHostReason ?? '',
          approver: actor.userId
        })
    }

    if (run.status !== 'running') return proposal

    yield* steerAnswer(tx, {
      runId,
      stepAttemptIds: question.networkHostStepAttemptIdsJson ?? [],
      text: toldAgent(host, answer.value),
      sender: { actorType: 'human', actorId: actor.userId },
      idempotencyKey: `network-host:${question.id}`,
      now
    })

    return proposal
  })
