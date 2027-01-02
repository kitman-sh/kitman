import { runResult, type DeployedByRelease, type QuestionSettled, type RunResult, startRun } from '@kitman-sh/sdk/loop'
import type { PmCause } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pm } from './agents'
import { clipDecisionText, decisionTable, maxDecisionActionLength } from './decision-table'
import { action, type PmActionRequest, refusedCause } from './pm-action'
import { deployedByLine } from './deployed-by'
import { pmAsk } from './pm-ask'
import { clipped } from './pm-reason'
import { settledCause, standingOf } from './pm-standing'
import releaseSet from './release-set'

export const JudgedRelease = Schema.Struct({
  summary: Schema.String.annotate({ description: 'Why the Release or its Deploy failed, in a few sentences.' }),
  recommendation: Schema.Literals(['retry', 'leave_to_lead']),
  reason: Schema.String.check(Schema.isMinLength(1)).annotate({ description: 'Why you recommend it.' })
})

export type JudgedRelease = typeof JudgedRelease.Type

/** A failed Release of the Mission, as pm-mission classified it, with what its `release.finished` said. */
export type FailedRelease =
  | { readonly _tag: 'ReleaseFailed'; readonly runId: string; readonly failure?: string | undefined }
  | {
      readonly _tag: 'DeployFailed'
      readonly runId: string
      readonly tag: string
      readonly deployIds: readonly string[]
      readonly deploys: readonly { readonly runId: string; readonly status: string }[]
    }

export const handleIt = 'handle_it'

export const retryRelease = 'retry_release'

export const deployAgain = 'deploy_again'

type RetryOptionId = typeof retryRelease | typeof deployAgain

type JsonObject = { readonly [field: string]: Schema.Json }

/** What a retry answer starts: a Release that cuts again, one that only deploys a published tag, or nothing. */
type RetryPlan =
  | { readonly _tag: 'Cut'; readonly loop: string; readonly input: JsonObject }
  | { readonly _tag: 'Deploy'; readonly loop: string; readonly tag: string; readonly input: JsonObject }
  | { readonly _tag: 'None'; readonly why: string }

/** A Question the PM asked the lead about a failed Release, applied when its `question.settled` arrives. */
export type ReleaseQuestion = {
  readonly key: string
  /** When the Release or its Deploy failed. */
  readonly at: string
  readonly questionId: string
  readonly failed: FailedRelease
  readonly retry: RetryOptionId
  readonly plan: RetryPlan
  /** The failed Run's own Task and Team, which its retry stays in, so a private Team's Release stays private. */
  readonly within: { readonly taskId?: string; readonly teamId?: string }
}

/** What a Run's own start gave a Release, which Kitman sets again for its retry or which holds for that start alone. */
const ownToOneStart: ReadonlySet<string> = new Set([
  'continues',
  'deliversTo',
  'deliversInto',
  'epic',
  'targetBranch',
  // The approval and the ready head are of a commit the branch may have moved past.
  'review',
  'readyHead',
  // Else the retry would publish notes nobody approved in it.
  'approvedByCaller'
])

/** What a Release that only deploys a published tag reads. */
const deployFields = [
  'releaseScope',
  'closesMission',
  'candidate',
  'reopened',
  'repoBindingId',
  'taskId',
  'deliveryTarget',
  'releaseTrigger',
  'deploy',
  'deployTarget',
  'deployPromote',
  'deployEvent',
  'deployTimeoutMinutes'
] as const

/** A Release Set's ends that tagged nothing in any repository. */
const setUntaggedStatuses: ReadonlySet<string> = new Set(['gate_failed', 'not_drafted', 'not_released'])

/** The published tag a failed Release Run continued, if it did. */
const FailedInput = Schema.Struct({
  continues: Schema.optionalKey(
    Schema.Struct({
      runId: Schema.String,
      tag: Schema.String,
      revision: Schema.String,
      previousTag: Schema.optionalKey(Schema.String),
      url: Schema.optionalKey(Schema.String)
    })
  )
})

/** What the PM reads of a failed Release or Deploy Run's Output: how it ended and why, the revision tagged and the release. */
const FailedOutput = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  revision: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String)
})

const decodeObject = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

const decodeInput = Schema.decodeUnknownOption(FailedInput)

const decodeOutput = Schema.decodeUnknownOption(FailedOutput)

/** The branch the published tag is on: where a landing Release landed, as its source branch may be gone since. */
const publishedBranchOf = ({ land, branch, deliversInto }: JsonObject) =>
  land === undefined || land === false ? branch : land === true ? deliversInto : land

const fieldsOf = (input: JsonObject, keep: (field: string) => boolean): JsonObject =>
  Object.fromEntries(Object.entries(input).filter(([field]) => keep(field)))

/**
 * Release now's continuation rule: a Release whose tag was published, by it or by the Release it continued, however it
 * ended, is retried by deploying that tag only; one that published nothing is started again as it was.
 */
export const retryPlanOf = (failed: FailedRelease, result: RunResult | undefined): RetryPlan => {
  if (result === undefined) return { _tag: 'None', why: `Kitman could not read Release Run ${failed.runId}` }

  const { loop } = result
  const input: JsonObject = Option.getOrElse(decodeObject(result.input), () => ({}))
  const output: typeof FailedOutput.Type = Option.getOrElse(decodeOutput(result.output), () => ({}))

  const again: JsonObject = fieldsOf(input, field => !ownToOneStart.has(field))

  if (loop === releaseSet.id)
    return failed._tag === 'ReleaseFailed' && setUntaggedStatuses.has(output.status ?? '')
      ? { _tag: 'Cut', loop, input: again }
      : { _tag: 'None', why: `Release Set Run ${failed.runId} may have tagged some of its repositories already` }

  const repository = result.repoBindingId === undefined ? undefined : { repoBindingId: result.repoBindingId }
  const continued = Option.getOrUndefined(decodeInput(result.input))?.continues
  const publications = [result.published, continued].filter(publication => publication !== undefined)
  const tag = failed._tag === 'DeployFailed' ? failed.tag : publications[0]?.tag

  if (tag === undefined && result.publishedHidden === true)
    return { _tag: 'None', why: `Release Run ${failed.runId} published a release in a Team this PM may not see` }

  if (tag === undefined) return { _tag: 'Cut', loop, input: { ...repository, ...again } }

  const publication = publications.find(published => published.tag === tag)
  const revision = publication?.revision ?? output.revision

  if (revision === undefined) return { _tag: 'None', why: `Release Run ${failed.runId} names no revision for ${tag}` }

  const url = publication?.url ?? output.url
  const branch = publishedBranchOf(input)
  const deploying: ReadonlySet<string> = new Set(deployFields)

  return {
    _tag: 'Deploy',
    loop,
    tag,
    input: {
      ...repository,
      ...fieldsOf(input, field => deploying.has(field)),
      ...(branch === undefined ? undefined : { branch }),
      // A promotion skips a target that runs the tag, so it would skip the export left to do.
      ...(output.status === 'export_failed' ? { deployPromote: false } : undefined),
      continues: {
        runId: publication?.runId ?? failed.runId,
        tag,
        revision,
        ...(publication?.previousTag === undefined ? undefined : { previousTag: publication.previousTag }),
        ...(url === undefined ? undefined : { url })
      }
    }
  }
}

const aboutRelease = (failed: FailedRelease) => ({
  runId: failed.runId,
  ...(failed._tag === 'DeployFailed' ? { tag: failed.tag } : undefined)
})

const retryOptionOf = (plan: RetryPlan) =>
  plan._tag === 'Deploy'
    ? ({
        id: deployAgain,
        label: `Deploy ${plan.tag} again`,
        action: clipDecisionText(`Deploy ${plan.tag}`, maxDecisionActionLength),
        consequence: `Starts one Release Run that only deploys ${plan.tag} and cuts nothing.`
      } as const)
    : ({
        id: retryRelease,
        label: 'Retry the Release',
        action: 'Retry Release',
        consequence: 'Starts one Release Run for the same scope, which cuts the release again.'
      } as const)

const what = (failed: FailedRelease) =>
  failed._tag === 'ReleaseFailed'
    ? `Release Run ${failed.runId} failed${failed.failure === undefined ? '' : ` (${failed.failure})`}.`
    : `Release Run ${failed.runId} published ${failed.tag}, and its Deploys ${failed.deployIds.join(', ')} failed or were canceled: ${failed.deploys.map(deploy => `${deploy.runId} ${deploy.status}`).join(', ')}.`

/** Why a Release that published no tag says it ended, so the lead is told it whatever the PM's agent makes of it. */
const saidBy = (failed: FailedRelease, result: RunResult | undefined) => {
  const reason = Option.getOrUndefined(decodeOutput(result?.output))?.reason?.trim()

  return failed._tag === 'ReleaseFailed' && reason !== undefined && reason !== ''
    ? `The Release says: ${clipped(reason)}`
    : undefined
}

/** The most of one Run's recorded reason its agent is given. */
const recordedChars = 2_000

/** How a Release or Deploy Run ended and why, in Kitman's record of it. */
const recordOf = (runId: string, result: RunResult | undefined) => {
  if (result === undefined) return `Run ${runId}: Kitman could not read it`

  const { status, reason } = Option.getOrElse(decodeOutput(result.output), (): typeof FailedOutput.Type => ({}))
  const { summary, code } = result.failure ?? {}
  const ended = `${result.loop} Run ${runId}: ${result.status}${status === undefined ? '' : `, ended ${status}`}`
  const why = [reason, summary, code].flatMap(said => (said === undefined || said.trim() === '' ? [] : [said.trim()]))

  return why.length === 0
    ? `${ended}, with no reason recorded`
    : `${ended}: ${clipped([...new Set(why)].join('; '), recordedChars)}`
}

const retryWords = (plan: RetryPlan) =>
  plan._tag === 'Deploy' ? `deploying ${plan.tag} again` : 'cutting the Release again'

export const judgePrompt = (
  missionId: string,
  failed: FailedRelease,
  plan: RetryPlan,
  /** The Release Run and each Deploy that did not succeed, as `recordOf` gives them. */
  records: readonly string[],
  deployedBy?: DeployedByRelease
) =>
  [
    `A Release of the Mission ${missionId} failed. ${what(failed)}`,
    ...(deployedBy === undefined ? [] : [deployedByLine(deployedBy)]),
    '## What Kitman recorded',
    records.map(record => `- ${record}`).join('\n'),
    'You have no tool that reads more of these Runs, so judge from this record and the standing orders in your brief. Where it does not say why, say so in your summary.',
    '## Answer',
    [
      'Summarize why it failed.',
      deployedBy !== undefined
        ? 'A later Release already deployed this merge to the same target: recommend leave_to_lead.'
        : plan._tag === 'None'
          ? `It cannot be retried from here (${plan.why}): recommend leave_to_lead.`
          : `Recommend retry when ${retryWords(plan)} would likely succeed, as after a flaky or transient failure; else leave_to_lead.`,
      'Say why in reason.'
    ].join('\n')
  ].join('\n\n')

const retryLine = (plan: RetryPlan, retry: string) =>
  plan._tag === 'Deploy'
    ? `"${retry}" starts one Release Run that only deploys ${plan.tag} and cuts nothing.`
    : plan._tag === 'Cut'
      ? `"${retry}" starts one Release Run for the same scope, which cuts the release again.`
      : `"${retry}" starts nothing: ${plan.why}.`

/** The Step a failed Release's Question is asked under. */
export const releaseQuestionStep = (key: string) => `ask_release:${key}`

/**
 * Judges a failed Release of the Mission and asks the lead an irreversible Question about it, recommending a retry
 * or leaving it to them, and returns at once with what `answerReleaseQuestion` needs when its answer arrives; or with
 * undefined, journaling `not_asked`, when Kitman refuses the Question.
 */
export const askAboutFailedRelease = (
  key: string,
  missionId: string,
  failed: FailedRelease,
  at: string,
  standingDeployedBy?: DeployedByRelease
) =>
  Effect.gen(function* () {
    const result = yield* runResult(`release_result:${key}`, failed.runId).pipe(
      Effect.catchTag('StepFailed', () => Effect.undefined)
    )

    const undeployed =
      failed._tag === 'DeployFailed' ? failed.deploys.filter(deploy => deploy.status !== 'succeeded') : []

    const deployRecords = yield* Effect.forEach(undeployed, ({ runId }) =>
      runResult(`deploy_result:${key}:${runId}`, runId).pipe(
        Effect.catchTag('StepFailed', () => Effect.undefined),
        Effect.map(deploy => recordOf(runId, deploy))
      )
    )

    const plan = retryPlanOf(failed, result)
    const said = saidBy(failed, result)
    const deployedBy = result?.deployedBy ?? standingDeployedBy

    const unjudged = (why: string) => ({
      summary: what(failed),
      recommendation: 'leave_to_lead' as const,
      reason: `The PM could not judge it: ${why}`,
      unread: clipped(why)
    })

    const judged = yield* pm(`judgeRelease:${key}`, {
      prompt: judgePrompt(missionId, failed, plan, [recordOf(failed.runId, result), ...deployRecords], deployedBy),
      output: JudgedRelease
    }).pipe(
      Effect.map(given =>
        given.reason.trim() === '' ? unjudged('its agent gave no reason') : { ...given, unread: undefined }
      ),
      Effect.catchTags({
        StepFailed: refused => Effect.succeed(unjudged(refused.reason)),
        OutputInvalid: invalid => Effect.succeed(unjudged(invalid.message))
      })
    )

    const retryOption = retryOptionOf(plan)
    const handleOption = { id: handleIt, label: 'I will handle it', consequence: 'Leaves it to you.' } as const
    const alreadyDeployed = deployedBy !== undefined

    const recommendation =
      !alreadyDeployed && judged.recommendation === 'retry' && plan._tag !== 'None' ? retryOption.id : handleIt

    const reason =
      alreadyDeployed && judged.recommendation === 'retry'
        ? `${deployedByLine(deployedBy)} ${judged.reason}`
        : judged.reason

    const options = plan._tag === 'None' ? [handleOption] : [retryOption, handleOption]

    const asked = yield* pmAsk(releaseQuestionStep(key), {
      kind: 'irreversible',
      question: [
        judged.summary,
        ...(said === undefined ? [] : [said]),
        ...(deployedBy === undefined ? [] : [deployedByLine(deployedBy)]),
        retryLine(plan, retryOption.label),
        `"${handleOption.label}" leaves it to you.`
      ].join('\n\n'),
      body: [
        decisionTable(
          ['Field', 'Value'],
          [
            ['Release Run', failed.runId],
            ...(failed._tag === 'DeployFailed'
              ? [
                  ['Tag', failed.tag],
                  ['Failed Deploys', failed.deployIds.join(', ')]
                ]
              : failed.failure === undefined
                ? []
                : [['Failure', failed.failure]]),
            ...(said === undefined ? [] : [['Release says', said]]),
            ...(deployedBy === undefined ? [] : [['Already deployed by', deployedByLine(deployedBy)]]),
            ['Retry plan', plan._tag]
          ]
        )
      ],
      options,
      recommendation: { option: recommendation, why: reason },
      unanswered: { waits: true },
      subject: { type: 'mission', id: missionId }
    }).pipe(
      Effect.catchTags({
        StepFailed: refused => Effect.succeed({ refused: refused.reason }),
        PmQuestionRefused: refused => Effect.succeed({ refused: refused.message })
      })
    )

    /** The agent's own words for what it recommends, when it judged the failure. */
    const agentReason = judged.unread === undefined ? { reason: judged.reason } : undefined

    if ('refused' in asked) {
      yield* action(`not_asked:${key}`, {
        v: 1,
        at,
        kind: 'not_asked',
        subject: { type: 'release', id: failed.runId },
        ...agentReason,
        fact: { kind: 'release_not_asked', ...aboutRelease(failed), detail: clipped(asked.refused) }
      })

      return undefined
    }

    yield* action(`asked:${key}`, {
      v: 1,
      at,
      kind: 'asked',
      subject: { type: 'release', id: failed.runId },
      ...agentReason,
      fact: {
        kind: 'release_asked',
        ...aboutRelease(failed),
        questionId: asked.questionId,
        recommendation,
        ...(judged.unread === undefined ? undefined : { detail: judged.unread })
      }
    })

    return {
      key,
      at,
      questionId: asked.questionId,
      failed,
      retry: retryOption.id,
      plan,
      within: {
        ...(result?.taskId === undefined ? undefined : { taskId: result.taskId }),
        ...(result?.teamId === undefined ? undefined : { teamId: result.teamId })
      }
    } satisfies ReleaseQuestion
  })

/**
 * Applies the lead's answer to a ReleaseQuestion: on its retry answer it starts one Release Run as its plan says,
 * journaling release_retried or deploy_retried, or not_retried when a later Run took its work on meanwhile or Kitman
 * refuses the start; on any other answer, or a canceled Question, it journals handed_to_lead.
 */
export const answerReleaseQuestion = (
  missionId: string,
  asked: ReleaseQuestion,
  settled: QuestionSettled,
  at: string
) =>
  Effect.gen(function* () {
    const { key, failed, plan, retry, within } = asked

    const journal = (kind: string, subject: PmActionRequest['subject'], fact: PmActionRequest['fact']) =>
      action(`${kind}:${key}`, { v: 1, at, kind, subject, fact })

    const release = { type: 'release' as const, id: failed.runId }
    const about = aboutRelease(failed)
    const answered: PmCause = { kind: 'answer', questionId: asked.questionId }

    const left = (cause: PmCause) =>
      journal('handed_to_lead', release, { kind: 'release_left', ...about, questionId: asked.questionId, cause })

    const notRetried = (cause: PmCause) =>
      journal('not_retried', release, { kind: 'not_retried', runId: failed.runId, cause })

    if (settled.status === 'no_longer_needed') return yield* left({ kind: 'question-canceled' })

    switch (settled.answer) {
      case retry:
        break
      case handleIt:
      default:
        return yield* left(answered)
    }

    if (plan._tag === 'None') return yield* notRetried({ kind: 'not-retryable', detail: plan.why })

    const standing = yield* standingOf(`retry_standing:${key}`, { runId: failed.runId, failedAt: asked.at, missionId })

    // The lead answered for a failure before this PM's Loop version too, so only a later Run stops the retry.
    if (standing.why === 'superseded') return yield* notRetried(settledCause(standing))

    const started = yield* startRun(`release_retry:${key}`, { id: plan.loop }, plan.input, {
      purpose: 'pm:release-retry',
      idempotencyKey: `pm:release-retry:${failed.runId}`,
      ...within,
      ...(within.taskId === undefined ? { scope: { missionId } } : undefined)
    }).pipe(Effect.catchTag('StepFailed', refused => Effect.succeed({ refused })))

    if ('refused' in started) return yield* notRetried(refusedCause(started.refused))

    return yield* journal(
      plan._tag === 'Deploy' ? 'deploy_retried' : 'release_retried',
      { type: 'run', id: started.runId },
      {
        kind: 'release_retried',
        runId: failed.runId,
        ...(plan._tag === 'Deploy' ? { tag: plan.tag } : undefined),
        startedRunId: started.runId,
        cause: answered
      }
    )
  }).pipe(Effect.asVoid)
