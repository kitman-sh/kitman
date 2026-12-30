import { createId, heldWorkBundle, type RefusedPush } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { questions, repoBindings, runs, type runVerifications, stepAttempts, type ProgramStepLaunch } from '@kitman/db'
import { and, eq, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { ofStepOf, type Transaction } from '../program-journal'
import { recordRunDisplays } from '../run-display-record'
import { questionRow } from '../run.service'
import { resumePoint } from '../step-checkpoints'
import { announceQuestionWithPmTurnIn } from './questions'

type StepAttempt = typeof stepAttempts.$inferSelect

/** The Questions a Step waits on: not the one Kitman asks about a refused checkpoint while the agent works on. */
export const stepWaitsOnQuestion = sql`${questions.refusedPush} IS DISTINCT FROM 'working'`

/** The Questions an agent asked, not Kitman's own about a refused push. */
export const agentAsked = isNull(questions.refusedPush)

/** The verification `workUnitId` holds finished work whose push waits for a person. */
export const awaitsRefusedPush = (workUnitId: AnyPgColumn | SQL) => sql<boolean>`EXISTS (
  SELECT 1 FROM ${questions} WHERE ${questions.heldVerificationId} = ${workUnitId} AND ${questions.status} = 'open'
)`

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
        isNotNull(questions.refusedPush),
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
}

type HeldCommit = {
  readonly ref: string
  readonly commit: string
  /** The branch is Kitman's alone and holds nothing but its last build. */
  readonly replaces?: boolean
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

const shellQuoted = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`

const askedOnceFinished = (refused: RefusedWork, { ref, commit, replaces = false }: HeldCommit) => ({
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
    `git push ${replaces ? '--force ' : ''}origin ${shellQuoted(`${commit}:refs/heads/${refused.branch}`)}`,
    '```',
    ...(replaces
      ? []
      : [
          '',
          'If GitHub refuses that push because the branch has moved, merge the commit into the branch and push that.'
        ]),
    '',
    'After your answer the Run goes on from this commit; the work is not done again.'
  ].join('\n'),
  options: [permissionGranted, pushedByMe],
  optionDescriptions: {
    [permissionGranted]: `${grantOf(refused)} Kitman then pushes the commit. ${risk}`,
    [pushedByMe]: `Choose this once ${refused.branch} holds the commit. Kitman asks again if it does not.`
  },
  recommended: pushedByMe,
  recommendationReason: `It changes no permission, and you see the workflow change before it lands. ${risk}`
})

const repositoryName = ({ owner, name }: typeof repoBindings.$inferSelect) => `${owner}/${name}`

const lockedRun = (tx: Transaction, runId: string) =>
  Effect.gen(function* () {
    const [run] = yield* tx.select().from(runs).where(eq(runs.id, runId)).for('no key update').limit(1)

    return run ?? (yield* new ApplicationNotFoundError('Run not found'))
  })

const askIn = (
  tx: Transaction,
  run: typeof runs.$inferSelect,
  { prompt, options, ...advice }: ReturnType<typeof askedWhileWorking | typeof askedOnceFinished>,
  about: Pick<typeof questions.$inferInsert, 'stepKey' | 'waitId'> &
    Partial<Pick<typeof questions.$inferInsert, 'id' | 'stepAttemptId' | 'heldVerificationId' | 'deferredName'>> & {
      readonly refusedPush: 'working' | 'finished'
    },
  now: Date
) =>
  Effect.gen(function* () {
    const requestedBy = run.triggerJson.metadata.requestedByUserId

    const [stored] = yield* tx
      .insert(questions)
      .values({
        id: createId(),
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        runId: run.id,
        prompt,
        options,
        ...questionRow(advice),
        humanOnly: true,
        responderPolicyJson: {
          eligibleMemberIds: RuntimeType.isString(requestedBy) ? [requestedBy] : [],
          allowWorkspaceAdmins: true
        },
        ...about
      })
      .returning()

    if (stored === undefined) return yield* new ApplicationNotFoundError('Question not found')
    yield* recordRunDisplays(tx, [run.id], now)
    yield* announceQuestionWithPmTurnIn(tx, run, stored, now)
  })

/**
 * Asks a person about a push of the attempt the forge refused for a workflow file, on its locked Run. With `commit`
 * its work is finished and its checkpoint holds it, and the attempt is marked to be pushed rather than run once the
 * Question closes. Without, the Question is asked once for the Step, its retries too, and not of a person who already
 * said, in this Run, that they push it themselves.
 */
export const askAboutRefusedPushIn = (
  tx: Transaction,
  attempt: StepAttempt & { readonly launchJson: ProgramStepLaunch | null },
  refused: RefusedPush & { readonly commit?: string | undefined },
  now: Date
) =>
  Effect.gen(function* () {
    const run = yield* lockedRun(tx, attempt.runId)

    const [repository] =
      attempt.repoBindingId === null
        ? []
        : yield* tx.select().from(repoBindings).where(eq(repoBindings.id, attempt.repoBindingId)).limit(1)

    if (repository === undefined || attempt.checkout !== 'write' || attempt.branch === null)
      return yield* new ApplicationError('capability_denied', 'This Step pushes to no repository')

    const { commit, ...refusal } = refused
    const work = { ...refusal, step: attempt.stepKey, repository: repositoryName(repository), branch: attempt.branch }
    const about = { stepKey: attempt.stepKey, stepAttemptId: attempt.id }

    if (commit === undefined) {
      const [settled] = yield* tx
        .select({ id: questions.id })
        .from(questions)
        .where(
          and(
            eq(questions.runId, run.id),
            eq(questions.refusedPush, 'working'),
            or(
              sql`${questions.answerJson}->>'value' = ${willPush}`,
              and(ne(questions.status, 'no_longer_needed'), ofStepOf(tx, attempt))
            )
          )
        )
        .limit(1)

      if (settled !== undefined) return

      return yield* askIn(
        tx,
        run,
        askedWhileWorking(work),
        { ...about, waitId: `${attempt.id}:push-refused`, refusedPush: 'working' },
        now
      )
    }

    const ref = (yield* resumePoint(tx, attempt))?.ref

    if (ref === undefined)
      return yield* new ApplicationError('invalid_state', 'The Step has no checkpoint that holds its finished work')

    const [open] = yield* tx
      .select({ id: questions.id })
      .from(questions)
      .where(
        and(
          eq(questions.stepAttemptId, attempt.id),
          eq(questions.status, 'open'),
          eq(questions.refusedPush, 'finished')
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

    yield* askIn(
      tx,
      run,
      askedOnceFinished(work, { ref, commit }),
      { ...about, waitId: `${attempt.id}:finished-push-refused:${createId()}`, refusedPush: 'finished' },
      now
    )
  })

/** Asks a person, once while the Question is open, about the finished work of a verification its Runner holds. */
export const askAboutHeldVerificationIn = (
  tx: Transaction,
  verification: Pick<typeof runVerifications.$inferSelect, 'id' | 'runId' | 'step' | 'repoBindingId' | 'trainJson'>,
  held: RefusedPush & Omit<HeldCommit, 'replaces'> & { readonly branch: string },
  now: Date
) =>
  Effect.gen(function* () {
    const run = yield* lockedRun(tx, verification.runId)

    const [open] = yield* tx
      .select({ id: questions.id })
      .from(questions)
      .where(and(eq(questions.heldVerificationId, verification.id), eq(questions.status, 'open')))
      .limit(1)

    if (open !== undefined) return

    const [repository] = yield* tx
      .select()
      .from(repoBindings)
      .where(eq(repoBindings.id, verification.repoBindingId))
      .limit(1)

    if (repository === undefined) return yield* new ApplicationNotFoundError('RepoBinding not found')
    const { file, missing, branch, ref, commit } = held
    const id = createId()
    const deferredName = `refused-push/${id}`

    yield* askIn(
      tx,
      run,
      askedOnceFinished(
        { file, missing, branch, step: verification.step, repository: repositoryName(repository) },
        { ref, commit, replaces: verification.trainJson !== null }
      ),
      {
        id,
        stepKey: verification.step,
        waitId: `${run.id}:${deferredName}`,
        deferredName,
        heldVerificationId: verification.id,
        refusedPush: 'finished'
      },
      now
    )
  })
