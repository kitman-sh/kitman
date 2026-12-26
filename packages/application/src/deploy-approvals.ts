import {
  awaitingApproval,
  createId,
  defaultDeployTarget,
  deployTargetVariable,
  type DeployFile,
  type DeployFiles,
  type ForgeKind,
  type ReleasedTag
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { auditEvents, deployApprovals, questions, repoBindings, runs, runVerifications } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { approveOption } from './approval-decision'
import { isWorkspaceAdminIn } from './approval-questions'
import type { DeployFileReader } from './deploy-file-reader'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { approvedDeploy, awaitsDeployApproval } from './named-deploys'
import { deployApprovalCause, notify, readersOf, resolveDeployApprovalWait } from './notifications'
import type { Transaction } from './program-journal'
import { repositoryOf } from './release-records'
import { runQuestionAskedIn } from './run-events'
import { workspaceAdminsOf } from './runner-people'

type Verification = typeof runVerifications.$inferSelect

type RepoBindingRow = typeof repoBindings.$inferSelect

export const refuseOption = 'Refuse'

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
const deployTargetOf = ({ commandJson }: Pick<Verification, 'commandJson'>) =>
  commandJson?.env?.[deployTargetVariable] || defaultDeployTarget

/** A path segment in a Markdown link, where a parenthesis would end it. */
const linkSegment = (segment: string) => encodeURIComponent(segment).replaceAll('(', '%28').replaceAll(')', '%29')

/** A forge's page for a file or directory at a commit; undefined where Kitman does not know its addresses. */
const forgePage = (
  { provider, host, owner, name }: Pick<RepoBindingRow, 'host' | 'owner' | 'name'> & { readonly provider: string },
  revision: string,
  { path, kind }: Extract<DeployFile, { status: 'read' }>
) => {
  const page = `https://${host}/${owner}/${name}`
  const view = kind === 'directory' ? 'tree' : 'blob'
  const at = `${revision}/${path.split('/').map(linkSegment).join('/')}`

  return new Map<string, string>([
    ['github', `${page}/${view}/${at}`],
    ['gitlab', `${page}/-/${view}/${at}`],
    ['gitee', `${page}/${view}/${at}`],
    ['forgejo', `${page}/src/commit/${at}`],
    ['gitea', `${page}/src/commit/${at}`],
    ['bitbucket', `${page}/src/${at}`]
  ] satisfies [ForgeKind, string][]).get(provider)
}

/** Text a repository controls as a code span: on one line, with nothing that ends the span or cannot be seen. */
const shown = (text: string) => `\`${text.replace(/[`\s\p{C}]+/gu, ' ').slice(0, 300)}\``

/** A tag, which a repository controls, with nothing Markdown reads. */
const tagText = (tag: string) => tag.replace(/[\\`*_[\]()<>!|~]/gu, '\\$&')

const isSameFile = (left: DeployFile, right: DeployFile) =>
  left.status === 'read' && right.status === 'read'
    ? left.kind === right.kind && left.hash === right.hash
    : left.status === 'absent' && right.status === 'absent'

type Approved = Pick<typeof deployApprovals.$inferSelect, 'tag' | 'revision' | 'filesJson'>

/** A line for each file that is not as it was last approved, linking both versions. */
const changedLines = (binding: RepoBindingRow, approved: Approved | undefined, now: DeployFiles) => {
  const version = (at: ReleasedTag, file: DeployFile | undefined) => {
    if (file === undefined) return undefined

    if (file.status === 'absent') return `none at ${tagText(at.tag)}`

    if (file.status === 'unread') return `unread at ${tagText(at.tag)}`
    const page = forgePage(binding, at.revision, file)

    return page === undefined ? `${file.hash.slice(0, 12)} at ${tagText(at.tag)}` : `[at ${tagText(at.tag)}](${page})`
  }

  const before = new Map(approved?.filesJson.map(file => [file.path, file]))
  const after = new Map(now.files.map(file => [file.path, file]))

  return [...new Set([...after.keys(), ...before.keys()])].toSorted().flatMap(path => {
    const [was, is] = [before.get(path), after.get(path)]

    if (was !== undefined && is !== undefined && isSameFile(was, is)) return []

    const change =
      is?.status === 'unread'
        ? `Kitman could not read it: ${shown(is.reason)}`
        : is === undefined
          ? 'no longer a deploy file'
          : approved !== undefined && was === undefined
            ? 'not a deploy file before'
            : undefined

    const versions = [
      ...(approved === undefined ? [] : [version(approved, was)]),
      is?.status === 'unread' ? undefined : version(now, is)
    ].filter(part => part !== undefined)

    return [`- ${shown(path)}: ${[...(change === undefined ? [] : [change]), ...versions].join(', ')}`]
  })
}

const promptOf = (
  binding: RepoBindingRow,
  deploy: { readonly target: string; readonly deployed: string },
  approved: Approved | undefined,
  files: DeployFiles,
  adminsReadIt: boolean
) => {
  const { target } = deploy
  const [deployed, script] = [tagText(deploy.deployed), tagText(files.tag)]
  const runs = script === deployed ? deployed : `${deployed}, with the deploy script of ${script}`

  const why =
    approved === undefined
      ? `No person has approved the deploy files of ${target} yet. These are the files at ${script} that decide what its deploy runs:`
      : `These deploy files of ${target} are not as a person last approved them, at ${tagText(approved.tag)}:`

  return [
    why,
    changedLines(binding, approved, files).join('\n'),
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
    const id = createId()
    const deferredName = `deploy-approval/${id}`

    const [question] = yield* tx
      .insert(questions)
      .values({
        id,
        workspaceId: run.workspaceId,
        teamId: run.teamId,
        runId: run.id,
        stepKey: verification.step,
        waitId: `${run.id}:${deferredName}`,
        deferredName,
        prompt: promptOf(binding, { target, deployed: released.deployed.tag }, approved, files, adminsReadIt),
        options: [approveOption, refuseOption],
        optionDescriptionsJson: {
          [approveOption]: `Runs this deploy with the Secrets of ${target}, and later ones without asking while these files stay as they are`,
          [refuseOption]: 'Runs nothing, and the Deploy ends not deployed'
        },
        humanOnly: true,
        approvesDeployId: verification.id,
        approvesDeployFilesJson: files,
        // Those who name a target's Runners.
        responderPolicyJson: { eligibleMemberIds: [], allowWorkspaceAdmins: true }
      })
      .returning()

    if (question === undefined) return

    yield* runQuestionAskedIn(tx, run, { id, name: question.stepKey, humanOnly: true, at: now })

    const waiting = { run, kind: 'question_waiting', cause: question.waitId, shown: question.stepKey } as const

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

    const [verification] = yield* tx
      .select()
      .from(runVerifications)
      .where(eq(runVerifications.id, question.approvesDeployId))
      .limit(1)

    const files = question.approvesDeployFilesJson

    if (verification === undefined || files === null) return yield* new ApplicationNotFoundError('Deploy not found')
    const target = deployTargetOf(verification)
    const approves = answer.value === approveOption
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
