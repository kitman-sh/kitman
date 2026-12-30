import {
  createId,
  EnvironmentDefaultHosts,
  isHostCovered,
  type NetworkHostRequest,
  type NetworkHostRequested
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { questions, runs, type stepAttempts } from '@kitman/db'
import { and, eq, isNotNull } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { lockEventWaits } from './event-waits'
import { networkHostAnswers, refuseHost, thisRun } from './network-host-questions'
import { blockingLevelOf, effectiveNetworkHosts } from './network-host.store'
import type { Transaction } from './program-journal'
import { announceQuestionWithPmTurnIn } from './program-run/questions'
import { unsettledStatuses } from './program-run/shared'
import { runSubjectsIn } from './run-events'

type RunRow = typeof runs.$inferSelect

type Asker = Pick<typeof stepAttempts.$inferSelect, 'id' | 'runId' | 'stepKey' | 'launchJson'>

const defaultHosts = EnvironmentDefaultHosts.flatMap(({ hosts }) => hosts.map(({ host }) => host))

/** Whether asking for `earlier` asked for `host` too: the same name, at the same port or at every one. */
const askedFor = (earlier: string, host: string) => host === earlier || host.startsWith(`${earlier}:`)

const askIn = (tx: Transaction, run: RunRow, attempt: Asker, { host, reason }: NetworkHostRequest, now: Date) =>
  Effect.gen(function* () {
    const id = createId()
    const deferredName = `network-host/${id}`
    const requestedBy = run.triggerJson.metadata.requestedByUserId
    const answers = networkHostAnswers(run)

    const [stored] = yield* tx
      .insert(questions)
      .values({
        id,
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        runId: run.id,
        stepKey: attempt.stepKey,
        waitId: `${run.id}:${deferredName}`,
        deferredName,
        networkHost: host,
        networkHostStepAttemptId: attempt.id,
        prompt: [
          `Step "${attempt.stepKey}" asks to reach ${host}, which its Environment may not. The agent works on meanwhile.`,
          `Its reason: ${reason.trim().replace(/\s+/gu, ' ')}`
        ].join('\n\n'),
        options: answers.map(({ answer }) => answer),
        optionDescriptionsJson: Object.fromEntries(answers.map(({ answer, description }) => [answer, description])),
        recommended: thisRun,
        recommendationReason: 'It opens the host for this work alone, and closes it again once the Run settles.',
        humanOnly: true,
        responderPolicyJson: {
          eligibleMemberIds: RuntimeType.isString(requestedBy) ? [requestedBy] : [],
          allowWorkspaceAdmins: true
        }
      })
      .returning()

    if (stored === undefined) return yield* new ApplicationNotFoundError('Question not found')
    yield* announceQuestionWithPmTurnIn(tx, run, stored, now)
  })

/** Whether the Step may ask at all: only Egress, which `vm` alone has, takes a host up while a Step runs. */
const mayAsk = ({ launchJson }: Asker) => launchJson?.ranIn === 'vm' && launchJson.questions !== 'refuse'

/**
 * Asks a person, once for a host while that Question is open, whether the running agent Step may reach it. The Step
 * works on: its Question names no Step attempt it would wait in, and the answer is steered to it.
 */
export const requestNetworkHostIn = (
  tx: Transaction,
  attempt: Asker,
  request: NetworkHostRequest,
  now: Date
): Effect.Effect<NetworkHostRequested, Error, Effect.Services<ReturnType<typeof askIn>>> =>
  Effect.gen(function* () {
    if (!mayAsk(attempt)) return { result: 'not_available' }

    const host = request.host.toLowerCase()
    const [found] = yield* tx.select().from(runs).where(eq(runs.id, attempt.runId)).limit(1)

    if (found === undefined) return yield* new ApplicationNotFoundError('Run not found')

    const subjects = yield* runSubjectsIn(tx, found)

    if (subjects.missionId !== undefined || subjects.visionId !== undefined)
      yield* lockEventWaits(tx, found.workspaceId)

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, found.id)).for('no key update').limit(1)

    if (run === undefined || !unsettledStatuses.includes(run.status))
      return yield* new ApplicationError('stale_lease', 'The Run is no longer running')

    const { allowed, blocked } = yield* effectiveNetworkHosts(tx, {
      workspaceId: run.workspaceId,
      teamId: run.teamId,
      runId: run.id
    })

    const level = blockingLevelOf(blocked, host)

    if (level !== undefined) return { result: 'blocked', level }

    const network = attempt.launchJson?.network
    const agentHosts = network === undefined || network === 'open' ? [] : network.hosts

    if (isHostCovered([...allowed, ...agentHosts, ...defaultHosts], host)) return { result: 'already_allowed' }

    const earlier = yield* tx
      .select({ networkHost: questions.networkHost, status: questions.status, answer: questions.answerJson })
      .from(questions)
      .where(and(eq(questions.runId, run.id), isNotNull(questions.networkHost)))

    const same = earlier.filter(({ networkHost }) => networkHost !== null && askedFor(networkHost, host))

    if (same.some(({ answer }) => answer?.value === refuseHost)) return { result: 'refused' }

    if (!same.some(({ status }) => status === 'open')) yield* askIn(tx, run, attempt, { ...request, host }, now)

    return { result: 'requested' }
  })
