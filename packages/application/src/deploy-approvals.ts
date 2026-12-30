import {
  awaitingApproval,
  createId,
  defaultDeployTarget,
  deployTargetVariable,
  type DeployFile,
  type DeployFiles,
  type DeployFileChange,
  type DeployFilesQuestion,
  type DeployFileVersion,
  type ReleasedTag
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  auditEvents,
  deployApprovals,
  organizations,
  questions,
  repoBindings,
  runs,
  runVerifications
} from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { isWorkspaceAdminIn } from './approval-questions'
import { approvesDeploy, deployApprovalDecision } from './deploy-approval-decision'
import type { DeployFileReader } from './deploy-file-reader'
import { shownDeployFile, visibleText } from './deploy-file-versions'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { approvedDeploy, awaitsDeployApproval } from './named-deploys'
import { deployApprovalCause, notify, readersOf, resolveDeployApprovalWait } from './notifications'
import type { Transaction } from './program-journal'
import { decisionColumns } from './program-run/decision-questions'
import { repositoryOf } from './release-records'
import { runQuestionAskedIn } from './run-events'
import { workspaceAdminsOf } from './runner-people'
import { workspaceDecisionLimits } from './workspace-preferences'

type Verification = typeof runVerifications.$inferSelect

type RepoBindingRow = typeof repoBindings.$inferSelect

/** Named in place of the files when the forge gives none, as the config is where they are listed. */
const configFile = 'kitman.config.ts'

/** How long a deploy waits for the forge before its files count as unreadable. */
const readLimit: Duration.Input = '30 seconds'

const unread = (reason: string): readonly DeployFile[] => [{ path: configFile, status: 'unread', reason }]

/** The deploy files of a repository at `script`, by path; it never fails, as files that cannot be read are for a person. */
export const readDeployFilesAt = (
  reader: DeployFileReader['Service'] | undefined,
  binding: RepoBindingRow,
  script: ReleasedTag
) => {
  const repository = repositoryOf(binding)

  if (reader === undefined || repository === undefined)
    return Effect.succeed<DeployFiles>({ ...script, files: unread('Kitman has no connected forge to read it from') })

  return reader
    .at(repository, {
      revision: script.revision,
      ...(binding.pathPrefix === null ? undefined : { pathPrefix: binding.pathPrefix })
    })
    .pipe(
      Effect.timeoutOption(readLimit),
      Effect.map(Option.getOrElse(() => unread('the forge did not answer in time'))),
      Effect.catch(error =>
        Effect.as(Effect.logWarning('deploy_files_unread', binding.id, error.message), unread(error.message))
      ),
      Effect.map((files): DeployFiles => ({
        ...script,
        files: files.toSorted((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
      }))
    )
}

/** The Deploy Target a deploy goes to, as its command is told it. */
export const deployTargetOf = ({ commandJson }: Pick<Verification, 'commandJson'>) =>
  commandJson?.env?.[deployTargetVariable] || defaultDeployTarget

/** Text a repository controls as a code span, with nothing that ends it. */
const shown = (text: string) => `\`${visibleText(text.replaceAll('`', ' '))}\``

/** A tag, which a repository controls, with nothing Markdown reads. */
const tagText = (tag: string) => tag.replace(/[\\`*_[\]()<>!|~]/gu, '\\$&')

const isSameFile = (left: DeployFile, right: DeployFile) =>
  left.status === 'read' && right.status === 'read'
    ? left.kind === right.kind && left.hash === right.hash
    : left.status === 'absent' && right.status === 'absent'

type Approved = Pick<typeof deployApprovals.$inferSelect, 'tag' | 'revision' | 'filesJson'>

/** What a person is asked to approve: each file that is not as it was last approved, at both tags. */
const questionOf = (
  binding: RepoBindingRow,
  deploy: { readonly target: string; readonly tag: string },
  approved: Approved | undefined,
  now: DeployFiles,
  adminsReadIt: boolean
): DeployFilesQuestion => {
  const before = new Map(approved?.filesJson.map(file => [file.path, file]))
  const after = new Map(now.files.map(file => [file.path, file]))

  const files = [...new Set([...after.keys(), ...before.keys()])].toSorted().flatMap((path): DeployFileChange[] => {
    const [was, is] = [before.get(path), after.get(path)]

    if (was !== undefined && is !== undefined && isSameFile(was, is)) return []

    return [
      {
        path: visibleText(path),
        ...(approved === undefined || was === undefined
          ? undefined
          : { approved: shownDeployFile(binding, approved, was) }),
        ...(is === undefined ? undefined : { asked: shownDeployFile(binding, now, is) })
      }
    ]
  })

  return {
    target: deploy.target,
    tag: visibleText(deploy.tag),
    scriptTag: visibleText(now.tag),
    ...(approved === undefined ? undefined : { approvedTag: visibleText(approved.tag) }),
    files,
    adminsReadIt
  }
}

const versionText = (version: DeployFileVersion) => {
  const tag = tagText(version.tag)

  if (version.status === 'absent') return `none at ${tag}`

  if (version.status === 'unread') return `unread at ${tag}`

  return version.url === undefined ? `${version.hash.slice(0, 12)} at ${tag}` : `[at ${tag}](${version.url})`
}

/** A line for a changed file, linking both versions. */
const changedLine = ({ path, approved, asked }: DeployFileChange, isFirst: boolean) => {
  const change =
    asked?.status === 'unread'
      ? `Kitman could not read it: ${shown(asked.reason)}`
      : asked === undefined
        ? 'no longer a deploy file'
        : !isFirst && approved === undefined
          ? 'not a deploy file before'
          : undefined

  const parts = [
    change,
    approved === undefined ? undefined : versionText(approved),
    asked === undefined || asked.status === 'unread' ? undefined : versionText(asked)
  ]

  return `- ${shown(path)}: ${parts.filter(part => part !== undefined).join(', ')}`
}

/** The Question in words, for wherever its `deployFiles` are not shown. */
const promptOf = ({ target, tag, scriptTag, approvedTag, files, adminsReadIt }: DeployFilesQuestion) => {
  const [deployed, script] = [tagText(tag), tagText(scriptTag)]
  const runs = script === deployed ? deployed : `${deployed}, with the deploy script of ${script}`

  const why =
    approvedTag === undefined
      ? `No person has approved the deploy files of ${target} yet. These are the files at ${script} that decide what its deploy runs:`
      : `These deploy files of ${target} are not as a person last approved them, at ${tagText(approvedTag)}:`

  return [
    why,
    files.map(file => changedLine(file, approvedTag === undefined)).join('\n'),
    ...(adminsReadIt
      ? []
      : [
          'Only an owner or admin of the Workspace can answer, and none of them can see this Run. A member of its private Team or Mission can add one.'
        ]),
    `Deploy ${runs}, to ${target}, and give the deploy the Secrets set for ${target}?`
  ].join('\n\n')
}

const isTrueOf = (tx: Transaction, verificationId: string, holds: typeof approvedDeploy) =>
  Effect.map(
    tx
      .select({ holds: holds(runVerifications.id) })
      .from(runVerifications)
      .where(eq(runVerifications.id, verificationId))
      .limit(1),
    ([row]) => row?.holds === true
  )

/**
 * Keeps the deploy files read for a waiting deploy, and opens a human-only Question on its Run unless they match what a
 * person last approved for its target. Without a match no Runner is offered the deploy, and it gets no Secret.
 */
export const judgeDeployFilesIn = (tx: Transaction, verificationId: string, files: DeployFiles) =>
  Effect.gen(function* () {
    const [verification] = yield* tx
      .select()
      .from(runVerifications)
      .where(eq(runVerifications.id, verificationId))
      .for('update')
      .limit(1)

    const released = verification?.releasedJson

    if (verification?.status !== 'waiting' || released?.script.revision !== files.revision) return

    if (yield* isTrueOf(tx, verificationId, approvedDeploy)) return

    // What an open Question shows is what its answer approves.
    if (yield* isTrueOf(tx, verificationId, awaitsDeployApproval)) return

    const now = yield* currentDate

    yield* tx
      .update(runVerifications)
      .set({ deployFilesJson: files, updatedAt: now })
      .where(eq(runVerifications.id, verificationId))

    if (yield* isTrueOf(tx, verificationId, approvedDeploy)) return

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, verification.runId)).for('no key update').limit(1)

    const [binding] = yield* tx
      .select()
      .from(repoBindings)
      .where(eq(repoBindings.id, verification.repoBindingId))
      .limit(1)

    if (run?.status !== 'running' || binding === undefined) return
    const target = deployTargetOf(verification)

    const [approved] = yield* tx
      .select()
      .from(deployApprovals)
      .where(and(eq(deployApprovals.repoBindingId, binding.id), eq(deployApprovals.target, target)))
      .limit(1)

    const admins = yield* workspaceAdminsOf(tx, run.workspaceId)
    const adminsReadIt = (yield* readersOf(tx, run.id, admins)).length > 0
    const question = questionOf(binding, { target, tag: released.deployed.tag }, approved, files, adminsReadIt)

    const [workspace] = yield* tx
      .select({ metadata: organizations.metadata })
      .from(organizations)
      .where(eq(organizations.id, run.workspaceId))
      .limit(1)

    const id = createId()
    const deferredName = `deploy-approval/${id}`

    const [asked] = yield* tx
      .insert(questions)
      .values({
        id,
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        runId: run.id,
        stepKey: verification.step,
        waitId: `${run.id}:${deferredName}`,
        deferredName,
        prompt: promptOf(question),
        ...decisionColumns(deployApprovalDecision(question, workspaceDecisionLimits(workspace?.metadata))),
        humanOnly: true,
        approvesDeployId: verification.id,
        approvesDeployFilesJson: files,
        deployFilesQuestionJson: question,
        // Those who name a target's Runners.
        responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true }
      })
      .returning()

    if (asked === undefined) return

    yield* runQuestionAskedIn(tx, run, { id, name: asked.stepKey, humanOnly: true, at: now })

    const waiting = { run, kind: 'question_waiting', cause: asked.waitId, shown: asked.stepKey } as const

    if (adminsReadIt)
      return yield* Effect.forEach(admins, addressee => notify(tx, { ...waiting, addressee }), { discard: true })

    // Those who can see the Run can add someone who may answer.
    yield* notify(tx, waiting)
    const runnerId = binding.deployTargetRunnersJson[target]?.[0]

    if (runnerId === undefined) return

    yield* notify(tx, {
      run,
      kind: 'no_runner',
      cause: deployApprovalCause(verification.id),
      shown: awaitingApproval,
      reason: `A deploy to ${target} waits for an owner or admin to approve its deploy files, in a private Run none of them can see. A member of its Team or Mission can add one.`,
      waitsFor: { runnerId, recipients: admins }
    })
  })

/** Records what a person's answer to a deploy's Question decides; the deploy to end, when they refused it. */
export const approveDeployThroughQuestionIn = (
  tx: Transaction,
  question: typeof questions.$inferSelect & { readonly approvesDeployId: string },
  answer: { readonly value: string; readonly answeredByUserId?: string | undefined }
) =>
  Effect.gen(function* () {
    const person = answer.answeredByUserId

    if (person === undefined || !(yield* isWorkspaceAdminIn(tx, question.workspaceId, person)))
      return yield* new ApplicationError(
        'question_responder_refused',
        "Only an owner or admin of the Workspace may approve a Deploy Target's deploy files"
      )

    const approves = approvesDeploy(answer.value)

    if (approves === undefined)
      return yield* new ApplicationError('answer_not_accepted', 'An answer approves or refuses the deploy')

    const [verification] = yield* tx
      .select()
      .from(runVerifications)
      .where(eq(runVerifications.id, question.approvesDeployId))
      .limit(1)

    const files = question.approvesDeployFilesJson

    if (verification === undefined || files === null) return yield* new ApplicationNotFoundError('Deploy not found')
    const target = deployTargetOf(verification)
    const now = yield* currentDate

    yield* resolveDeployApprovalWait(verification.id)

    if (approves) {
      const approval = {
        workspaceId: verification.workspaceId,
        tag: files.tag,
        revision: files.revision,
        filesJson: files.files,
        verificationId: verification.id,
        questionId: question.id,
        approvedByUserId: person,
        approvedAt: now
      }

      yield* tx
        .insert(deployApprovals)
        .values({ repoBindingId: verification.repoBindingId, target, ...approval })
        .onConflictDoUpdate({ target: [deployApprovals.repoBindingId, deployApprovals.target], set: approval })
    }

    yield* tx.insert(auditEvents).values({
      id: createId(),
      workspaceId: verification.workspaceId,
      actorType: 'human',
      actorId: person,
      action: approves ? 'deploy_files.approved' : 'deploy_files.refused',
      entityType: 'repo_binding',
      entityId: verification.repoBindingId,
      metadataJson: { target, tag: files.tag, revision: files.revision, questionId: question.id, runId: question.runId }
    })

    return approves
      ? undefined
      : { verification, refused: `A person refused the deploy files of ${target} at ${files.tag}` }
  })
