import {
  agentWork,
  artifact,
  ask,
  claim,
  defineLoop,
  mergeChangeRequest,
  pipelineMoved,
  pipelineStatus,
  release,
  ReleaseScope,
  ReleaseTrigger,
  ResolvedReleaseTrigger,
  ResolvedDeliveryTarget,
  rerunPipeline,
  runDeploy,
  ShippedScope,
  shippedScope,
  StepFailed,
  type LoopEvent,
  verify,
  waitFor
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { DeliveryFields, deliveryLayerWords, epicOf } from './delivery'

/** An id a full-auto answer's evidence can carry: Kitman refuses an empty one or one over 240 characters. */
const ApprovalRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

/** What identifies a `change_request.approval` Event's approval: a Kitman review's id, else the forge approval's `approvalId`. */
export const approvalRef = (event: LoopEvent | undefined) =>
  [event?.payload.reviewId, event?.payload.approvalId].find(Schema.is(ApprovalRef))

const Input = Schema.Struct({
  /** The tag to release; the drafting agent proposes one when left out. */
  tag: Schema.optional(Schema.String),
  /** The revision to tag; the Run's base branch head when left out. */
  revision: Schema.optional(Schema.String),
  /** The approval of the change being released, recorded with a full-auto approval of the release. */
  review: Schema.optional(ApprovalRef),
  /** A release ChangeRequest to wait for, merge, and tag the merge of. */
  changeRequestId: Schema.optional(Schema.String),
  /** The Task it delivers, whose Project's release trigger the Run uses. */
  taskId: Schema.optional(Schema.String),
  /** What the release deploys to; one Release deploys to it at a time. The deploy Event type when left out. */
  deployTarget: Schema.optional(Schema.String),
  /** The Event type the deploy reports; `deploy` when left out. Its payload names the `tag` and a `status`. */
  deployEvent: Schema.optional(Schema.String),
  /** How long to wait for the deploy; 60 when left out. */
  deployTimeoutMinutes: Schema.optional(Schema.Int),
  /** The repository to release; the Run's Task's, else its Team's default, when left out. */
  repoBindingId: Schema.optional(Schema.String),
  /** This Run's own release trigger, over its Project's, Team's and Workspace's; `merge` releases now, as for a hotfix. */
  releaseTrigger: Schema.optional(ReleaseTrigger),
  /** The release trigger the Run uses and the layer it came from; Kitman sets it when the Run starts. */
  releaseWhen: Schema.optional(ResolvedReleaseTrigger),
  /** The Milestone or Project whose completion started this Release, and the Tasks it ships. */
  releaseScope: Schema.optional(ReleaseScope),
  /** The Project's version its Milestone or Project releases; Kitman sets it when release.due starts the Run. */
  version: Schema.optional(Schema.String),
  /** Whether it releases the next release candidate of `version`, numbered once it holds the deploy target, or `version`. */
  candidate: Schema.optional(Schema.Boolean),
  ...DeliveryFields
})

const Drafted = Schema.Struct({
  /** The next version's tag. */
  tag: Schema.String,
  /** The latest release tag before it; left out when there is none. */
  previousTag: Schema.optional(Schema.String),
  title: Schema.String,
  notes: Schema.String,
  /** The ChangeRequests the notes cover. */
  changeRequests: Schema.Array(Schema.String)
})

type Drafted = typeof Drafted.Type

/** The draft, its version picked again once the Release holds the deploy target. */
const Picked = Schema.Struct({
  ...Drafted.fields,
  /** A release tag that already contains the revision and is not this Release's own tag at it, which leaves nothing to release. */
  releasedIn: Schema.optional(Schema.String)
})

const Output = Schema.Struct({
  status: Schema.Literals([
    'gate_failed',
    'not_mergeable',
    'rejected',
    'deployed',
    /** A release candidate the deploy script published and did not deploy. */
    'published',
    'rolled_back',
    'deploy_failed',
    /** The deploy failed after production changed, and so did the rollback: production may be broken. */
    'rollback_failed',
    'timed_out',
    /** Its trigger is a Milestone or Project being done, and this Run was not started by one nor told to release now. */
    'not_due',
    /** A Milestone or Project started it without the version to cut, which a Release never picks for itself. */
    'no_version',
    /** An existing tag already contains the revision, as when another Release tagged it first; never for a Milestone or Project. */
    'nothing_to_release'
  ]),
  /** Why it stopped, or what happened, in a line. */
  reason: Schema.String,
  tag: Schema.optional(Schema.String),
  notesArtifactId: Schema.optional(Schema.String),
  /** A person chose Leave it in the recover Question. */
  leftUndeployed: Schema.optional(Schema.Boolean),
  revision: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  /** The release trigger the Run used and the layer it came from. */
  releaseWhen: Schema.optional(ResolvedReleaseTrigger),
  /** Where the Run's delivery lands and the layer it came from. */
  deliversTo: Schema.optional(ResolvedDeliveryTarget),
  /** The Milestone or Project that triggered it, and the Tasks it shipped. */
  shipped: Schema.optional(ShippedScope)
})

type Output = typeof Output.Type

const triggerWords = {
  milestone: 'a Milestone is done',
  project: 'its Project is done'
} as const

const layerWords = {
  run: 'this Run',
  project: 'its Project',
  team: 'its Team',
  workspace: 'the Workspace'
} as const

const scopeLine = (scope: ReleaseScope) =>
  scope.kind === 'milestone'
    ? `${scope.milestoneName === undefined ? 'a Milestone' : `Milestone ${scope.milestoneName}`} of ${scope.projectName ?? 'its Project'}`
    : scope.projectName === undefined
      ? 'its Project'
      : `Project ${scope.projectName}`

const scopePrompt = (scope: ReleaseScope | undefined) =>
  scope === undefined
    ? []
    : [
        `This release ships ${scopeLine(scope)}, now that its Tasks are done:`,
        scope.tasks.map(task => `- ${task.key} ${task.title}`).join('\n')
      ]

/** What a Milestone or Project releases of its Project's version: its next release candidate, or the version itself. */
type Cut = { readonly version: string; readonly candidate: boolean }

const nextCandidateWords = (version: string) =>
  `the next release candidate of ${version} after the latest the repository has: one past the highest N of any ${version}-rc.N tag, or ${version}-rc.1 when there is none`

const tagWords = (tag: string | undefined, cut: Cut | undefined) => {
  if (cut?.candidate === true)
    return `The release is a release candidate of ${cut.version}, numbered again once it is tagged. Give as tag ${nextCandidateWords(cut.version)}.`

  const given = tag ?? cut?.version

  return given === undefined
    ? 'Propose the next version tag, following the scheme earlier tags use. With no earlier tag, propose v0.1.0 and say so in the notes.'
    : `The release is tagged ${given}.`
}

const draftPrompt = (
  tag: string | undefined,
  cut: Cut | undefined,
  changeRequestId: string | undefined,
  scope?: ReleaseScope
) =>
  [
    'Fetch the base branch and tags first (`git fetch origin --tags`).',
    'Draft the release notes for the ChangeRequests merged since the last release tag on the base branch, including those with no linked Task.',
    ...scopePrompt(scope),
    ...(changeRequestId === undefined ? [] : [`The release ChangeRequest ${changeRequestId} is part of it.`]),
    'Group them by what a user of the software notices, and name each ChangeRequest you cover.',
    tagWords(tag, cut),
    'Give the latest earlier release tag as previousTag, or leave it out when there is none.'
  ].join('\n\n')

const regexSpecial = /[.*+?^$()|[\]{}\\]/g

const escaped = (text: string) => text.replaceAll(regexSpecial, '\\$&')

/** The number of `tag` as a release candidate of `version`; undefined when it is not one. */
const candidateNumber = (tag: string, version: string) => {
  const [, number] = new RegExp(`^${escaped(version)}-rc\\.(\\d+)$`).exec(tag) ?? []

  return number === undefined ? undefined : Number(number)
}

/** `text` naming `tag` where it named `taken`; `-rc.1` is not read inside `-rc.10`. */
const renameTag = (text: string, taken: string, tag: string) =>
  text.replaceAll(new RegExp(`${escaped(taken)}(?!\\d)`, 'g'), tag)

const isTagElsewhere = (failed: StepFailed) => failed.reason.includes('TAG_ELSEWHERE')

/** Another Run already published the tag at this revision. */
const isReleasedByOther = (failed: StepFailed) => failed.reason.includes('TAG_RELEASED')

const redraftPrompt = (drafted: Drafted, edit: string) =>
  [
    'Redraft these release notes as asked, keeping the tag and everything not mentioned.',
    `Asked: ${edit}`,
    '```json',
    JSON.stringify(drafted, null, 2),
    '```'
  ].join('\n\n')

const pickInstructions = (drafted: Drafted, revision: string, givenTag: string | undefined, cut: Cut | undefined) => {
  // A Milestone or Project cuts its own release even at a revision another tag contains, so its Tasks are published.
  if (cut !== undefined)
    return [
      `Fetch the tags (\`git fetch origin --tags\`). ${cut.candidate ? `Give as tag ${nextCandidateWords(cut.version)}, naming it in the title and notes where they name ${drafted.tag}, and` : `The release is tagged ${cut.version}: give the draft unchanged but for`} the latest release tag as previousTag. It is released even when another tag already contains ${revision}: leave releasedIn out.`
    ]

  const ownTag = givenTag ?? drafted.tag

  return [
    `Fetch the tags (\`git fetch origin --tags\`) and list the release tags that contain ${revision} (\`git tag --contains ${revision}\`). ${ownTag} at ${revision} itself, as \`git rev-list -n 1 ${ownTag}\` tells, is this Release tagged on an earlier attempt: ignore it. Any other, ${ownTag} at another commit included, means ${revision} is released already: give that tag as releasedIn and the draft unchanged.`,
    givenTag === undefined
      ? `Otherwise, when ${drafted.tag} is still free and the latest release tag is still ${drafted.previousTag ?? 'none'}, give the draft unchanged. When not, give the next version tag after the latest release tag, that latest tag as previousTag, and drop from the notes and changeRequests what it already released.`
      : `Otherwise give the draft unchanged. The release is tagged ${givenTag}.`
  ]
}

const pickPrompt = (drafted: Drafted, revision: string, givenTag: string | undefined, cut: Cut | undefined) =>
  [
    'This Release now holds the deploy target, so no other Release tags until it settles. Another Release may have tagged since these notes were drafted: pick their version again.',
    ...pickInstructions(drafted, revision, givenTag, cut),
    '```json',
    JSON.stringify(drafted, null, 2),
    '```'
  ].join('\n\n')

const approval = ['Approve', 'Edit notes', 'Reject'] as const

/**
 * Waits at no model cost until the release ChangeRequest is green, approved and mergeable, and gives the head that
 * passed; or why it stopped. `round` names a gate run again after the head moved.
 */
const readyToMerge = (changeRequestId: string, round = 1) =>
  Effect.gen(function* () {
    // A newer head whose pipeline finishes while approval is awaited is gated afresh, up to 10 times.
    for (let pass = 1; ; pass++) {
      const at = (name: string) => {
        const named = pass === 1 ? name : `${name}:moved:${pass}`

        return round === 1 ? named : `${named}:${round}`
      }

      let read = yield* pipelineStatus(at('gate'), { changeRequestId })

      // Read again after each pipeline Event, on whichever head is newest, so the gate judges what the forge says now.
      for (let look = 1; look <= 10 && (read.status === 'running' || read.status === 'none'); look++) {
        const again = (name: string) => at(look === 1 ? name : `${name}:${look}`)

        yield* pipelineMoved(again('gate:pipeline'), changeRequestId, read)
        read = yield* pipelineStatus(again('gate:after'), { changeRequestId })
      }

      if (read.status !== 'success') {
        const failing = read.jobs.filter(job => job.status === 'failed').map(job => job.name)

        return {
          status: 'gate_failed',
          reason: `The pipeline at ${read.head} is ${read.status}${failing.length === 0 ? '' : `: ${failing.join(', ')}`}`,
          revision: read.head
        } satisfies Output
      }

      const approved = yield* waitFor(at('approved'), {
        event: 'change_request.approval',
        // An approval of an earlier commit does not approve the one whose pipeline passed.
        filter: { changeRequestId, approved: true, head: read.head },
        timeout: '7 days',
        or:
          read.readAt === undefined
            ? []
            : [{ event: 'change_request.pipeline', filter: { changeRequestId }, since: read.readAt }]
      })

      if (approved.type !== 'change_request.approval') {
        if (pass >= 10)
          return {
            status: 'not_mergeable',
            reason: `ChangeRequest ${changeRequestId} kept moving while it awaited approval`
          } satisfies Output

        continue
      }

      const mergeable = yield* waitFor(at('mergeable'), {
        event: 'change_request.mergeable',
        filter: { changeRequestId },
        timeout: '1 hour'
      })

      if (mergeable.payload.mergeable === false)
        return {
          status: 'not_mergeable',
          reason: `ChangeRequest ${changeRequestId} does not merge cleanly; bring it up to date first`
        } satisfies Output

      const review = approvalRef(approved)

      return { passed: read.head, ...(review === undefined ? undefined : { review }) }
    }
  }).pipe(
    Effect.catchTags({
      WaitTimedOut: timedOut =>
        Effect.succeed({
          status: 'not_mergeable',
          reason: `Nothing happened on ChangeRequest ${changeRequestId} while waiting for ${timedOut.event}`
        } satisfies Output),
      ChangeRequestClosed: closed =>
        Effect.succeed({
          status: 'not_mergeable',
          reason: `ChangeRequest ${changeRequestId} was ${closed.merged ? 'merged' : 'closed'} before Kitman released it`
        } satisfies Output)
    })
  )

const recovery = (previous: string | undefined) =>
  previous === undefined
    ? (['Retry the deploy', 'Leave it'] as const)
    : (['Retry the deploy', `Roll back to ${previous}`, 'Leave it'] as const)

/**
 * Proves the release before anyone is asked: the approved checks pass on the revision to tag, or a release
 * ChangeRequest is green, approved and mergeable. A failed check runs once more in a fresh checkout; one that passes
 * there is recorded as an environment failure. It then asks once, with no default, whether to release the drafted
 * notes, which can be edited in place. On approval it merges the ChangeRequest when there is one, holds the deploy
 * target so two Releases never tag or deploy over each other, taking it over from a Release that failed holding it,
 * and picks the version again under it: a revision an existing tag already contains ends as nothing to release. It
 * then tags and publishes once (its own release of the tag at the same revision counts as done; one at another is
 * never moved) and waits for the deploy. A release candidate the repository's deploy script only publishes ends
 * published, not deployed, and is never rolled back for it. A failed or late deploy asks whether
 * to retry (it runs the tag's failed pipeline again and waits), roll back to the previous tag (it runs that
 * tag's pipeline again in full and waits for its deploy), or leave it, which it does by default.
 *
 * Under a Milestone or Project release trigger, it releases only when that Milestone's or Project's completion starts
 * it, with the Project's version and the Tasks it ships, which it records; without a version it stops rather than
 * choose one. A Milestone's release candidate is numbered under the deploy target, after the latest one the repository
 * has, and gives way to the next when the forge finds it taken; the version itself is never moved. Either is released
 * even at a revision another tag contains. A Run whose `releaseTrigger` is `merge` releases anyway. A Team can turn on
 * starting it on each head of a ChangeRequest delivering a Task that is approved and passed its pipeline while no Run
 * works the ChangeRequest; it releases that only under a `merge` trigger.
 */
export default defineLoop({
  id: 'release',
  version: '2.4.0',
  title: 'Release',
  input: Input,
  output: Output,
  agents: { releaser: 'releaser' },
  checkout: 'read',
  // Kitman records release.due per repository when a Milestone or Project closes under that trigger.
  when: [
    {
      event: 'release.due',
      input: {
        version: 'version',
        candidate: 'candidate',
        releaseScope: 'releaseScope',
        releaseWhen: 'releaseWhen',
        repoBindingId: 'repoBindingId'
      }
    },
    {
      event: 'change_request.ready',
      filter: { busy: false },
      input: { changeRequestId: 'changeRequestId', taskId: 'taskId' },
      optIn: true,
      description:
        'Releases a ChangeRequest delivering a Task once it is approved and green and no Run works it, only under a merge release trigger; under a Milestone or Project trigger each such Run ends not_due.'
    }
  ],
  capabilities: [
    'agent_work',
    'ask',
    'verify',
    'claim',
    'publish_release',
    'read_change_request',
    'merge_change_request'
  ],
  run: input =>
    Effect.gen(function* () {
      const when = input.releaseWhen

      // A Milestone's or Project's completion starts the Release it waits for; a merge does not, unless this Run says so.
      if (when !== undefined && when.trigger !== 'merge' && input.releaseScope === undefined)
        return {
          status: 'not_due',
          reason: `Release runs when ${triggerWords[when.trigger]}, as ${layerWords[when.layer]} says; this Run did not override that`
        } satisfies Output

      const epic = epicOf(input)

      // Under epic delivery a sub-task's work reaches the default branch only with its epic's ChangeRequest.
      if (epic !== undefined && !epic.done)
        return {
          status: 'not_due',
          reason: `Its Task lands on ${epic.branch}, as ${deliveryLayerWords[input.deliversTo?.layer ?? 'workspace']} says; Release runs once epic ${epic.key} merges into ${epic.defaultBranch}`
        } satisfies Output

      if (input.releaseScope !== undefined && input.tag === undefined && input.version === undefined)
        return {
          status: 'no_version',
          reason:
            'Kitman cut no version for this Milestone or Project: its Project’s name does not start with a full semver version, such as 0.11.0. Release it with a tag.',
          shipped: shippedScope(input.releaseScope)
        } satisfies Output

      const changeRequestId = input.changeRequestId
      // The commit the gate proved, and the one tagged or merged: never the branch head read again later.
      let gated: string
      let review = input.review

      if (changeRequestId === undefined) {
        // A failure an earlier Release recorded at this tree may be its checkout's, so it is run again.
        const gate = yield* verify('gate', {
          ...(input.revision === undefined ? undefined : { revision: input.revision }),
          rerunFailed: true
        })

        if (!gate.passed) {
          const failed = gate.checks.filter(check => check.status !== 'passed' && !check.preExisting)

          // Once more in a fresh checkout of the same commit: a check that passes there failed on its environment.
          const retry = yield* verify('gate:retry', {
            revision: gate.revision,
            ...(failed.length === 0 ? undefined : { checks: failed.map(check => check.name) }),
            rerunFailed: true
          })

          const environmental = failed.filter(check =>
            retry.checks.some(again => again.name === check.name && again.status === 'passed')
          )

          const names = environmental.map(check => check.name).join(', ')

          if (environmental.length > 0)
            yield* artifact('environment-failure', {
              kind: 'gate_environment_failure',
              title: `${names} failed on the gate's checkout at ${gate.revision}`,
              text: `These checks failed at ${gate.revision} and passed in a fresh checkout of it, so the first checkout's environment failed them, not the code: ${names}.`,
              data: {
                revision: gate.revision,
                checks: environmental.map(check => ({
                  name: check.name,
                  failedEvidenceId: check.evidenceId,
                  ...(check.outputTail === undefined ? undefined : { outputTail: check.outputTail })
                }))
              }
            })

          // A retry passes only when its checks passed: one failing again may read as pre-existing against a moved target.
          const failing = retry.checks.filter(check => check.status !== 'passed').map(check => check.name)

          if (!retry.passed || retry.checks.length === 0 || failing.length > 0) {
            return {
              status: 'gate_failed',
              reason: `The checks fail at ${retry.revision}, and again in a fresh checkout: ${(failing.length > 0 ? failing : failed.map(check => check.name)).join(', ')}`,
              revision: retry.revision
            } satisfies Output
          }
        }

        gated = gate.revision
      } else {
        const ready = yield* readyToMerge(changeRequestId)

        if (!('passed' in ready)) return ready
        gated = ready.passed
        review = ready.review
      }

      const cut: Cut | undefined =
        input.tag === undefined && input.version !== undefined
          ? { version: input.version, candidate: input.candidate === true }
          : undefined

      /** The tag to cut: a given one, a Project's version, or a candidate of it the releaser numbered, else `fallback`. */
      const tagOf = (proposed: string, fallback: string) => {
        if (cut === undefined) return input.tag ?? proposed

        if (!cut.candidate) return cut.version

        return candidateNumber(proposed, cut.version) === undefined ? fallback : proposed
      }

      let drafted = yield* agentWork('draft-notes', {
        agent: 'releaser',
        prompt: draftPrompt(input.tag, cut, changeRequestId, input.releaseScope),
        output: Drafted
      })

      let tag = tagOf(drafted.tag, cut === undefined ? drafted.tag : `${cut.version}-rc.1`)

      const recordNotes = (step: string) =>
        artifact(step, {
          kind: 'release_notes',
          title: drafted.title,
          text: drafted.notes,
          data: {
            tag,
            changeRequests: drafted.changeRequests,
            ...(input.releaseScope === undefined ? undefined : { shipped: shippedScope(input.releaseScope) })
          }
        })

      // The question has no default: a release goes out only when someone says so.
      for (let round = 1; ; round++) {
        const answer = yield* ask(round === 1 ? 'approve' : `approve:${round}`, {
          prompt: `Release ${cut?.candidate === true ? `${tag}, or the next release candidate of ${cut.version} still free when it is tagged,` : tag} with these notes?\n\n${drafted.notes}`,
          options: [
            { value: 'Approve', description: 'Tags, publishes and deploys it.' },
            { value: 'Edit notes', description: 'Say what to change; the notes are redrafted.' },
            { value: 'Reject', description: 'Keeps the draft and releases nothing.' }
          ] satisfies { readonly value: (typeof approval)[number]; readonly description: string }[],
          recommended: 'Approve',
          recommendationReason:
            'The release is proved: its checks pass, or its ChangeRequest is green, approved and mergeable.',
          default: null,
          // A full-auto Team has handed releasing a proved change to Kitman.
          auto: 'Approve',
          evidence: { ...(review === undefined ? undefined : { review }), head: gated }
        })

        if (answer === 'Approve') break

        if (answer === 'Reject') {
          const why = yield* ask('reject-why', {
            prompt: `Why not release ${tag}? The draft is kept.`,
            freeText: true,
            informationOnly: true,
            recommendationReason: 'Only you know why you rejected it.',
            default: 'No reason given',
            timeout: '1 day'
          })

          const kept = yield* recordNotes('notes')

          return { status: 'rejected', reason: why, tag, notesArtifactId: kept.artifactId } satisfies Output
        }

        const edit = yield* ask(`edit:${round}`, {
          prompt: 'What should change in the notes?',
          freeText: true,
          informationOnly: true,
          recommendationReason: 'You chose to edit them, so only you know what should change.',
          default: '',
          timeout: '1 day'
        })

        if (edit.trim() === '') continue

        drafted = yield* agentWork(`redraft:${round}`, {
          agent: 'releaser',
          prompt: redraftPrompt(drafted, edit),
          output: Drafted
        })
      }

      let notes = yield* recordNotes('notes')

      let revision = gated

      if (changeRequestId !== undefined) {
        // A head pushed while waiting for approval has passed nothing: it goes through the gate before it merges.
        for (let round = 1; ; round++) {
          const merged = yield* mergeChangeRequest(round === 1 ? 'merge' : `merge:${round}`, {
            changeRequestId,
            head: gated
          })

          if (merged.status === 'conflict')
            return {
              status: 'not_mergeable',
              reason: `ChangeRequest ${changeRequestId} no longer merges cleanly`,
              tag,
              notesArtifactId: notes.artifactId
            } satisfies Output

          if (merged.status === 'merged') {
            revision = merged.revision
            break
          }

          if (round >= 3)
            return {
              status: 'not_mergeable',
              reason: `ChangeRequest ${changeRequestId} kept moving while it was gated; it is at ${merged.head}`,
              tag,
              notesArtifactId: notes.artifactId
            } satisfies Output

          const ready = yield* readyToMerge(changeRequestId, round + 1)

          if (!('passed' in ready)) return { ...ready, tag, notesArtifactId: notes.artifactId }
          gated = ready.passed
          review = ready.review

          // The release was approved at an earlier head, so this one is approved on its own approval and gate.
          const again = yield* ask(`approve:merge:${round + 1}`, {
            prompt: `ChangeRequest ${changeRequestId} moved to ${gated} after ${tag} was approved; its pipeline passed and it is approved again. Release ${tag} from it?`,
            options: [
              { value: 'Approve', description: 'Merges this head, then tags, publishes and deploys it.' },
              { value: 'Reject', description: 'Keeps the draft and releases nothing.' }
            ],
            recommended: 'Approve',
            recommendationReason: 'This head is green, approved and mergeable, like the one you approved.',
            default: null,
            auto: 'Approve',
            evidence: { ...(review === undefined ? undefined : { review }), head: gated }
          })

          if (again !== 'Approve')
            return {
              status: 'rejected',
              reason: `Not released from ${gated}, the head ChangeRequest ${changeRequestId} moved to`,
              tag,
              notesArtifactId: notes.artifactId
            } satisfies Output
        }
      }

      const deployEvent = input.deployEvent ?? 'deploy'

      // Held until the Run completes, so the next Release deploys after this one is settled. One a failed Release kept
      // is taken over, since a Release always deploys what is newest.
      yield* claim('deploy-target', { resource: `deploy:${input.deployTarget ?? deployEvent}`, takeOverOwnLoop: true })

      const { releasedIn, ...picked } = yield* agentWork('pick-version', {
        agent: 'releaser',
        prompt: pickPrompt({ ...drafted, tag }, revision, input.tag, cut),
        output: Picked
      })

      const alreadyReleased = (released: string, reason: string) =>
        ({
          status: 'nothing_to_release',
          reason,
          tag: released,
          notesArtifactId: notes.artifactId,
          revision
        }) satisfies Output

      if (cut === undefined && releasedIn !== undefined)
        return alreadyReleased(releasedIn, `${revision} is already released in ${releasedIn}`)

      const pickedTag = tagOf(picked.tag, tag)

      const repicked =
        cut === undefined
          ? picked
          : {
              ...picked,
              title: renameTag(picked.title, tag, pickedTag),
              notes: renameTag(picked.notes, tag, pickedTag)
            }

      const changed = pickedTag !== tag || repicked.notes !== drafted.notes || repicked.title !== drafted.title

      drafted = repicked
      tag = pickedTag

      if (changed) notes = yield* recordNotes('notes:picked')

      const publish = (step: string) =>
        release(step, { tag, revision, title: drafted.title, notes: drafted.notes }).pipe(
          Effect.catchTag('StepFailed', failed =>
            isTagElsewhere(failed) || isReleasedByOther(failed) ? Effect.succeed(failed) : Effect.fail(failed)
          )
        )

      const approved = { tag, title: drafted.title, notes: drafted.notes }

      let released = yield* publish('tag')

      if (released instanceof StepFailed && cut === undefined && isReleasedByOther(released))
        return alreadyReleased(tag, `${tag} is already released at ${revision} by another Run`)

      // A tag is never moved, so a release candidate already tagged gives way to the next; a version has no next.
      for (let round = 2; released instanceof StepFailed; round++) {
        if (cut?.candidate !== true || round > 20) return yield* released

        tag = `${cut.version}-rc.${(candidateNumber(tag, cut.version) ?? 0) + 1}`
        // Only the tag changes from what was approved, so nothing is published unreviewed.
        drafted = {
          ...drafted,
          title: renameTag(approved.title, approved.tag, tag),
          notes: renameTag(approved.notes, approved.tag, tag)
        }
        notes = yield* recordNotes(`notes:${round}`)
        released = yield* publish(`tag:${round}`)
      }

      const deployed = (step: string, deployTag: string) =>
        waitFor(step, {
          event: deployEvent,
          filter: { tag: deployTag },
          timeout: `${input.deployTimeoutMinutes ?? 60} minutes`
        }).pipe(
          Effect.map(deploy =>
            deploy.payload.status === 'failed' ? ('deploy_failed' as const) : ('deployed' as const)
          ),
          Effect.catchTag('WaitTimedOut', () => Effect.succeed('timed_out' as const))
        )

      const settled = { tag, notesArtifactId: notes.artifactId, revision: released.revision, url: released.url }

      // The repository deploys itself from the Runner when it has a deploy script, which rolls back on its own.
      const ran = yield* runDeploy('run-deploy', { tag, previousTag: drafted.previousTag })

      if (ran.status !== 'none') {
        const status = ran.status === 'failed' ? 'deploy_failed' : ran.status

        const outcome = {
          deployed: 'deployed',
          published: 'published, not deployed',
          rolled_back: 'rolled back',
          deploy_failed: 'failed to deploy',
          rollback_failed: 'failed to deploy, and the rollback failed too'
        }[status]

        yield* artifact('report', {
          kind: 'release_report',
          title: `${tag} ${outcome}`,
          text: `${tag} at ${released.revision}: ${ran.detail}. ${released.url}`,
          data: { tag, status, revision: released.revision, url: released.url, detail: ran.detail }
        })

        return { status, reason: ran.detail, ...settled } satisfies Output
      }

      let status = yield* deployed('deploy', tag)

      for (let round = 1; status !== 'deployed'; round++) {
        const options = recovery(drafted.previousTag)

        const answer = yield* ask(`recover:${round}`, {
          prompt: `${tag} ${status === 'timed_out' ? 'did not report a deploy in time' : 'failed to deploy'}. What now?`,
          options,
          recommended: 'Retry the deploy',
          recommendationReason:
            'A failed or late deploy is often passing, and a retry runs only the failed jobs of the same tag.',
          // Waits for a person, so Leave it is always their choice.
          default: null
        })

        if (answer === 'Leave it')
          return {
            status,
            reason: `${tag} at ${released.revision} was left undeployed`,
            leftUndeployed: true,
            ...settled
          } satisfies Output

        if (answer === 'Retry the deploy') {
          yield* rerunPipeline(`deploy:rerun-${round}`, { ref: tag })
          status = yield* deployed(`deploy:retry-${round}`, tag)
          continue
        }

        const previous = drafted.previousTag ?? tag

        yield* rerunPipeline(`deploy:redeploy-${round}`, { ref: previous, all: true })
        const back = yield* deployed(`deploy:rollback-${round}`, previous)

        if (back === 'deployed')
          return { status: 'rolled_back', reason: `Rolled back to ${previous}`, ...settled } satisfies Output
        status = back
      }

      yield* artifact('report', {
        kind: 'release_report',
        title: `${tag} deployed`,
        text: `${tag} at ${released.revision} deployed. ${released.url}`,
        data: { tag, status, revision: released.revision, url: released.url }
      })

      return { status: 'deployed', reason: `${tag} deployed`, ...settled } satisfies Output
    }).pipe(
      Effect.map((output): Output => ({
        ...output,
        ...(input.releaseWhen === undefined ? undefined : { releaseWhen: input.releaseWhen }),
        ...(input.deliversTo === undefined ? undefined : { deliversTo: input.deliversTo }),
        ...(input.releaseScope === undefined ? undefined : { shipped: shippedScope(input.releaseScope) })
      }))
    )
})
