import { createId, heldWorkBundle, type RefusedPush } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { questions, repoBindings, runs, stepAttempts, type ProgramStepLaunch } from '@kitman/db'
import { and, eq, like, notLike, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { questionRow } from '../run.service'
import { resumePoint } from '../step-checkpoints'
import { announceQuestionWithPmTurnIn } from './questions'

type StepAttempt = typeof stepAttempts.$inferSelect

const workingSuffix = ':push-refused'

const finishedInfix = ':finished-push-refused:'

/** The Questions a Step waits on: not the one Kitman asks about a refused checkpoint while the agent works on. */
export const stepWaitsOnQuestion = notLike(questions.waitId, `%${workingSuffix}`)

/** The Questions an agent asked, not Kitman's own about a refused push. */
export const agentAsked = and(stepWaitsOnQuestion, notLike(questions.waitId, `%${finishedInfix}%`))

const permissionGranted = 'Permission granted'

const pushedByMe = 'Commit pushed'

const willPush = 'I will push it myself'

/** Whether a person answered, on the Run of the work, that Kitman may push its workflow files. */
export const workflowsGrantedIn = (q: Pick<Transaction, 'select'>, runId: string) =>
  q
    .select({ id: questions.id })
    .from(questions)
    .where(
      and(
        eq(questions.runId, runId),
        or(like(questions.waitId, `%${workingSuffix}`), like(questions.waitId, `%${finishedInfix}%`)),
        sql`${questions.answerJson}->>'value' = ${permissionGranted}`
      )
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

const grantOf = ({ missing }: RefusedPush) =>
  missing === 'workflows permission'
    ? 'Give the GitHub App of this connection the repository permission "Workflows: Read and write", accept it on the installation, then choose this.'
    : 'Give the token this repository is pushed with the `workflow` scope, or replace it with one that has it, then choose this.'

const risk = "It lets agents change this repository's CI, which can read its secrets."

const lacks = ({ missing }: RefusedPush) =>
  missing === 'workflows permission'
    ? "Kitman's GitHub App lacks the `workflows` permission"
    : 'the token it was pushed with lacks the `workflow` scope'

type RefusedWork = RefusedPush & {
  readonly step: string
  readonly repository: string
  readonly branch: string
  readonly ref: string | undefined
}

const askedWhileWorking = (refused: RefusedWork) => ({
  prompt: [
    `GitHub refused to take the work of Step "${refused.step}" in ${refused.repository}: it changes the workflow file ${refused.file}, and ${lacks(refused)}.`,
    'The agent works on, and Kitman keeps its work. Once it is finished, its push will be refused too unless the permission is there.'
  ].join(' '),
  options: [permissionGranted, willPush],
  optionDescriptions: {
    [permissionGranted]: `${grantOf(refused)} ${risk}`,
    [willPush]:
      'Kitman keeps the finished commit and asks you to push it, with the commands that do. The Step waits for that.'
  },
  recommended: willPush,
  recommendationReason: `It changes no permission. ${risk}`
})

const askedOnceFinished = (refused: RefusedWork, ref: string, commit: string) => ({
  prompt: [
    `Step "${refused.step}" is finished, but GitHub refused to push it to ${refused.branch} in ${refused.repository}: it changes the workflow file ${refused.file}, and ${lacks(refused)}.`,
    '',
    `Kitman keeps the finished commit ${commit} at ${ref} until you answer. To push it yourself, run this in a clone of the repository:`,
    '',
    '```sh',
    'git fetch origin',
    `git fetch origin ${ref}`,
    `git show FETCH_HEAD:${heldWorkBundle} > ${heldWorkBundle}`,
    `git fetch ./${heldWorkBundle} ${ref}`,
    `git push origin ${commit}:refs/heads/${refused.branch}`,
    '```',
    '',
    'After your answer the Run goes on from this commit; no agent does the work again.'
  ].join('\n'),
  options: [permissionGranted, pushedByMe],
  optionDescriptions: {
    [permissionGranted]: `${grantOf(refused)} Kitman then pushes the commit. ${risk}`,
    [pushedByMe]: `Choose this once ${refused.branch} holds the commit. Kitman asks again if it does not.`
  },
  recommended: pushedByMe,
  recommendationReason: `It changes no permission, and you see the workflow change before it lands. ${risk}`
})

/**
 * Asks a person about a push of the attempt the forge refused for a workflow file, on its locked Run. With `commit`
 * its work is finished and its checkpoint holds it, and the attempt is marked to be pushed rather than run once the
 * Question closes. Without, the Question is asked once for the attempt, and not of a person who already said, in this
 * Run, that they push it themselves.
 */
export const askAboutRefusedPushIn = (
  tx: Transaction,
  attempt: StepAttempt & { readonly launchJson: ProgramStepLaunch | null },
  refused: RefusedPush & { readonly commit?: string | undefined },
  now: Date
) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, attempt.runId)).for('no key update').limit(1)

    if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

    const [repository] =
      attempt.repoBindingId === null
        ? []
        : yield* tx.select().from(repoBindings).where(eq(repoBindings.id, attempt.repoBindingId)).limit(1)

    if (repository === undefined || attempt.checkout !== 'write' || attempt.branch === null)
      return yield* new ApplicationError('capability_denied', 'This Step pushes to no repository')

    const { commit } = refused
    const ref = (yield* resumePoint(tx, attempt))?.ref

    const work = {
      file: refused.file,
      missing: refused.missing,
      step: attempt.stepKey,
      repository: `${repository.owner}/${repository.name}`,
      branch: attempt.branch,
      ref
    }

    if (commit === undefined) {
      const [settled] = yield* tx
        .select({ id: questions.id })
        .from(questions)
        .where(
          and(
            eq(questions.runId, run.id),
            or(
              eq(questions.waitId, `${attempt.id}${workingSuffix}`),
              and(like(questions.waitId, `%${workingSuffix}`), sql`${questions.answerJson}->>'value' = ${willPush}`)
            )
          )
        )
        .limit(1)

      if (settled !== undefined) return
    } else {
      if (ref === undefined)
        return yield* new ApplicationError('invalid_state', 'The Step has no checkpoint that holds its finished work')

      const [open] = yield* tx
        .select({ id: questions.id })
        .from(questions)
        .where(
          and(
            eq(questions.stepAttemptId, attempt.id),
            eq(questions.status, 'open'),
            like(questions.waitId, `%${finishedInfix}%`)
          )
        )
        .limit(1)

      // Asked again after a lost reply.
      if (open !== undefined) return

      // A person may take longer than the Step's time budget, which is for running.
      yield* tx
        .update(stepAttempts)
        .set({
          launchJson: sql`${stepAttempts.launchJson} || '{"finishedWork": true}'::jsonb`,
          deadlineAt: null,
          updatedAt: now
        })
        .where(eq(stepAttempts.id, attempt.id))
    }

    const { prompt, options, ...advice } =
      commit === undefined || ref === undefined ? askedWhileWorking(work) : askedOnceFinished(work, ref, commit)

    const requestedBy = run.triggerJson.metadata.requestedByUserId

    const [stored] = yield* tx
      .insert(questions)
      .values({
        id: createId(),
        waitId: commit === undefined ? `${attempt.id}${workingSuffix}` : `${attempt.id}${finishedInfix}${createId()}`,
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        runId: run.id,
        stepKey: attempt.stepKey,
        stepAttemptId: attempt.id,
        prompt,
        options,
        ...questionRow(advice),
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
