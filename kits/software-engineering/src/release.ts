import {
  agent,
  Answer,
  artifact,
  ask,
  auto,
  Bump,
  BumpPolicy,
  bumpPolicy,
  BumpPolicyName,
  call,
  type CalledLoop,
  CalverFormat,
  chain,
  ChangeRequestResult,
  claim,
  command,
  compare,
  ComparedChange,
  type ComparedSide,
  type Comparison,
  defineLoop,
  deployTarget,
  DeployTargetName,
  type DeployTargetResult,
  failedInBoth,
  letGo,
  listedTests,
  prepareCommandRelease,
  recordRelease,
  release,
  releaseCommandName,
  type ReleaseCommandSpec,
  type ReleaseChange,
  type ReleaseTask,
  ReleaseRoleInput,
  ReleaseRoleOutput,
  ReleaseRoleStatus,
  ReleaseScope,
  ReleaseTrigger,
  releasesOn,
  ResolvedReleaseTrigger,
  ResolvedDeliveryTarget,
  type RunContext,
  runContext,
  semverTags,
  ShippedScope,
  shippedScope,
  step,
  StepFailed,
  type LoopEvent,
  type EvidenceCheck,
  type VerifyResult,
  verify,
  verifyCommandRelease,
  type VersionRequest,
  VersionScheme,
  versionScheme,
  VersionSchemeName,
  notRetiredSchemeName,
  retiredSchemeReason,
  type Versions
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { DurableClock } from 'effect/workflow'
import { clipDecisionText, decisionTable, optionIdSegment } from './decision-table'
import { DeliveryFields, deliveryLayerWords, epicOf } from './delivery'
import { deriveGrantDeployPlan } from './delivery-grant-plan'
import { isGrantRefusal } from './delivery-grant-refusal'
import deployLoop, { defaultTarget, type DeployOutput } from './deploy'
import landLoop, { LandInput, LandOutput } from './land'

const releaser = agent('releaser')

/** An id a full-auto answer's evidence can carry: Kitman refuses an empty one or one over 240 characters. */
const ApprovalRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

/** What identifies a `change_request.approval` Event's approval: a Kitman review's id, else the forge approval's `approvalId`. */
export const approvalRef = (event: LoopEvent | undefined) =>
  [event?.payload.reviewId, event?.payload.approvalId].find(Schema.is(ApprovalRef))

/** A Version Scheme's or Bump Policy's name: a shipped one, or one a Kit provides as a Layer. */
const SchemeName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._-]{1,60}$/u))

/** What a Release stopped after its notes cut and drafted, which a second Run goes on from `approve` with. */
export const ReleaseDraft = Schema.Struct({
  tag: Schema.String,
  revision: Schema.String.annotate({ description: 'The revision the gate proved.' }),
  previousTag: Schema.NullOr(Schema.String),
  bump: Schema.optionalKey(Bump),
  changeRequests: Schema.Array(ComparedChange),
  unlinked: Schema.Int,
  truncated: Schema.optionalKey(Schema.Boolean),
  title: Schema.String,
  notes: Schema.String,
  lands: Schema.optionalKey(Schema.Struct({ source: Schema.String, target: Schema.String })).annotate({
    description: 'The branch an approval lands, and where, before the merge is tagged.'
  })
})

export type ReleaseDraft = typeof ReleaseDraft.Type

const Input = Schema.Struct({
  stopAfter: Schema.optional(Schema.Literal('notes')).annotate({
    description:
      'Runs `gate`, `cut` and `notes` and ends `drafted`, returning the tag, the revision and the notes as `drafted`, asking nothing and landing or tagging nothing.'
  }),
  drafted: Schema.optional(ReleaseDraft).annotate({
    description:
      'What a Release with `stopAfter` returned: this Run proves its revision with `gate` again and goes on from `approve` with it, running no cut or notes of its own.'
  }),
  approvedByCaller: Schema.optional(Schema.Boolean).annotate({
    description:
      'Set by a Loop that calls this one with `drafted` after its own Question approved it, as release-set: `approve` asks nothing. A Run no Run started asks anyway.'
  }),
  tag: Schema.optional(Schema.String).annotate({
    description: 'The tag to release; the Version Scheme gives one when left out.'
  }),
  revision: Schema.optional(Schema.String).annotate({
    description: "The revision to tag; the Run's base branch head when left out."
  }),
  branch: Schema.optional(Schema.String).annotate({
    description: "The branch to gate and tag, which the Run starts from; the repository's default branch when left out."
  }),
  review: Schema.optional(ApprovalRef).annotate({
    description: 'The approval of the change being released, recorded with a full-auto approval of the release.'
  }),
  land: Schema.optional(Schema.Union([Schema.Boolean, Schema.String])).annotate({
    description:
      "Delivers the Run's base branch with the Land Loop after approval and tags the merge: `true` into the branch it delivers into, or the branch named."
  }),
  deliversInto: Schema.optional(Schema.String).annotate({
    description: "Set by Kitman: the branch the Run's `branch` delivers into, when it is a Milestone's or a Mission's."
  }),
  taskId: Schema.optional(Schema.String).annotate({
    description: "The Task it delivers, whose Mission's release trigger the Run uses."
  }),
  readyHead: Schema.optional(Schema.String).annotate({
    description: 'The head `change_request.ready` found approved and green, when that Event started the Run.'
  }),
  deploy: Schema.optional(Schema.Boolean).annotate({
    description:
      'Deploys the release with the Deploy Loop as a Child Run; `false` ends it published, holding no deploy claim.'
  }),
  deployTarget: Schema.optional(DeployTargetName).annotate({
    description:
      'The Deploy Target the release deploys to, `production` when left out, or as far as the delivery grant reaches when only that allows the deploy; one Release deploys to it at a time. The targets a promotion passes on the way are held only while each deploys.'
  }),
  deployPromote: Schema.optional(Schema.Boolean).annotate({
    description:
      "Promotes the release through the repository's Deploy Targets in their order up to `deployTarget`, as the Deploy Loop's `promote` does, instead of deploying to `deployTarget` alone."
  }),
  deployEvent: Schema.optional(Schema.String).annotate({
    description:
      'The Event type the deploy reports; `deploy` when left out. Its payload names the `tag` and a `status`.'
  }),
  deployTimeoutMinutes: Schema.optional(Schema.Int).annotate({
    description: 'How long to wait for the deploy; 60 when left out.'
  }),
  repoBindingId: Schema.optional(Schema.String).annotate({
    description: "The repository to release; the Run's Task's, else its Team's default, when left out."
  }),
  releaseTrigger: Schema.optional(ReleaseTrigger).annotate({
    description:
      "This Run's own release trigger, over its Mission's, Team's and Workspace's; `merge` releases now, as for a hotfix."
  }),
  continues: ReleaseRoleInput.fields.continues.annotate({
    description:
      'A Release whose Run published `tag` at `revision` and failed after it: this Run deploys that tag, and gates, cuts and publishes nothing. Release now sets it from the Release Kitman recorded.'
  }),
  releaseScope: ReleaseRoleInput.fields.releaseScope.annotate({
    description: 'The Milestone or Mission whose completion started this Release, and the Tasks it ships.'
  }),
  closesMission: Schema.optional(Schema.Boolean).annotate({
    description:
      "Whether the release.due that started it closes its Mission; a Milestone's that does not is a release candidate under `mission-version`."
  }),
  candidate: ReleaseRoleInput.fields.candidate.annotate({
    description:
      "Without `closesMission`, whether it cuts a release candidate of the Mission's planned version under `mission-version`; `false` cuts the planned version. A Milestone's scope is a candidate when left out."
  }),
  reopened: Schema.optional(Schema.Boolean).annotate({
    description:
      "Whether a revert reopened what closed after its Mission's close was released; `mission-version` then gives the next free patch."
  }),
  scheme: Schema.optional(SchemeName.check(notRetiredSchemeName)).annotate({
    description:
      "The Version Scheme by name: `auto` (the Mission's planned version when it has one, else semver from tags), `semver-tags`, `mission-version` (the Mission's planned version), `calver`, or one a Kit provides as a Layer; `auto` when left out. Semver from tags stands behind any that gives no version."
  }),
  bumpPolicy: Schema.optional(SchemeName).annotate({
    description:
      'The Bump Policy by name: `outcome`, `conventional-commits`, `labels`, `fixed`, or one a Kit provides as a Layer; `outcome` when left out.'
  }),
  bump: Schema.optional(Bump).annotate({
    description: 'How far the version moves, over what the Bump Policy says.'
  }),
  prerelease: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9A-Za-z-]{1,40}$/u))).annotate({
    description: 'Makes the version a prerelease with this identifier, such as `rc`, `beta` or `next`.'
  }),
  prefix: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9._/-]{1,60}$/u))).annotate({
    description:
      'Counts only tags with this prefix, such as `web-v`, and tags with it; the one earlier tags use when left out.'
  }),
  calverFormat: Schema.optional(CalverFormat).annotate({
    description: "The `calver` scheme's format; `YYYY.MM.MICRO` when left out."
  }),
  bumpLabels: Schema.optional(
    Schema.Struct({
      major: Schema.optionalKey(Schema.String),
      minor: Schema.optionalKey(Schema.String),
      patch: Schema.optionalKey(Schema.String)
    })
  ).annotate({ description: "The `labels` policy's label for each bump." }),
  fixedBump: Schema.optional(Bump).annotate({
    description: "The `fixed` policy's bump; `patch` when left out."
  }),
  ...DeliveryFields
})

type Input = typeof Input.Type

/** What the releaser writes: everything else in the release Kitman reads from the repository. */
const Notes = Schema.Struct({ title: Schema.String, notes: Schema.String })

type Notes = typeof Notes.Type

const Output = Schema.Struct({
  ...ReleaseRoleOutput.fields,
  status: ReleaseRoleStatus.annotate({
    description:
      'How the Release ended, such as deployed, published, gate_failed, services_not_started, deploy_not_ready or not_due.'
  }),
  reason: Schema.String.annotate({ description: 'Why it stopped, or what happened, in a line.' }),
  tag: Schema.optional(Schema.String).annotate({ description: 'The tag it released, when it got that far.' }),
  drafted: Schema.optional(ReleaseDraft).annotate({
    description: 'With `stopAfter`, what a second Run given it as Input goes on from `approve` with.'
  }),
  notesArtifactId: Schema.optional(Schema.String).annotate({ description: 'The Artifact holding the release notes.' }),
  changeRequests: Schema.optional(Schema.Array(ComparedChange)).annotate({
    description: 'The ChangeRequests merged since the previous version, with their Tasks, as `compare` read them.'
  }),
  leftUndeployed: Schema.optional(Schema.Boolean).annotate({
    description: 'A person chose Leave it in the recover Question.'
  }),
  revision: Schema.optional(Schema.String).annotate({ description: 'The revision it tagged.' }),
  landed: Schema.optional(ChangeRequestResult).annotate({
    description: 'The ChangeRequest that delivered the branch, with `land`; started again, the Release continues on it.'
  }),
  squashed: Schema.optional(Schema.Boolean).annotate({
    description: 'The forge squashed the landed branch, so the tags on it are not ancestors of the new tag.'
  }),
  url: Schema.optional(Schema.String).annotate({ description: 'The published release, when the forge gave one.' }),
  releaseWhen: Schema.optional(ResolvedReleaseTrigger).annotate({
    description: 'The release trigger the Run used and the layer it came from.'
  }),
  deliversTo: Schema.optional(ResolvedDeliveryTarget).annotate({
    description: "Where the Run's delivery lands and the layer it came from."
  }),
  shipped: Schema.optional(ShippedScope).annotate({
    description: 'The Milestone or Mission that triggered it, and the Tasks it shipped.'
  })
})

type Output = typeof Output.Type

const triggerWords = {
  milestone: 'a Milestone is done',
  mission: 'its Mission is done'
} as const

const layerWords = {
  run: 'this Run',
  mission: 'its Mission',
  team: 'its Team',
  workspace: 'the Workspace'
} as const

const scopeLine = (scope: ReleaseScope) =>
  scope.kind === 'milestone'
    ? `${scope.milestoneName === undefined ? 'a Milestone' : `Milestone ${scope.milestoneName}`} of ${scope.missionName ?? 'its Mission'}`
    : scope.missionName === undefined
      ? 'its Mission'
      : `Mission ${scope.missionName}`

const scopePrompt = (scope: ReleaseScope | undefined) =>
  scope === undefined
    ? []
    : [
        `This release ships ${scopeLine(scope)}, now that its Tasks are done:`,
        scope.tasks.map(task => `- ${task.key} ${task.title}`).join('\n')
      ]

/** The revision the gate proved, which is tagged unless the Release lands it first. */
export class Gated extends Schema.TaggedClass<Gated>()('Gated', { revision: Schema.String }) {}

export class GateFailed extends Schema.TaggedError<GateFailed>()('GateFailed', {
  reason: Schema.String,
  revision: Schema.String
}) {}

/** No Runner started the services the checks need in any try, so the gate proved nothing about the code. */
export class ServicesNotStarted extends Schema.TaggedError<ServicesNotStarted>()('ServicesNotStarted', {
  reason: Schema.String,
  /** Left out when the gate was given none and no verify got as far as resolving it. */
  revision: Schema.optionalKey(Schema.String)
}) {}

/** The version a Release cuts at a revision and what it holds since the previous one, read from the repository. */
export class Cut extends Schema.TaggedClass<Cut>()('Cut', {
  tag: Schema.String,
  /** The tag before it, null when none does. */
  previousTag: Schema.NullOr(Schema.String),
  /** The bump the tag is of; left out for a `tag` the Input gave. */
  bump: Schema.optionalKey(Bump),
  /** What merged since the previous tag, as `compare` read it; none when there is no previous tag. */
  changeRequests: Schema.Array(ComparedChange),
  /** Commits since the previous tag that no ChangeRequest merged as. */
  unlinked: Schema.Int,
  truncated: Schema.optionalKey(Schema.Boolean)
}) {}

/** Nothing merged since the previous version, or a later version already holds the revision. */
export class NothingToRelease extends Schema.TaggedError<NothingToRelease>()('NothingToRelease', {
  reason: Schema.String,
  /** The tag that already releases the revision. */
  tag: Schema.optionalKey(Schema.String),
  /** The commit `tag` points at, when that tag holds the revision. */
  taggedAt: Schema.optionalKey(Schema.String)
}) {}

/** The bump's version is tagged where the revision does not reach it. */
export class VersionTaken extends Schema.TaggedError<VersionTaken>()('VersionTaken', { reason: Schema.String }) {}

/** What the releaser wrote. */
export class Drafted extends Schema.TaggedClass<Drafted>()('Drafted', {
  title: Schema.String,
  notes: Schema.String
}) {}

export class Approved extends Schema.TaggedClass<Approved>()('Approved', {}) {}

/** A person asked for these changes to the notes, which `notes` redrafts from. */
export class Edit extends Schema.TaggedClass<Edit>()('Edit', { edit: Schema.String }) {}

export class Rejected extends Schema.TaggedError<Rejected>()('Rejected', { reason: Schema.String }) {}

/** A tag already on the repository, which `adopt` recorded as the Release. */
export class Adopted extends Schema.TaggedClass<Adopted>()('Adopted', {
  tag: Schema.String,
  revision: Schema.String,
  url: Schema.optionalKey(Schema.String)
}) {}

/** The Land Loop merged the branch at `revision`. */
export class Landed extends Schema.TaggedClass<Landed>()('Landed', {
  revision: Schema.String,
  changeRequest: Schema.optionalKey(ChangeRequestResult),
  /** The merge does not reach the head that was gated, as when the forge squashed it. */
  squashed: Schema.optionalKey(Schema.Literal(true))
}) {}

/** The branches do not differ: `revision` is the head of the branch landed on. */
export class NothingToLand extends Schema.TaggedClass<NothingToLand>()('NothingToLand', {
  revision: Schema.String
}) {}

export class NotLanded extends Schema.TaggedError<NotLanded>()('NotLanded', {
  reason: Schema.String,
  changeRequest: Schema.optionalKey(ChangeRequestResult)
}) {}

/** No online Runner that may take the deploy has an unusable SSH agent that the deploy needs. */
export class DeployReady extends Schema.TaggedClass<DeployReady>()('DeployReady', {}) {}

export class DeployNotReady extends Schema.TaggedError<DeployNotReady>()('DeployNotReady', { reason: Schema.String }) {}

export class Published extends Schema.TaggedClass<Published>()('Published', {
  tag: Schema.String,
  revision: Schema.String,
  url: Schema.String
}) {}

/** The forge found the tag at another revision (`elsewhere`), or released by another Run at this one. */
export class TagTaken extends Schema.TaggedError<TagTaken>()('TagTaken', {
  tag: Schema.String,
  reason: Schema.String,
  releasedByOther: Schema.Boolean
}) {}

/** The Deploy Loop deployed the tag, or published a release candidate it does not deploy. */
export class Deployed extends Schema.TaggedClass<Deployed>()('Deployed', {
  status: Schema.Literals(['deployed', 'published']),
  reason: Schema.String
}) {}

/** The Deploy Loop's guard held the deploy. */
export class NotDeployed extends Schema.TaggedError<NotDeployed>()('NotDeployed', { reason: Schema.String }) {}

export class DeployFailed extends Schema.TaggedError<DeployFailed>()('DeployFailed', {
  status: Schema.Literals(['rolled_back', 'deploy_failed', 'rollback_failed', 'export_failed', 'timed_out']),
  reason: Schema.String,
  leftUndeployed: Schema.optionalKey(Schema.Literal(true))
}) {}

const changeLine = (change: ComparedChange) => {
  const tasks = change.tasks.map(
    task => `${task.key} ${task.title}${task.outcome === undefined ? '' : ` (${task.outcome})`}`
  )

  return `- ${change.number} ${change.title} (${change.url}): ${tasks.length === 0 ? 'no Task' : tasks.join('; ')}`
}

const contentsPrompt = (cut: Cut, revision: string) => {
  if (cut.previousTag === null)
    return [
      `There is no earlier release tag, so this is the first release: draft its notes from the repository’s history (\`git log ${revision}\`).`
    ]

  return [
    cut.changeRequests.length === 0
      ? `No ChangeRequest has merged since ${cut.previousTag}.`
      : `These ChangeRequests merged since ${cut.previousTag}, each with the Tasks it delivers and their Outcome:\n${cut.changeRequests.map(changeLine).join('\n')}`,
    ...(cut.truncated === true ? ['The list stops short: read the rest with `git log`.'] : []),
    ...(cut.unlinked === 0
      ? []
      : [
          `${cut.unlinked} commits since ${cut.previousTag} merged with no ChangeRequest: read them with \`git log ${cut.previousTag}..${revision}\`.`
        ])
  ]
}

const notesPrompt = (cut: Cut, revision: string, scope: ReleaseScope | undefined) =>
  [
    `Write the release notes for ${cut.tag}.`,
    `It tags ${revision}. Your checkout may be at another commit, so read history up to ${revision}, not HEAD, fetching it first if your checkout lacks it.`,
    ...contentsPrompt(cut, revision),
    ...scopePrompt(scope),
    'Group them by what a user of the software notices, and name each ChangeRequest you cover. Give a title and the notes: Kitman reads the version and the ChangeRequests from the repository itself.'
  ].join('\n\n')

const regexSpecial = /[.*+?^$()|[\]{}\\]/g

const escaped = (text: string) => text.replaceAll(regexSpecial, '\\$&')

/** `text` naming `tag` where it named `taken` as a whole tag: `v1.3.3` is not read inside `v1.3.3-rc.1`, nor `-rc.1` in `-rc.10`. */
const renameTag = (text: string, taken: string, tag: string) =>
  taken === tag ? text : text.replaceAll(new RegExp(`(?<![\\w.-])${escaped(taken)}(?![\\w-]|\\.\\w)`, 'g'), () => tag)

const isTagElsewhere = (failed: StepFailed) => failed.reason.includes('TAG_ELSEWHERE')

/** Another Run already published the tag at this revision. */
const isReleasedByOther = (failed: StepFailed) => failed.reason.includes('TAG_RELEASED')

const redraftPrompt = (drafted: Notes, edit: string) =>
  [
    'Redraft these release notes as asked, keeping the tag and everything not mentioned.',
    `Asked: ${edit}`,
    '```json',
    JSON.stringify(drafted, null, 2),
    '```'
  ].join('\n\n')

/** Why a bump has no free tag, naming the bumps that have one; Release never guesses another number. */
const takenWords = (read: Versions, bump: Bump, where: string) => {
  const free = Bump.literals.flatMap(other => {
    const tag = read.next[other]

    return tag === undefined ? [] : [`${other} gives ${tag}`]
  })

  return `A ${bump} release would be ${read.taken?.[bump] ?? 'a version'}, which is tagged where ${where} does not reach it. Give \`tag\`${free.length === 0 ? '' : `, or a \`bump\` whose tag is free: ${free.join(', ')}`}.`
}

const outcomeWords: Record<DeployOutput['status'], string> = {
  deployed: 'deployed',
  published: 'published, not deployed',
  rolled_back: 'rolled back',
  deploy_failed: 'failed to deploy',
  rollback_failed: 'failed to deploy, and the rollback failed too',
  export_failed: 'deployed, but a step after the deploy failed',
  timed_out: 'did not report a deploy in time',
  not_deployed: 'not deployed'
}

/** A Version Scheme and Bump Policy of a Kit's own, which a Release uses when its Input's `scheme` or `bumpPolicy` names it. */
export type ReleaseVersioning = {
  readonly versionScheme?: Layer.Layer<VersionScheme>
  readonly bumpPolicy?: Layer.Layer<BumpPolicy>
}

const unnamed = (kind: string, name: string, shipped: readonly string[]) =>
  new StepFailed({
    step: 'cut',
    reason: `No ${kind} is named ${name}: give one of ${shipped.join(', ')}, or the name of one the Kit provides as a Layer`
  })

/** The Version Scheme the Input names, a Kit's own of that name else a shipped one, with semver from tags behind it. */
const schemeOf = (input: Input) =>
  Effect.gen(function* () {
    const name = input.scheme ?? 'auto'
    const provided = yield* Effect.serviceOption(VersionScheme)
    const retired = retiredSchemeReason(name)

    if (retired !== undefined) return yield* new StepFailed({ step: 'cut', reason: retired })

    const named =
      Option.isSome(provided) && provided.value.name === name
        ? provided.value
        : Schema.is(VersionSchemeName)(name)
          ? versionScheme(name, input.calverFormat === undefined ? {} : { calverFormat: input.calverFormat })
          : yield* unnamed('Version Scheme', name, VersionSchemeName.literals)

    return named === semverTags || named === auto ? named : { ...chain(named, semverTags), name: named.name }
  })

/** The Bump Policy the Input names: a Kit's own of that name, else a shipped one. */
const policyOf = (input: Input) =>
  Effect.gen(function* () {
    const name = input.bumpPolicy ?? 'outcome'
    const provided = yield* Effect.serviceOption(BumpPolicy)

    if (Option.isSome(provided) && provided.value.name === name) return provided.value

    if (!Schema.is(BumpPolicyName)(name)) return yield* unnamed('Bump Policy', name, BumpPolicyName.literals)

    return bumpPolicy(name, {
      ...(input.bumpLabels === undefined ? undefined : { labels: input.bumpLabels }),
      ...(input.fixedBump === undefined ? undefined : { fixed: input.fixedBump })
    })
  })

/** The Mission a Milestone's or Mission's completion releases; a Milestone is a candidate unless it closes the Mission. */
const missionOf = (input: Input): VersionRequest['project'] => {
  const scope = input.releaseScope

  if (scope === undefined) return undefined

  return {
    ...(scope.plannedVersion === undefined ? undefined : { plannedVersion: scope.plannedVersion }),
    candidate:
      input.closesMission === undefined ? (input.candidate ?? scope.kind === 'milestone') : !input.closesMission,
    ...(input.reopened === true ? { reopened: true } : undefined)
  }
}

/** A Task as Kitman holds it for the Bump Policy: its Outcome, none when its Task Type has none, and its labels. */
const heldTask = (task: ReleaseScope['tasks'][number]): ReleaseTask => ({
  key: task.key,
  ...(task.outcome === undefined ? undefined : { outcome: task.outcome }),
  ...(task.labels === undefined ? undefined : { labels: task.labels })
})

/**
 * What the Bump Policy reads: the changes the releaser read, each Task's Outcome and labels taken from Kitman where the
 * Milestone or Mission holds the Task, and the Tasks it ships that no change names as one change of their own.
 */
const policyChanges = (
  changes: readonly ReleaseChange[],
  scope: ReleaseScope | undefined
): readonly ReleaseChange[] => {
  if (scope === undefined) return changes

  const held = new Map(scope.tasks.map(task => [task.key, task]))

  const read = changes.map(change => {
    if (change.tasks === undefined) return change

    return {
      ...change,
      tasks: change.tasks.map(task => {
        const kept = held.get(task.key)

        return kept === undefined ? task : heldTask(kept)
      })
    }
  })

  const named = new Set(read.flatMap(change => (change.tasks ?? []).map(task => task.key)))
  const unnamed = scope.tasks.filter(task => !named.has(task.key))

  return unnamed.length === 0 ? read : [...read, { tasks: unnamed.map(heldTask) }]
}

/** A ChangeRequest `compare` found, as a Bump Policy reads it. */
const releaseChange = (change: ComparedChange): ReleaseChange => ({
  changeRequest: change.number,
  title: change.title,
  tasks: change.tasks.map(task => ({
    key: task.key,
    ...(task.outcome === undefined ? undefined : { outcome: task.outcome }),
    ...(task.labels === undefined ? undefined : { labels: task.labels })
  }))
})

/** What `compare` found, as a Bump Policy reads it: its ChangeRequests, and every commit's message, theirs or a push's. */
const releaseChanges = (contents: ComparedSide | undefined): readonly ReleaseChange[] => [
  ...(contents?.changeRequests ?? []).map(releaseChange),
  ...(contents?.messages === undefined || contents.messages.length === 0 ? [] : [{ commits: contents.messages }])
]

const releaseResource = (input: Input, context: RunContext) =>
  `release:${input.repoBindingId ?? context.repository?.repoBinding.id ?? 'repository'}`

/** Each failed check with its retry's evidence, and the Runners both ran on, which tell the code's failure from theirs. */
const gateFailureData = (first: VerifyResult, retry: VerifyResult, failed: readonly EvidenceCheck[]) => ({
  revision: first.revision,
  checks: failed.map(check => {
    const again = retry.checks.find(other => other.name === check.name)
    const outputTail = again?.status === 'failed' ? again.outputTail : check.outputTail
    const both = again === undefined ? undefined : failedInBoth(check, again)

    return {
      name: check.name,
      failedEvidenceId: check.evidenceId,
      ...(again === undefined ? undefined : { retryEvidenceId: again.evidenceId }),
      ...(outputTail === undefined ? undefined : { outputTail }),
      ...(check.failedTests === undefined ? undefined : { failedTests: check.failedTests }),
      ...(again?.failedTests === undefined ? undefined : { retryFailedTests: again.failedTests }),
      ...(both === undefined || both.length === 0 ? undefined : { failedInBoth: both })
    }
  }),
  ...(first.environment === undefined && retry.environment === undefined
    ? undefined
    : {
        environment: {
          ...(first.environment === undefined ? undefined : { gate: first.environment }),
          ...(retry.environment === undefined ? undefined : { retry: retry.environment })
        }
      })
})

/** The verification ran with no other compute work on its Runner process, from start to finish. */
const ranAlone = (result: VerifyResult) => {
  const environment = result.environment

  if (environment?.isolated !== true) return false

  return [environment.started, environment.finished].every(
    ({ otherWork }) => (otherWork.compute ?? otherWork.verifications + otherWork.agentSteps) === 0
  )
}

/** A check that failed on both runs, with the tests that failed both times where the runs tell. */
type FailedTwice = {
  readonly name: string
  readonly first: EvidenceCheck | undefined
  readonly again: EvidenceCheck | undefined
  readonly both: readonly string[] | undefined
}

const failedTwice = (first: VerifyResult, retry: VerifyResult, name: string): FailedTwice => {
  const before = first.checks.find(check => check.name === name && check.status === 'failed')
  const again = retry.checks.find(check => check.name === name)

  return {
    name,
    first: before,
    again,
    both: before === undefined || again === undefined ? undefined : failedInBoth(before, again)
  }
}

/** A charged check with the tests that failed both times or, where the runs cannot tell, those the retry names. */
const chargedCheck = ({ name, both, again }: FailedTwice) => {
  if (both !== undefined) return `${name} (failed both times: ${listedTests(both)})`
  const named = again?.failedTests ?? []

  return named.length === 0 ? name : `${name} (failed in the retry: ${listedTests(named)})`
}

const failedOnOtherTests = ({ both }: FailedTwice) => both?.length === 0

const namesOf = (checks: readonly FailedTwice[]) => checks.map(check => check.name).join(', ')

const rounded = (load: number) => Math.round(load * 10) / 10

const hostLoad = (run: string, { environment }: VerifyResult) => {
  const [started, finished] = [environment?.started.loadAverage[0], environment?.finished.loadAverage[0]]

  return environment === undefined || started === undefined || finished === undefined
    ? `The ${run}'s Runner did not report its load.`
    : `The ${run}'s host had a load of ${rounded(started)} when it started and ${rounded(finished)} when it finished, on ${environment.cores} cores.`
}

const unrepeatedReason = (first: VerifyResult, retry: VerifyResult, checks: readonly FailedTwice[]) => {
  const listed = checks.map(
    check =>
      `${check.name} (first run: ${listedTests(check.first?.failedTests ?? [])}, retry: ${listedTests(check.again?.failedTests ?? [])})`
  )

  return `These checks failed at ${retry.revision}, and again in a fresh checkout of it, but no test they name failed both times, so their named tests do not show that the code fails them: ${listed.join(', ')}. A failure that names no test, such as a coverage threshold, would show only in their output. ${hostLoad('first run', first)} ${hostLoad('retry', retry)}`
}

const serviceTries = 3

/** Escalating wait while a Runner's Docker comes back or another Runner takes the next try: 15s, 60s, 5m. */
const betweenServiceTries = (attempt: number) =>
  attempt <= 1 ? '15 seconds' : attempt === 2 ? '60 seconds' : '5 minutes'

/**
 * Runs a `verify` again, minutes apart, while the Runner cannot start the services its checks need. After the last try it
 * fails with `ServicesNotStarted`, where `unproven` says what is not known for it.
 */
const verifyOnceServicesStart = (name: string, request: Parameters<typeof verify>[1], unproven: string) =>
  Effect.gen(function* () {
    for (let attempt = 1; ; attempt++) {
      const ran = yield* verify(attempt === 1 ? name : `${name}:${attempt}`, request).pipe(
        Effect.catchTag('StepFailed', failed =>
          failed.code === 'ServicesUnavailable' ? Effect.succeed({ unstarted: failed.reason }) : Effect.fail(failed)
        )
      )

      if (!('unstarted' in ran)) return ran

      if (attempt === serviceTries)
        return yield* new ServicesNotStarted({
          reason: `The services the checks need did not start in ${serviceTries} tries, so ${unproven}: ${ran.unstarted}`,
          ...(request.revision === undefined ? undefined : { revision: request.revision })
        })

      yield* DurableClock.sleep({
        name: `${name}:services:${attempt}`,
        duration: betweenServiceTries(attempt),
        inMemoryThreshold: 0
      })
    }
  })

/**
 * Proves the revision to release before anyone is asked: the repository's checks pass on it, or its pipeline passed on the
 * same tree in the last day, as it did when the work landed. A failed check runs once more
 * in a fresh checkout, alone on its Runner process; one that passes there is recorded as an environment failure, and
 * one that fails there too as the code's, each with how busy the Runner was on both runs. One whose runs failed different
 * tests is not charged to the code, but fails the gate, as no run passed. Either run is tried again while its services do
 * not start, which says nothing about the code.
 */
export const gate = step('gate', {
  payload: {
    revision: Schema.optional(Schema.String).annotate({
      description: "The commit to verify; the Run's base branch head when left out."
    })
  },
  success: Gated,
  error: Schema.Union([GateFailed, ServicesNotStarted]),
  run: ({ revision }) =>
    Effect.gen(function* () {
      // A failure an earlier Release recorded at this tree may be its checkout's, so it is run again.
      const first = yield* verifyOnceServicesStart(
        'verify',
        {
          ...(revision === undefined ? undefined : { revision }),
          rerunFailed: true,
          reuseProof: true
        },
        `the code${revision === undefined ? '' : ` at ${revision}`} was not tested`
      )

      if (first.passed) return new Gated({ revision: first.revision })

      const failed = first.checks.filter(check => check.status !== 'passed' && !check.preExisting)

      // Once more in a fresh checkout of the same commit, with no other compute work beside it: one that passes
      // there failed on its environment, such as the load or shared services of other Runs' work.
      const retry = yield* verifyOnceServicesStart(
        'retry',
        {
          revision: first.revision,
          ...(failed.length === 0 ? undefined : { checks: failed.map(check => check.name) }),
          rerunFailed: true,
          isolated: true
        },
        `what failed once at ${first.revision}${failed.length === 0 ? '' : ` (${failed.map(check => check.name).join(', ')})`} could not run again to tell whether the code fails it`
      )

      const environmental = failed.filter(check =>
        retry.checks.some(again => again.name === check.name && again.status === 'passed')
      )

      const names = environmental.map(check => check.name).join(', ')

      if (environmental.length > 0)
        yield* artifact('environment-failure', {
          kind: 'gate_environment_failure',
          title: `${names} failed on the gate's checkout at ${first.revision}`,
          text: `These checks failed at ${first.revision} and passed in a fresh checkout of it${ranAlone(retry) ? ', alone on its Runner process' : ''}, so the first checkout's environment failed them, not the code: ${names}.`,
          data: gateFailureData(first, retry, environmental)
        })

      // A retry passes only when its checks passed: one failing again may read as pre-existing against a moved target.
      const failing = retry.checks.filter(check => check.status !== 'passed').map(check => check.name)

      if (!retry.passed || retry.checks.length === 0 || failing.length > 0) {
        const again = (failing.length > 0 ? failing : failed.map(check => check.name)).map(name =>
          failedTwice(first, retry, name)
        )

        const unrepeated = again.filter(failedOnOtherTests)
        const charged = again.filter(check => !failedOnOtherTests(check))

        const dataOf = (checks: readonly FailedTwice[]) =>
          gateFailureData(
            first,
            retry,
            checks.flatMap(check => (check.first === undefined ? [] : [check.first]))
          )

        const notCharged = unrepeated.length === 0 ? undefined : unrepeatedReason(first, retry, unrepeated)

        if (notCharged !== undefined)
          yield* artifact('unrepeated-failure', {
            kind: 'gate_unrepeated_failure',
            title: `${namesOf(unrepeated)} failed twice at ${retry.revision}, each time on other tests`,
            text: notCharged,
            data: dataOf(unrepeated)
          })

        if (notCharged !== undefined && charged.length === 0)
          return yield* new GateFailed({ reason: notCharged, revision: retry.revision })

        const names = namesOf(charged)

        const listed = charged.map(chargedCheck).join(', ')

        const reasonWith = (reason: string) => (notCharged === undefined ? reason : `${reason}. ${notCharged}`)

        if (ranAlone(retry)) {
          yield* artifact('code-failure', {
            kind: 'gate_code_failure',
            title: `${names} failed at ${retry.revision}, and again alone on its Runner process`,
            text: `These checks failed at ${retry.revision}, and again in a fresh checkout of it with no other Verification or agent Step on its Runner process, so the code fails them: ${listed}.`,
            data: dataOf(charged)
          })

          return yield* new GateFailed({
            reason: reasonWith(
              `The checks fail at ${retry.revision}, and again alone on its Runner process in a fresh checkout: ${listed}`
            ),
            revision: retry.revision
          })
        }

        // A retry that did not run alone, as on a Runner that does not report how, cannot tell the code from its load.
        yield* artifact('unisolated-failure', {
          kind: 'gate_unisolated_failure',
          title: `${names} failed at ${retry.revision}, and again beside other work`,
          text: `These checks failed at ${retry.revision}, and again in a fresh checkout of it that did not run alone on its Runner process, so the code or that work may fail them: ${listed}.`,
          data: dataOf(charged)
        })

        return yield* new GateFailed({
          reason: reasonWith(
            `The checks fail at ${retry.revision}, and again in a fresh checkout that did not run alone: ${listed}`
          ),
          revision: retry.revision
        })
      }

      return new Gated({ revision: first.revision })
    })
})

/**
 * Cuts the version a Release tags, with no agent. The Input's Version Scheme gives the previous tag and the next at
 * `revision`, or at the head of `on` for a branch the Release lands on; `compare` what `revision`, and the head of `on`,
 * hold since the previous tag; and the Input's `tag` or the scheme's next tag for the Input's `bump`, else the Bump
 * Policy's, is the tag. Landing, it releases nothing only when neither side holds anything newer.
 */
export const cut = step('cut', {
  payload: {
    input: Input,
    revision: Schema.String.annotate({ description: 'The commit to tag, or to land and tag the merge of.' }),
    on: Schema.optional(Schema.String).annotate({
      description: 'The branch the revision lands on first, whose head the previous version is read on.'
    })
  },
  success: Cut,
  error: Schema.Union([NothingToRelease, VersionTaken]),
  run: ({ input, revision, on }) =>
    Effect.gen(function* () {
      const scheme = yield* schemeOf(input)
      const mission = missionOf(input)
      const at = on === undefined ? revision : `origin/${on}`

      const request = {
        revision: at,
        ...(input.prerelease === undefined ? undefined : { prerelease: input.prerelease }),
        ...(input.prefix === undefined ? undefined : { prefix: input.prefix })
      }

      const read = yield* scheme.versions({
        step: 'version',
        ...request,
        ...(mission === undefined ? undefined : { project: mission })
      })

      const previous = read?.previous
      const later = read?.containedIn

      // The branch landed on is held by a later tag; with nothing to land we know without comparing.
      if (later !== undefined && on === undefined && input.releaseScope === undefined)
        return yield* new NothingToRelease({
          reason: `${later.tag} already holds ${revision}, so releasing it would tag older code after newer`,
          tag: later.tag,
          taggedAt: later.revision
        })

      const [laterCompared, compared, onTarget] = yield* Effect.all(
        [
          later !== undefined && on !== undefined
            ? compare('contained', { base: later.tag, head: revision })
            : Effect.undefined,
          previous !== undefined ? compare('contents', { base: previous.tag, head: revision }) : Effect.undefined,
          previous !== undefined && on !== undefined
            ? compare('contents:target', { base: previous.tag, head: at })
            : Effect.undefined
        ],
        { concurrency: 'unbounded' }
      )

      // The branch landed on is held by a later tag; what lands on it is too only when that tag holds the revision.
      const laterHolds = later !== undefined && (on === undefined || laterCompared?.ahead.commits === 0)

      // A Milestone or Mission releases its Tasks even at a revision a tag already holds.
      if (later !== undefined && laterHolds && input.releaseScope === undefined)
        return yield* new NothingToRelease({
          reason: `${later.tag} already holds ${on === undefined ? revision : `${revision} and ${on}`}, so releasing it would tag older code after newer`,
          tag: later.tag,
          taggedAt: later.revision
        })

      const contents = compared?.ahead
      const targetContents = onTarget?.ahead

      if (
        contents?.commits === 0 &&
        (targetContents === undefined || targetContents.commits === 0) &&
        previous !== undefined &&
        input.releaseScope === undefined
      )
        return yield* new NothingToRelease({
          reason: `Nothing has merged since ${previous.tag}, which already holds ${on === undefined ? revision : `${revision} and ${on}`}`,
          tag: previous.tag,
          taggedAt: previous.revision
        })

      const changeRequests = [
        ...(contents?.changeRequests ?? []),
        ...(targetContents?.changeRequests ?? []).filter(
          change => !(contents?.changeRequests ?? []).some(held => held.id === change.id)
        )
      ]

      const found = {
        previousTag: previous?.tag ?? null,
        changeRequests,
        unlinked: Math.max(contents?.unlinked ?? 0, targetContents?.unlinked ?? 0),
        ...(compared?.truncated === true || onTarget?.truncated === true ? { truncated: true } : undefined)
      }

      if (input.tag !== undefined) return new Cut({ tag: input.tag, ...found })

      const bump =
        input.bump ??
        (yield* (yield* policyOf(input)).bump(
          policyChanges([...releaseChanges(contents), ...releaseChanges(targetContents)], input.releaseScope)
        ))

      if (read === undefined) return yield* new VersionTaken({ reason: 'No version to release' })

      const tag = read.next[bump]

      if (tag === undefined) return yield* new VersionTaken({ reason: takenWords(read, bump, on ?? revision) })

      return new Cut({ tag, bump, ...found })
    })
})

const releaseDueInput = {
  closesMission: 'closesMission',
  reopened: 'reopened',
  releaseScope: 'releaseScope',
  repoBindingId: 'repoBindingId',
  // A Milestone's or Mission's target branch, where its work is: the Release gates and tags that branch's head.
  branch: 'branch'
}

export const notes = step('notes', {
  payload: {
    cut: Cut,
    revision: Schema.String.annotate({ description: 'The commit the cut read, which the notes read history up to.' }),
    releaseScope: Schema.optional(ReleaseScope),
    redraft: Schema.optional(Schema.Struct({ drafted: Notes, edit: Schema.String })).annotate({
      description: 'The draft a person asked to change, and what they asked.'
    })
  },
  success: Drafted,
  run: ({ cut, revision, releaseScope, redraft }) =>
    Effect.map(
      releaser('draft', {
        prompt:
          redraft === undefined
            ? notesPrompt(cut, revision, releaseScope)
            : redraftPrompt(redraft.drafted, redraft.edit),
        output: Notes
      }),
      written => new Drafted(written)
    )
})

const RejectReason = Answer.describe(
  Answer.struct({
    reason: Answer.describe(Answer.string({ minLength: 1, maxLength: 4000 }), 'Why this release should not go out.')
  }),
  'The reason for rejecting this release.'
)

const EditNotes = Answer.describe(
  Answer.struct({
    notes: Answer.describe(
      Answer.string({ minLength: 1, maxLength: 4000 }),
      'The edited notes or changes to make to the notes.'
    )
  }),
  'The edited notes or what should change in them.'
)

const ApprovalTask = Schema.Struct({ key: Schema.String, title: Schema.String })

const approvalBlocks = (params: {
  readonly tag: string
  readonly head: string
  readonly review: string | undefined
  readonly previousTag: string | null | undefined
  readonly lands: { readonly source: string; readonly target: string } | undefined
  readonly changeRequests: readonly ComparedChange[] | undefined
  readonly tasks: readonly (typeof ApprovalTask.Type)[] | undefined
}) => {
  const { tag, head, review, previousTag, lands, changeRequests = [], tasks = [] } = params

  const summary = decisionTable(
    ['Field', 'Value'],
    [
      ['Version', tag],
      ['Head', head],
      ...(review === undefined ? [] : [['Review', review]]),
      ...(previousTag === undefined ? [] : [['Previous tag', previousTag ?? 'none']]),
      ...(lands === undefined ? [] : [['Lands', `${lands.source} into ${lands.target}`]])
    ]
  )

  const seenTasks = new Set<string>()

  const shippedRows: (readonly string[])[] = []

  for (const change of changeRequests) {
    if (change.tasks.length === 0) {
      shippedRows.push(['—', change.number, change.title])
      continue
    }

    for (const task of change.tasks) {
      seenTasks.add(task.key)
      shippedRows.push([task.key, change.number, task.title])
    }
  }

  for (const task of tasks) {
    if (seenTasks.has(task.key)) continue
    seenTasks.add(task.key)
    shippedRows.push([task.key, '—', task.title])
  }

  return shippedRows.length === 0
    ? [summary]
    : [summary, decisionTable(['Task', 'ChangeRequest', 'Title'], shippedRows)]
}

/**
 * The one Question: whether to release `tag` with these notes, waiting for a person unless full auto applies. A
 * full-auto Team answers `release`. `edit` asks for the edited notes or changes to make, which `notes` redrafts;
 * `reject` asks why, and nothing is tagged.
 */
export const approve = step('approve', {
  payload: {
    tag: Schema.String,
    notes: Schema.String,
    intro: Schema.optional(Schema.String).annotate({ description: 'Why it asks again, said before the Question.' }),
    lands: Schema.optional(Schema.Struct({ source: Schema.String, target: Schema.String })).annotate({
      description: 'The branch an approval lands, and where, before the merge is tagged.'
    }),
    review: Schema.optional(ApprovalRef),
    head: Schema.String.annotate({ description: 'The revision it releases: the one the gate proved, or the merge.' }),
    previousTag: Schema.optional(Schema.NullOr(Schema.String)).annotate({
      description: 'The previous release tag, null when this is the first release.'
    }),
    changeRequests: Schema.optional(Schema.Array(ComparedChange)).annotate({
      description: 'The ChangeRequests the release ships, shown in the decision body.'
    }),
    tasks: Schema.optional(Schema.Array(ApprovalTask)).annotate({
      description: 'The Tasks the release ships, shown in the decision body.'
    })
  },
  success: Schema.Union([Approved, Edit]),
  error: Rejected,
  run: ({ tag, notes: text, intro, lands, review, head, previousTag, changeRequests, tasks }) =>
    Effect.gen(function* () {
      const landing =
        lands === undefined ? '' : ` Approving lands ${lands.source} into ${lands.target} first, and tags the merge.`

      const body = approvalBlocks({ tag, head, review, previousTag, lands, changeRequests, tasks })

      // The decision waits for a person: a release goes out only when someone says so (or full auto approves it).
      for (let round = 1; ; round++) {
        const answer = yield* ask(round === 1 ? 'ask' : `ask:${round}`, {
          question: `${intro ?? ''}Release ${tag} with these notes?${landing}\n\n${text}`,
          body,
          options: [
            {
              id: 'release',
              label: 'Approve',
              action: clipDecisionText(`Release ${tag}`, 60),
              consequence:
                lands === undefined
                  ? `Tags ${tag}, publishes the release, and deploys it.`
                  : `Lands ${lands.source} into ${lands.target}, tags ${tag}, publishes the release, and deploys it.`
            },
            {
              id: 'edit',
              label: 'Edit notes',
              consequence: 'Asks what to change in the notes, redrafts them, and asks again.'
            },
            {
              id: 'reject',
              label: 'Reject',
              consequence: 'Keeps the draft and releases nothing.'
            }
          ],
          recommendation: {
            option: 'release',
            why: 'The release is proved: its checks pass.'
          },
          kind: 'irreversible',
          unanswered: { waits: true },
          // A full-auto Team has handed releasing a proved change to Kitman.
          auto: 'release'
        })

        switch (answer) {
          case 'release':
            return new Approved()

          case 'reject': {
            const why = yield* ask('reject-why', {
              question: `Why not release ${tag}? The draft is kept.`,
              options: [
                {
                  id: 'no_reason',
                  label: 'No reason given',
                  consequence: 'Keeps the draft, releases nothing, and records "No reason given".'
                }
              ],
              answer: RejectReason,
              recommendation: {
                option: 'no_reason',
                why: 'Only you know why you rejected it.'
              },
              unanswered: { waits: true }
            })

            if (why === 'no_reason') return yield* new Rejected({ reason: 'No reason given' })

            return yield* new Rejected({ reason: why.reason })
          }

          case 'edit': {
            const edit = yield* ask(round === 1 ? 'edit' : `edit:${round}`, {
              question: 'What should change in the notes?',
              options: [
                {
                  id: 'keep_notes',
                  label: 'Keep these notes',
                  consequence: 'Returns to the release decision with the current notes unchanged.'
                }
              ],
              answer: EditNotes,
              recommendation: {
                option: 'keep_notes',
                why: 'You chose to edit them, so only you know what should change.'
              },
              unanswered: { waits: true }
            })

            if (edit === 'keep_notes') continue

            return new Edit({ edit: edit.notes })
          }
        }
      }
    })
})

/** Land, by its schemas: its Conductor calls this Loop, so its definition's type may not be ready yet. */
const landBySchemas = () => ({ id: 'land', input: LandInput, output: LandOutput })

/**
 * Delivers `source` into `target` with the Land Loop as a Child Run, which opens the ChangeRequest between them or
 * continues on the open one, and has Conductor merge `gated`, or a catch-up of it, once it is level, green and approved,
 * asking nothing more and starting no Release of its own. With nothing to land, it gives the head of `target`, once
 * that holds `gated`.
 */
export const landStep = step('land', {
  payload: {
    source: Schema.String,
    target: Schema.String,
    gated: Schema.String.annotate({ description: 'The revision of `source` the gate proved.' }),
    repoBindingId: Schema.optional(Schema.String)
  },
  success: Schema.Union([Landed, NothingToLand]),
  error: NotLanded,
  run: ({ source, target, gated, repoBindingId }) =>
    Effect.gen(function* () {
      const delivered = yield* call('land', landBySchemas(), {
        source,
        target,
        merge: true,
        head: gated,
        releaseTrigger: 'manual',
        ...(repoBindingId === undefined ? undefined : { repoBindingId })
      })

      const changeRequest =
        delivered.changeRequest === undefined ? undefined : { changeRequest: delivered.changeRequest }

      if (delivered.status === 'nothing') {
        const landedOn = yield* compare('landed-on', { base: gated, head: `origin/${target}` })

        // Land also ends so when its ChangeRequest closed unmerged: then `target` lacks what was gated.
        if (landedOn.behind.commits > 0)
          return yield* new NotLanded({
            reason: `${target} does not hold ${gated}: ${delivered.reason}`,
            ...changeRequest
          })

        return new NothingToLand({ revision: landedOn.head })
      }

      if (delivered.status !== 'landed' || delivered.revision === undefined)
        return yield* new NotLanded({ reason: delivered.reason, ...changeRequest })

      // A gated head the merge's history lacks, or that no longer resolves, was squashed or rebased away.
      const merged = yield* compare('merged', { base: gated, head: delivered.revision }).pipe(
        Effect.catchTag('StepFailed', () => Effect.undefined)
      )

      return new Landed({
        revision: delivered.revision,
        ...changeRequest,
        ...(merged === undefined || merged.behind.commits > 0 ? { squashed: true } : undefined)
      })
    })
})

const agentWords = {
  empty: 'holds no keys: load one into it with `ssh-add`, or unlock it with `ssh-add -X` if it is locked',
  unreachable:
    'does not answer: start one that holds a key at its SSH_AUTH_SOCK, or restart the Runner with SSH_AUTH_SOCK naming one that runs'
} as const

const notReadyWords = (states: readonly DeployTargetResult[]) => {
  const byRunner = new Map(
    states.flatMap(state => (state.unusableSshAgents ?? []).map(agent => [agent.runner, agent.state] as const))
  )

  return [...byRunner].map(([runner, state]) => `the SSH agent of Runner ${runner} ${agentWords[state]}`).join('; ')
}

/**
 * Whether the deploy can start once the tag is out: it fails when a Runner that may take the deploy to `target`, or to a
 * target a promotion passes on the way, has an unusable SSH agent and the repository's `deploy` command needs one.
 * Without `promote`, the Deploy Loop's Input Default says whether it promotes.
 */
export const deployReady = step('ready', {
  payload: {
    target: Schema.String,
    promote: Schema.optional(Schema.Boolean)
  },
  success: DeployReady,
  error: DeployNotReady,
  run: ({ target, promote }) =>
    Effect.gen(function* () {
      const last = yield* deployTarget('target', { target })
      const promotes = promote ?? last.promotes === true
      const order = promotes ? (last.order ?? []) : []
      const before = order.slice(0, Math.max(order.indexOf(target), 0))
      const states = yield* Effect.forEach(before, passed => deployTarget(`target:${passed}`, { target: passed }))
      const unusable = notReadyWords([...states, last])

      if (unusable !== '')
        return yield* new DeployNotReady({
          reason: `The deploy to ${target} needs its Runner's SSH agent, so nothing was tagged: ${unusable}. Then start the Release again.`
        })

      return new DeployReady()
    })
})

/** Asks a person about a tag Kitman refused as no delivery grant covers it, failing with `Rejected` unless they approve. */
const tagAgreed = (tag: string, revision: string, ungranted: StepFailed) =>
  Effect.gen(function* () {
    const answer = yield* ask(`grant-fallback:${tag}`, {
      question: `Kitman refused to tag ${revision} as ${tag}: ${ungranted.reason}\n\nPublish ${tag} anyway?`,
      body: [
        decisionTable(
          ['Field', 'Value'],
          [
            ['Tag', tag],
            ['Head', revision]
          ]
        )
      ],
      options: [
        {
          id: 'approve',
          label: 'Approve',
          action: clipDecisionText(`Publish ${tag}`, 60),
          consequence: `Tags and publishes ${tag} at ${revision} on your word.`
        },
        {
          id: 'reject',
          label: 'Reject',
          consequence: 'Keeps the draft and releases nothing.'
        }
      ],
      recommendation: {
        option: 'approve',
        why: 'The release is proved and its notes are ready; only the approval is missing.'
      },
      kind: 'person_approval',
      humanOnly: true,
      unanswered: { waits: true }
    })

    switch (answer) {
      case 'approve':
        return
      case 'reject':
        return yield* new Rejected({ reason: `A person chose not to publish ${tag}: ${ungranted.reason}` })
    }
  })

/**
 * Tags `revision` and publishes the release once; its own release of the tag at the same revision counts as done. One the
 * Mission's delivery grant does not cover asks a person, once, whether to publish it anyway.
 */
export const publish = step('publish', {
  payload: {
    tag: Schema.String,
    revision: Schema.String,
    title: Schema.String,
    notes: Schema.String,
    prerelease: Schema.optional(Schema.Boolean),
    previousTag: Schema.optional(Schema.NullOr(Schema.String)),
    branch: Schema.optional(Schema.String).annotate({
      description: "The branch the revision is on, for the Release record; the Run's base branch when left out."
    }),
    squashed: Schema.optional(Schema.Boolean).annotate({
      description: 'The forge squashed the branch landed to make the revision, for the Release record.'
    })
  },
  success: Published,
  error: Schema.Union([TagTaken, Rejected]),
  run: ({ tag, revision, title, notes: text, prerelease, previousTag, branch, squashed }) =>
    Effect.gen(function* () {
      const prepared = yield* prepareCommandRelease('prepare', {
        tag,
        revision,
        ...(branch === undefined ? undefined : { branch })
      })

      let agreed = false

      if (prepared.status !== 'none') {
        if (prepared.status === 'taken')
          return yield* new TagTaken({ tag, reason: prepared.reason, releasedByOther: prepared.releasedByOther })

        if (prepared.status === 'unverifiable')
          return yield* new StepFailed({
            step: 'publish/prepare',
            code: 'unverifiable',
            reason: `${prepared.reason}: ${prepared.detail}`
          })

        const releaseSpec: ReleaseCommandSpec = {
          tag,
          revision,
          ...(previousTag !== undefined && previousTag !== null ? { previousTag } : undefined)
        }

        const runCommand = (name: string) =>
          command(name, {
            run: releaseCommandName,
            revision,
            release: releaseSpec
          })

        let snapshot = prepared
        let commandStep = 'release'

        const commanded = yield* runCommand('release').pipe(
          Effect.catchIf(isGrantRefusal, refused =>
            Effect.gen(function* () {
              agreed = true
              yield* tagAgreed(tag, revision, refused)

              const refreshed = yield* prepareCommandRelease('prepare:2', {
                tag,
                revision,
                ...(branch === undefined ? undefined : { branch })
              })

              if (refreshed.status === 'none') return { status: 'missing' as const }

              if (refreshed.status === 'taken')
                return yield* new TagTaken({
                  tag,
                  reason: refreshed.reason,
                  releasedByOther: refreshed.releasedByOther
                })

              if (refreshed.status === 'unverifiable')
                return yield* new StepFailed({
                  step: 'publish/prepare:2',
                  code: 'unverifiable',
                  reason: `${refreshed.reason}: ${refreshed.detail}`
                })

              snapshot = refreshed
              commandStep = 'release:2'

              return yield* runCommand('release:2')
            })
          )
        )

        if (commanded.status !== 'missing') {
          const commandStatus =
            commanded.status === 'interrupted' ? 'interrupted' : commanded.exitCode === 0 ? 'succeeded' : 'failed'

          const verified = yield* verifyCommandRelease('verify', {
            tag,
            revision,
            branch: snapshot.branch,
            preRunBranchHead: snapshot.preRunBranchHead,
            preRunTags: snapshot.preRunTags,
            commandStatus,
            commandStep: `publish/${commandStep}`,
            title,
            notes: text,
            ...(prerelease === true ? { prerelease: true } : undefined),
            ...(previousTag === undefined ? undefined : { previousTag }),
            ...(squashed === true ? { squashed: true } : undefined)
          })

          if (verified.status === 'published')
            return new Published({ tag: verified.tag, revision: verified.revision, url: verified.url ?? '' })

          const reason = verified.status === 'unverifiable' ? `${verified.reason}: ${verified.detail}` : verified.reason

          return yield* new StepFailed({ step: 'publish/verify', code: verified.status, reason })
        }
      }

      const tagged = (name: string) =>
        release(name, {
          tag,
          revision,
          title,
          notes: text,
          ...(prerelease === true ? { prerelease: true } : undefined),
          ...(previousTag === undefined ? undefined : { previousTag }),
          ...(branch === undefined ? undefined : { branch }),
          ...(squashed === true ? { squashed: true } : undefined)
        })

      const maybeAskForGrant = (failed: unknown): failed is StepFailed => !agreed && isGrantRefusal(failed)

      return yield* tagged('tag').pipe(
        Effect.catchIf(maybeAskForGrant, refused => Effect.andThen(tagAgreed(tag, revision, refused), tagged('tag:2'))),
        Effect.map(released => new Published(released)),
        Effect.catchTag('StepFailed', (failed): Effect.Effect<never, StepFailed | TagTaken> =>
          isTagElsewhere(failed) || isReleasedByOther(failed)
            ? Effect.fail(new TagTaken({ tag, reason: failed.reason, releasedByOther: isReleasedByOther(failed) }))
            : Effect.fail(failed)
        )
      )
    })
})

/**
 * Records a tag already on the repository, such as one a person made by hand, as the Release of what it holds. It tags,
 * publishes and deploys nothing: whoever made the tag shipped it.
 */
export const adopt = step('adopt', {
  payload: {
    tag: Schema.String,
    revision: Schema.String.annotate({ description: 'The commit the tag points at.' }),
    title: Schema.String,
    notes: Schema.String.annotate({ description: "The Release's notes, unless the forge has a release of the tag." }),
    previousTag: Schema.optional(Schema.NullOr(Schema.String)),
    branch: Schema.optional(Schema.String).annotate({
      description: "The branch the tag is on, for the Release record; the Run's base branch when left out."
    })
  },
  success: Adopted,
  run: ({ tag, revision, title, notes: text, previousTag, branch }) =>
    Effect.map(
      recordRelease('record', {
        tag,
        revision,
        title,
        notes: text,
        ...(previousTag === undefined ? undefined : { previousTag }),
        ...(branch === undefined ? undefined : { branch })
      }),
      recorded => new Adopted(recorded)
    )
})

/** Deploys the tag with the Deploy Loop as a Child Run, ending as that Deploy ended. */
export const deployStep = step('deploy', {
  payload: {
    tag: Schema.String,
    target: Schema.String,
    promote: Schema.optional(Schema.Boolean),
    previous: Schema.optional(Schema.String),
    deployEvent: Schema.optional(Schema.String),
    deployTimeoutMinutes: Schema.optional(Schema.Int)
  },
  success: Deployed,
  error: Schema.Union([NotDeployed, DeployFailed]),
  run: ({ tag, target, promote, previous, deployEvent, deployTimeoutMinutes }) =>
    Effect.gen(function* () {
      const deployed: DeployOutput = yield* call('deploy', deployLoop, {
        tag,
        target,
        ...(promote === undefined ? undefined : { promote }),
        ...(previous === undefined ? undefined : { previous }),
        ...(deployEvent === undefined ? undefined : { deployEvent }),
        ...(deployTimeoutMinutes === undefined ? undefined : { deployTimeoutMinutes })
      })

      const { reason } = deployed
      const left = deployed.leftUndeployed === true ? { leftUndeployed: true as const } : undefined

      switch (deployed.status) {
        case 'deployed':
          return new Deployed({ status: 'deployed', reason })
        case 'published':
          return new Deployed({ status: 'published', reason })
        case 'not_deployed':
          return yield* new NotDeployed({ reason })
        case 'rolled_back':
          return yield* new DeployFailed({ status: 'rolled_back', reason, ...left })
        case 'deploy_failed':
          return yield* new DeployFailed({ status: 'deploy_failed', reason, ...left })
        case 'rollback_failed':
          return yield* new DeployFailed({ status: 'rollback_failed', reason, ...left })
        case 'export_failed':
          return yield* new DeployFailed({ status: 'export_failed', reason, ...left })
        case 'timed_out':
          return yield* new DeployFailed({ status: 'timed_out', reason, ...left })
      }
    })
})

/** Whether and where a Release deploys; `byGrant` when its Mission's delivery grant alone settled it. */
type DeployPlan = { readonly byGrant?: true } & (
  | { readonly deploy: false; readonly reason: string }
  | { readonly deploy: true; readonly target: string; readonly promote?: boolean | undefined }
)

const publishAloneId = 'publish_only'

/** Deterministic, unique option id for a granted deploy target. */
const deployTargetOptionIds = (granted: readonly string[]) => {
  const used = new Set<string>([publishAloneId])

  return granted.map((target, index) => {
    const base = `deploy_to_${optionIdSegment(target, `target_${index + 1}`)}`.slice(0, 56).replace(/_+$/u, '')
    let id = base
    let suffix = 2

    while (used.has(id)) {
      id = `${base}_${suffix}`
      suffix++
    }

    used.add(id)

    return { id, target }
  })
}

/** Asks a person where to deploy when the grant's targets do not say, offering only those the grant names. */
const grantedTargetAsked = (granted: readonly string[], order: readonly string[], why: string) =>
  Effect.gen(function* () {
    const targets = deployTargetOptionIds(granted)

    const answer = yield* ask('grant-deploy-target', {
      question: [
        `Kitman cannot tell where to deploy this release: ${why}.`,
        `The repository's Deploy Targets, in order: ${order.join(', ') || 'none listed'}.\nThe delivery grant's Deploy Targets: ${granted.join(', ') || 'none'}.`,
        'Where should it deploy?'
      ].join('\n\n'),
      body: [
        decisionTable(
          ['Source', 'Deploy Targets'],
          [
            ['Repository order', order.join(', ') || 'none listed'],
            ['Delivery grant', granted.join(', ') || 'none']
          ]
        )
      ],
      options: [
        ...targets.map(({ id, target }) => ({
          id,
          label: `Deploy to ${target}`,
          action: clipDecisionText(`Deploy to ${target}`, 60),
          consequence: `Deploys to ${target} alone, passing no target before it. Kitman asks you once more if the grant does not cover this deploy.`
        })),
        {
          id: publishAloneId,
          label: 'Publish without deploying',
          consequence: 'Tags and publishes it, and deploys it nowhere.'
        }
      ],
      recommendation: {
        option: publishAloneId,
        why: 'The published tag can still be deployed later, once it is clear where it should go first.'
      },
      kind: 'person_approval',
      humanOnly: true,
      unanswered: { waits: true }
    })

    if (answer === publishAloneId)
      return { deploy: false, reason: 'a person chose to publish it without deploying' } satisfies DeployPlan

    const picked = targets.find(({ id }) => id === answer)

    return picked === undefined
      ? ({ deploy: false, reason: 'a person chose to publish it without deploying' } satisfies DeployPlan)
      : ({ deploy: true, target: picked.target, promote: false } satisfies DeployPlan)
  })

/** The Input says neither whether nor where to deploy. */
const leavesDeployOpen = (input: Input) => input.deploy === undefined && input.deployTarget === undefined

/** Where the Release deploys when no delivery grant decides it. */
const ungrantedDeploy = (input: Input) =>
  ({ deploy: true, target: input.deployTarget ?? defaultTarget, promote: input.deployPromote }) satisfies DeployPlan

/**
 * Whether and where the Release deploys: what its Input says, else as far as its Mission's delivery grant reaches when
 * only the grant allows the deploy, else the default target. An approval can take the grant's place, so it is read after.
 * `deployPromote: false` holds under a grant too: the retry of an unfinished export needs its target deployed again.
 */
const resolveDeployPlan = (input: Input) =>
  Effect.gen(function* () {
    if (input.deploy === false)
      return { deploy: false, reason: 'deploy: false, so it was not deployed' } satisfies DeployPlan

    if (!leavesDeployOpen(input)) return ungrantedDeploy(input)

    const { missionDeliveryGrant: grant, order = [] } = yield* deployTarget('grant-order', { target: defaultTarget })

    if (grant === undefined) return ungrantedDeploy(input)

    const plan = deriveGrantDeployPlan(grant, order)

    if (plan.kind === 'ask') return yield* grantedTargetAsked(grant.deployTargets, order, plan.reason)

    return plan.deploy
      ? ({
          byGrant: true,
          deploy: true,
          target: plan.deployTarget,
          promote: plan.deployPromote && input.deployPromote !== false
        } satisfies DeployPlan)
      : ({
          byGrant: true,
          deploy: false,
          reason: "the Mission's delivery grant covers no deploy, so it was not deployed"
        } satisfies DeployPlan)
  })

/** What `deployReady` checks for a target and optional promote mode, leaving out `promote` when unset. */
const deployReadyRequest = ({
  target,
  promote
}: {
  readonly target: string
  readonly promote?: boolean | undefined
}): typeof deployReady.payloadSchema.Type => ({
  target,
  ...(promote === undefined ? undefined : { promote })
})

/**
 * What the pre-draft SSH-agent check inspects: the Input's deploy when set, else what the Mission's delivery grant
 * alone settles without asking. `undefined` skips the check. Uses its own `grant-order:ready` read so `grant-order`
 * stays free for `resolveDeployPlan` after approval (which can take the grant's place).
 */
const preDraftDeployReady = (input: Input) =>
  Effect.gen(function* () {
    if (input.deploy === false) return undefined

    const fallback = deployReadyRequest(ungrantedDeploy(input))

    if (!leavesDeployOpen(input)) return fallback

    const { missionDeliveryGrant: grant, order = [] } = yield* deployTarget('grant-order:ready', {
      target: defaultTarget
    })

    if (grant === undefined) return fallback

    const plan = deriveGrantDeployPlan(grant, order)

    if (plan.kind === 'ask' || !plan.deploy) return undefined

    return deployReadyRequest({
      target: plan.deployTarget,
      promote: plan.deployPromote && input.deployPromote !== false
    })
  })

/** `plan` after the Release was approved again: what the grant settled gives way once it no longer decides. */
const planApprovedAgain = (name: string, plan: DeployPlan, input: Input) =>
  Effect.gen(function* () {
    if (plan.byGrant !== true) return plan

    const { missionDeliveryGrant: grant } = yield* deployTarget(name, { target: defaultTarget })

    return grant === undefined ? ungrantedDeploy(input) : plan
  })

/** The branch `land` delivers into: `true` is the one the base branch delivers into, else the default branch. */
const landTarget = (input: Input, defaultBranch: () => string | undefined) =>
  input.land === undefined || input.land === false
    ? undefined
    : input.land === true
      ? (input.deliversInto ?? defaultBranch())
      : input.land

/**
 * Releases a revision as Steps a fork can replace with a Layer. It holds the repository's release claim from before
 * `cut` until `publish` tagged, so no other Release of it cuts or tags meanwhile, whichever `cut` a fork provides.
 * `ready` stops it once it has a version to tag, before anyone is asked, and again right before it tags, while the deploy could not start.
 * With `deployPromote`, `deploy` promotes the tag along the repository's Deploy Targets up to `deployTarget`.
 * With neither `deploy` nor `deployTarget`, a deploy that only the Mission's delivery grant allows goes as far as the grant
 * reaches in that order, or where a person says.
 * With `continues`, naming a tag an earlier Release published and failed after, it only deploys that tag.
 *
 * Under a Milestone or Mission release trigger, it releases only when that Milestone's or Mission's completion starts
 * it, with the Tasks it ships: its `milestone` When Clause starts it for a Milestone that does not close its Mission,
 * and its `mission` When Clause for the close. A Task in no Mission releases on merge under either trigger, as nothing
 * can close. Its Version Scheme picks the version, with semver from tags behind one that gives none. Under `manual` it
 * releases whenever a person, a Schedule or another Loop starts it, and never on a ready ChangeRequest, which a Team can
 * turn on where it releases on merge: it then lands that ChangeRequest's branch into its target, continuing on the same
 * ChangeRequest.
 */
export const releaseWith = (versioning: ReleaseVersioning = {}) =>
  defineLoop({
    id: 'release',
    version: '5.12.0',
    intent: {
      goal: "Release the merged work it was started for: cut the next version, publish it, and deploy it where the repository's Deploy Targets say, or say why it stopped.",
      doneWhen: [
        "The Output's `status` is one of `drafted`, `gate_failed`, `services_not_started`, `deploy_not_ready`, `not_mergeable`, `rejected`, `deployed`, `published`, `already_released`, `rolled_back`, `deploy_failed`, `rollback_failed`, `export_failed`, `timed_out`, `not_deployed`, `not_due`, `nothing_to_release` and `version_taken`, and its `reason` says why the Run ended there.",
        "When `status` is `deployed`, `published` or `already_released`, the Output's `tag` names the version. When `status` is `drafted`, the Output has `drafted`."
      ]
    },
    title: 'Release',
    description: 'Tags and publishes a release of what merged, and follows its deploy.',
    role: 'release',
    input: Input,
    output: Output,
    agents: { releaser: 'releaser' },
    checkout: 'read',
    // Kitman records release.due per repository when a Milestone or Mission closes under that trigger; one for all of
    // them, `releaseSet`, starts release-set instead.
    when: [
      {
        name: 'milestone',
        event: 'release.due',
        filter: { closesMission: false, releaseSet: [false, null] },
        input: releaseDueInput,
        description: 'Releases a Milestone once its Tasks are done, when it does not close its Mission.'
      },
      {
        name: 'mission',
        event: 'release.due',
        filter: { closesMission: true, releaseSet: [false, null] },
        input: releaseDueInput,
        description: 'Releases a Mission once its Tasks are done, with the last Milestone that closes it.'
      },
      {
        name: 'drain',
        event: 'release.due',
        filter: { drain: true },
        input: { repoBindingId: 'repoBindingId' },
        description:
          'Releases the merges that waited under a drain release trigger, once no Run is landing work on the default branch or the first has waited its longest.'
      },
      {
        event: 'change_request.ready',
        filter: { busy: false },
        input: {
          branch: 'sourceBranch',
          land: 'targetBranch',
          repoBindingId: 'repoBindingId',
          taskId: 'taskId',
          readyHead: 'head'
        },
        optIn: true,
        description:
          'Lands and releases a ChangeRequest delivering a Task once it is approved and green and no Run works it, only when it releases on merge: under a merge release trigger, or for a Task in no Mission under a Milestone or Mission trigger; otherwise each such Run ends not_due.'
      }
    ],
    capabilities: [
      'agent_work',
      'ask',
      'call',
      'verify',
      'claim',
      'publish_release',
      'read_change_request',
      'run_command'
    ],
    calls: (): readonly CalledLoop[] => [deployLoop, landLoop],
    run: input => {
      // What the Release holds, once it has cut its version.
      let contents: readonly ComparedChange[] | undefined

      /** The cut, or why it cut no version. */
      const cutting = (payload: typeof cut.payloadSchema.Type) =>
        cut(payload).pipe(
          Effect.catchTags({
            VersionTaken: uncut => Effect.succeed(uncut),
            NothingToRelease: uncut => Effect.succeed(uncut)
          })
        )

      /** How the Release ends when `cut` cuts no version; `extra` is what it got as far as. */
      const uncut = (ended: VersionTaken | NothingToRelease, extra: Partial<Output>): Output => {
        switch (ended._tag) {
          case 'VersionTaken':
            return { ...extra, status: 'version_taken', reason: ended.reason }
          case 'NothingToRelease':
            contents = []

            return {
              ...extra,
              status: 'nothing_to_release',
              reason: ended.reason,
              ...(ended.tag === undefined ? undefined : { tag: ended.tag })
            }
        }
      }

      /** A claim a dead Release kept is taken over, since a Release always deploys what is newest. */
      const claimDeployTarget = (target: string, name = 'deploy-target') =>
        claim(name, { resource: `deploy:${target}`, takeOverOwnLoop: true, keep: 'run' })

      /** Why the deploy could not start; undefined when it can. */
      const deployHindrance = (request: typeof deployReady.payloadSchema.Type) =>
        deployReady(request).pipe(
          Effect.as(undefined),
          Effect.catchTag('DeployNotReady', hindered => Effect.succeed(hindered))
        )

      /** Deploys a published tag as planned, and ends as that Deploy ended, or published when it deploys nothing. */
      const deployPublished = (
        published: {
          readonly tag: string
          readonly revision: string
          readonly url?: string | undefined
          readonly previousTag?: string | undefined
          readonly notesArtifactId?: string | undefined
          readonly squashed?: boolean | undefined
        },
        plan: DeployPlan,
        landed: Partial<Output> = {}
      ) =>
        Effect.gen(function* () {
          const { tag, previousTag, squashed } = published
          const at = published.url === undefined || published.url === '' ? '' : `. ${published.url}`

          const settled = {
            tag,
            revision: published.revision,
            ...(published.notesArtifactId === undefined ? undefined : { notesArtifactId: published.notesArtifactId }),
            ...(published.url === undefined || published.url === '' ? undefined : { url: published.url }),
            ...landed
          }

          const report = (status: DeployOutput['status'], detail: string) =>
            artifact('report', {
              kind: 'release_report',
              title: `${tag} ${outcomeWords[status]}`,
              text: `${tag} at ${published.revision}: ${detail}${at}`,
              data: {
                tag,
                status,
                revision: published.revision,
                ...(published.url === undefined || published.url === '' ? undefined : { url: published.url }),
                detail,
                ...(squashed === true ? { squashed } : undefined)
              }
            })

          if (!plan.deploy) {
            const reason = `${tag} published; ${plan.reason}`

            yield* report('published', reason)

            return { status: 'published', reason, ...settled } satisfies Output
          }

          const deployed = yield* deployStep({
            tag,
            target: plan.target,
            ...(plan.promote === undefined ? undefined : { promote: plan.promote }),
            ...(previousTag === undefined ? undefined : { previous: previousTag }),
            ...(input.deployEvent === undefined ? undefined : { deployEvent: input.deployEvent }),
            ...(input.deployTimeoutMinutes === undefined
              ? undefined
              : { deployTimeoutMinutes: input.deployTimeoutMinutes })
          }).pipe(
            Effect.catchTags({
              NotDeployed: held => Effect.succeed(held),
              DeployFailed: failed => Effect.succeed(failed)
            })
          )

          if (deployed._tag === 'NotDeployed') {
            yield* report('not_deployed', deployed.reason)

            return { status: 'not_deployed', reason: deployed.reason, ...settled } satisfies Output
          }

          if (deployed._tag === 'DeployFailed') {
            yield* report(deployed.status, deployed.reason)

            // Each status written out, so the build's outline of Release names every end.
            const status = (
              {
                rolled_back: 'rolled_back',
                deploy_failed: 'deploy_failed',
                rollback_failed: 'rollback_failed',
                export_failed: 'export_failed',
                timed_out: 'timed_out'
              } as const
            )[deployed.status]

            return {
              status,
              reason: deployed.reason,
              ...(deployed.leftUndeployed === true ? { leftUndeployed: true } : undefined),
              ...settled
            } satisfies Output
          }

          yield* report(deployed.status, deployed.reason)

          return {
            status: deployed.status === 'deployed' ? 'deployed' : 'published',
            reason: deployed.reason,
            ...settled
          } satisfies Output
        })

      /**
       * Ends a Release whose revision a tag already holds, wherever that tag came from, by recording the tag as its
       * Release, so the Tasks it holds move on; it publishes and deploys nothing, as whoever made the tag shipped it.
       */
      const alreadyReleased = (
        held: { readonly tag: string; readonly taggedAt: string; readonly reason: string },
        extra: Partial<Output>,
        recording: { readonly branch?: string | undefined; readonly previousTag?: string | null | undefined } = {}
      ) =>
        Effect.gen(function* () {
          const recorded = yield* adopt({
            tag: held.tag,
            revision: held.taggedAt,
            title: held.tag,
            notes: `${held.tag} was tagged outside this Release, at ${held.taggedAt}.`,
            ...(recording.previousTag === undefined ? undefined : { previousTag: recording.previousTag }),
            ...(recording.branch === undefined ? undefined : { branch: recording.branch })
          }).pipe(Effect.catchTag('StepFailed', failed => Effect.succeed(failed)))

          if (recorded._tag === 'StepFailed')
            return {
              ...extra,
              status: 'nothing_to_release',
              reason: `${held.reason}; it could not be recorded as the Release: ${recorded.reason}`,
              tag: held.tag
            } satisfies Output

          return {
            ...extra,
            status: 'already_released',
            reason: `${held.reason}; ${held.tag} is recorded as the Release, and nothing was published or deployed`,
            tag: recorded.tag,
            revision: recorded.revision,
            ...(recorded.url === undefined ? undefined : { url: recorded.url })
          } satisfies Output
        })

      /** `uncut`, but a tag that already holds the revision is recorded as the Release. */
      const uncutOrHeld = (ended: VersionTaken | NothingToRelease, extra: Partial<Output>, branch?: string) => {
        if (ended._tag !== 'NothingToRelease' || ended.tag === undefined || ended.taggedAt === undefined)
          return Effect.succeed(uncut(ended, extra))

        contents = []

        return alreadyReleased({ tag: ended.tag, taggedAt: ended.taggedAt, reason: ended.reason }, extra, { branch })
      }

      return Effect.gen(function* () {
        const context = yield* runContext
        const { releaseTrigger: when } = context
        const releases = releasesOn(when)

        if ((releases === 'manual' || releases === 'drain') && input.readyHead !== undefined)
          return {
            status: 'not_due',
            reason: `Release runs ${releases === 'manual' ? 'only when a person, a Schedule or a Loop starts it' : 'once for the merges that wait, when no Run is landing work any more'}, as ${layerWords[when.layer]} says; a ready ChangeRequest does not`
          } satisfies Output

        // A Milestone's or Mission's completion starts the Release it waits for; a merge does not, unless this Run says so.
        if ((releases === 'milestone' || releases === 'mission') && input.releaseScope === undefined)
          return {
            status: 'not_due',
            reason: `Release runs when ${triggerWords[releases]}, as ${layerWords[when.layer]} says; this Run did not override that`
          } satisfies Output

        const epic = epicOf(input)

        // Under epic delivery a sub-task's work reaches the default branch only with its epic's ChangeRequest.
        if (epic !== undefined && !epic.done)
          return {
            status: 'not_due',
            reason: `Its Task lands on ${epic.branch}, as ${deliveryLayerWords[input.deliversTo?.layer ?? 'workspace']} says; Release runs once epic ${epic.key} merges into ${epic.defaultBranch}`
          } satisfies Output

        // Its tag is out already: tagging it again would only find it taken, so the Release goes on to deploy it.
        if (input.continues !== undefined) {
          const plan = yield* resolveDeployPlan(input)

          if (plan.deploy) yield* claimDeployTarget(plan.target)

          return yield* deployPublished(input.continues, plan)
        }

        const target = landTarget(input, () => context.repository?.defaultBranch)

        const source =
          target === undefined
            ? undefined
            : (context.baseBranch?.branch ?? input.branch ?? context.repository?.defaultBranch)

        if (target !== undefined && source === undefined)
          return yield* new StepFailed({ step: 'land', reason: 'The Run has no base branch to land' })

        const lands = source === undefined || target === undefined || source === target ? undefined : { source, target }

        const resumed = input.drafted
        const scope = input.releaseScope === undefined ? undefined : { releaseScope: input.releaseScope }

        // The commit the gate proved: never the branch head read again later. A draft's revision is proved again, as
        // anything that starts Release can name one.
        const toProve = resumed?.revision ?? input.revision
        const speculativeRevision = resumed === undefined ? input.revision : undefined

        const runGate = gate(toProve === undefined ? {} : { revision: toProve }).pipe(
          Effect.catchTags({
            GateFailed: failed => Effect.succeed(failed),
            ServicesNotStarted: unstarted => Effect.succeed(unstarted)
          })
        )

        const runSpeculative = (revision: string) =>
          Effect.gen(function* () {
            const cutResult = yield* cutting({
              input,
              revision,
              ...(lands === undefined ? undefined : { on: lands.target })
            })

            if (cutResult._tag !== 'Cut' || input.stopAfter === 'notes')
              return { first: cutResult, draft: undefined } as const

            const draft = yield* notes({ cut: cutResult, revision, ...scope })

            return { first: cutResult, draft } as const
          })

        const [proved, spec] =
          speculativeRevision === undefined
            ? [yield* runGate, undefined]
            : yield* Effect.all([runGate, Effect.result(runSpeculative(speculativeRevision))], {
                concurrency: 'unbounded'
              })

        if (proved._tag === 'GateFailed')
          return { status: 'gate_failed', reason: proved.reason, revision: proved.revision } satisfies Output

        if (proved._tag === 'ServicesNotStarted')
          return {
            status: 'services_not_started',
            reason: proved.reason,
            ...(proved.revision === undefined ? undefined : { revision: proved.revision })
          } satisfies Output

        const gated = proved.revision

        yield* claim('repository', { resource: releaseResource(input, context), takeOverOwnLoop: true, keep: 'run' })

        const specResult =
          spec !== undefined && gated === speculativeRevision ? yield* Effect.fromResult(spec) : undefined

        const first =
          resumed === undefined
            ? specResult !== undefined
              ? specResult.first
              : yield* cutting({
                  input,
                  revision: gated,
                  ...(lands === undefined ? undefined : { on: lands.target })
                })
            : new Cut({
                tag: resumed.tag,
                previousTag: resumed.previousTag,
                ...(resumed.bump === undefined ? undefined : { bump: resumed.bump }),
                changeRequests: resumed.changeRequests,
                unlinked: resumed.unlinked,
                ...(resumed.truncated === undefined ? undefined : { truncated: resumed.truncated })
              })

        if (first._tag !== 'Cut')
          return input.stopAfter === 'notes'
            ? uncut(first, { revision: gated })
            : yield* uncutOrHeld(first, { revision: gated }, lands?.target)

        let picked = first
        contents = picked.changeRequests
        let tag = picked.tag
        let previousTag = picked.previousTag ?? undefined
        let recordedPrevious: string | null | undefined = picked.previousTag
        let squashed = false

        const recordNotes = (name: string, drafted: Notes) =>
          artifact(name, {
            kind: 'release_notes',
            title: drafted.title,
            text: drafted.notes,
            data: {
              tag,
              ...(previousTag === undefined ? undefined : { previousTag }),
              changeRequests: picked.changeRequests,
              ...(squashed ? { squashed } : undefined),
              ...(input.releaseScope === undefined ? undefined : { shipped: shippedScope(input.releaseScope) })
            }
          })

        // What an approval still lands: nothing once `land` ran.
        let landing = lands

        /** Drafts the notes, unless `given`, and asks until they are approved, redrafting each edit; or the rejection. */
        const drafting = (from: Cut, revision: string, intro?: string, given?: Notes) =>
          Effect.gen(function* () {
            let draft: Notes = given ?? (yield* notes({ cut: from, revision, ...scope }))

            for (;;) {
              const answer = yield* approve({
                tag: from.tag,
                notes: draft.notes,
                ...(intro === undefined ? undefined : { intro }),
                ...(landing === undefined ? undefined : { lands: landing }),
                ...(input.review === undefined || revision !== gated ? undefined : { review: input.review }),
                head: revision,
                previousTag: from.previousTag,
                changeRequests: from.changeRequests,
                ...(input.releaseScope === undefined
                  ? undefined
                  : { tasks: input.releaseScope.tasks.map(task => ({ key: task.key, title: task.title })) })
              }).pipe(Effect.catchTag('Rejected', rejected => Effect.succeed(rejected)))

              if (answer._tag === 'Approved') return { outcome: 'approved', draft } as const

              if (answer._tag === 'Rejected') return { outcome: 'rejected', reason: answer.reason, draft } as const

              draft = yield* notes({
                cut: from,
                revision,
                ...scope,
                redraft: { drafted: { title: draft.title, notes: draft.notes }, edit: answer.edit }
              })
            }
          })

        const rejectedAs = (name: string, rejected: { readonly reason: string; readonly draft: Notes }) =>
          Effect.map(
            recordNotes(name, rejected.draft),
            kept =>
              ({
                status: 'rejected',
                reason: rejected.reason,
                tag,
                notesArtifactId: kept.artifactId
              }) satisfies Output
          )

        if (resumed === undefined && input.stopAfter === 'notes') {
          const draft = yield* notes({ cut: picked, revision: gated, ...scope })

          return {
            status: 'drafted',
            reason: `${tag} is gated at ${gated} and its notes drafted; nothing is tagged until a Release goes on from approve with them`,
            tag,
            revision: gated,
            drafted: {
              tag,
              revision: gated,
              previousTag: picked.previousTag,
              ...(picked.bump === undefined ? undefined : { bump: picked.bump }),
              changeRequests: picked.changeRequests,
              unlinked: picked.unlinked,
              ...(picked.truncated === undefined ? undefined : { truncated: picked.truncated }),
              title: draft.title,
              notes: draft.notes,
              ...(lands === undefined ? undefined : { lands })
            }
          } satisfies Output
        }

        const readyCheck = yield* preDraftDeployReady(input)
        const hindered = readyCheck === undefined ? undefined : yield* deployHindrance(readyCheck)

        if (hindered !== undefined)
          return { status: 'deploy_not_ready', reason: hindered.reason, revision: gated } satisfies Output

        const approvedByCaller =
          resumed !== undefined && input.approvedByCaller === true && context.startedBy.kind === 'run'

        const firstDraft = approvedByCaller
          ? ({ outcome: 'approved', draft: { title: resumed.title, notes: resumed.notes } } as const)
          : yield* drafting(
              picked,
              gated,
              undefined,
              resumed !== undefined ? { title: resumed.title, notes: resumed.notes } : specResult?.draft
            )

        if (firstDraft.outcome === 'rejected') return yield* rejectedAs('release-notes', firstDraft)

        let drafted = firstDraft.draft
        let notesRecord = yield* recordNotes('release-notes', drafted)
        let revision = gated
        let landed: Partial<Output> = {}

        if (lands !== undefined) {
          const delivered = yield* landStep({
            ...lands,
            gated,
            ...(input.repoBindingId === undefined ? undefined : { repoBindingId: input.repoBindingId })
          }).pipe(Effect.catchTag('NotLanded', notLanded => Effect.succeed(notLanded)))

          landing = undefined

          if (delivered._tag === 'NotLanded')
            return {
              status: 'not_mergeable',
              reason: `${lands.source} did not land on ${lands.target}, so nothing was tagged: ${delivered.reason}`,
              tag,
              notesArtifactId: notesRecord.artifactId,
              revision: gated,
              ...(delivered.changeRequest === undefined ? undefined : { landed: delivered.changeRequest })
            } satisfies Output

          revision = delivered.revision
          squashed = delivered._tag === 'Landed' && delivered.squashed === true
          const landedBy = delivered._tag === 'Landed' ? delivered.changeRequest?.id : undefined

          landed = {
            ...(delivered._tag === 'Landed' && delivered.changeRequest !== undefined
              ? { landed: delivered.changeRequest }
              : undefined),
            ...(squashed ? { squashed: true } : undefined)
          }

          if (revision !== gated) {
            // The merge can reach tags the gated head does not, so the version is cut again at what is tagged.
            const atMerge = yield* cutting({ input, revision })

            if (atMerge._tag !== 'Cut')
              return yield* uncutOrHeld(
                atMerge,
                { notesArtifactId: notesRecord.artifactId, revision, ...landed },
                lands.target
              )

            // The merge lists the ChangeRequest that landed the branch, which the gated head could not.
            const idsOf = (from: Cut) => from.changeRequests.map(change => change.id).filter(id => id !== landedBy)

            // Of what the merge adds to the gated head, the landing ChangeRequest's own is a merge commit, a squash,
            // both, or nothing for a fast-forward. Anything else is other work, even where no ChangeRequest shows it.
            const addsWork = (added: Comparison) =>
              added.truncated === true ||
              added.ahead.commits > 2 ||
              added.ahead.unlinked > 0 ||
              added.ahead.changeRequests.some(change => change.id !== landedBy)

            // A merge commit over a squash is kept only when the target it merged into held nothing the draft lacked.
            const targetMoved = Effect.map(
              compare('merge:target', { base: gated, head: `${revision}^1` }),
              moved => moved.truncated === true || moved.ahead.commits > 0
            )

            const mergeAddsWork = compare('merge:added', { base: gated, head: revision }).pipe(
              Effect.flatMap(added =>
                addsWork(added) ? Effect.succeed(true) : added.ahead.commits === 2 ? targetMoved : Effect.succeed(false)
              ),
              Effect.catchTag('StepFailed', () => Effect.succeed(true))
            )

            const sameContents =
              atMerge.previousTag === picked.previousTag &&
              JSON.stringify(idsOf(atMerge)) === JSON.stringify(idsOf(picked)) &&
              !(yield* mergeAddsWork)

            const recordedAgain =
              atMerge.tag !== tag || JSON.stringify(atMerge.changeRequests) !== JSON.stringify(picked.changeRequests)

            const approvedTag = tag

            picked = atMerge
            contents = atMerge.changeRequests
            tag = atMerge.tag
            previousTag = atMerge.previousTag ?? undefined
            recordedPrevious = atMerge.previousTag

            if (sameContents) {
              drafted = {
                title: renameTag(drafted.title, approvedTag, tag),
                notes: renameTag(drafted.notes, approvedTag, tag)
              }

              if (recordedAgain || squashed) notesRecord = yield* recordNotes('release-notes:merged', drafted)
            } else {
              const redrafted = yield* drafting(
                picked,
                revision,
                `${lands.source} landed on ${lands.target} at ${revision}, which holds other changes${atMerge.previousTag === null ? '' : ` since ${atMerge.previousTag}`} than the notes approved for ${approvedTag}, so they were drafted again. `
              )

              if (redrafted.outcome === 'rejected')
                return { ...(yield* rejectedAs('release-notes:merged', redrafted)), revision, ...landed }
              drafted = redrafted.draft
              notesRecord = yield* recordNotes('release-notes:merged', drafted)
            }
          } else if (squashed) notesRecord = yield* recordNotes('release-notes:merged', drafted)
        }

        let plan: DeployPlan = yield* resolveDeployPlan(input)

        if (plan.deploy) yield* claimDeployTarget(plan.target)

        // An approval or a landing can take days, so the agent is looked at again right before each tag.
        const publishing = () =>
          Effect.gen(function* () {
            if (plan.deploy) {
              const hinderedSince = yield* deployHindrance({
                target: plan.target,
                ...(plan.promote === undefined ? undefined : { promote: plan.promote })
              })

              if (hinderedSince !== undefined) return hinderedSince
            }

            return yield* publish({
              tag,
              revision,
              title: drafted.title,
              notes: drafted.notes,
              ...(input.prerelease === undefined ? undefined : { prerelease: true }),
              ...(recordedPrevious === undefined ? undefined : { previousTag: recordedPrevious }),
              ...(lands === undefined ? undefined : { branch: lands.target }),
              ...(squashed ? { squashed: true } : undefined)
            }).pipe(
              Effect.catchTags({
                TagTaken: taken => Effect.succeed(taken),
                Rejected: rejected => Effect.succeed(rejected)
              })
            )
          })

        // The forge holds the tag at another revision, and the Version Scheme gives no other to take.
        const versionTaken = (taken: TagTaken) =>
          ({
            status: 'version_taken',
            reason: `${tag} is tagged where ${revision} does not reach it, and no other version is free: ${taken.reason}`,
            tag,
            notesArtifactId: notesRecord.artifactId,
            revision,
            ...landed
          }) satisfies Output

        let approved = { tag, previousTag, title: drafted.title, notes: drafted.notes }
        const scoped = input.tag === undefined && input.releaseScope !== undefined

        let released = yield* publishing()

        // A tag is never moved, so one tagged first, outside the Releases the repository's claim orders, gives way to
        // the next tag the Version Scheme gives; one it gives again has no next.
        for (let round = 2; released._tag === 'TagTaken'; round++) {
          const taken = released

          if (!scoped && taken.releasedByOther)
            return yield* alreadyReleased(
              { tag, taggedAt: revision, reason: `${tag} is already released at ${revision} outside this Run` },
              { notesArtifactId: notesRecord.artifactId, ...landed },
              { branch: lands?.target, previousTag: recordedPrevious }
            )

          const bump = picked.bump

          if (bump === undefined || round > 20) return versionTaken(taken)

          const mission = missionOf(input)

          const again = yield* (yield* schemeOf(input)).versions({
            step: `version:tag:${round}`,
            revision,
            ...(input.prerelease === undefined ? undefined : { prerelease: input.prerelease }),
            ...(input.prefix === undefined ? undefined : { prefix: input.prefix }),
            ...(mission === undefined ? undefined : { project: mission })
          })

          // The notes were approved for the range since the previous version, and nothing newer may already hold it.
          const rangeMoved =
            again !== undefined &&
            (again.previous?.tag !== approved.previousTag || (!scoped && again.containedIn !== undefined))

          if (rangeMoved) {
            // The approved notes describe the range the recut replaced, so the Output does not cite them.
            contents = undefined
            const recut = yield* cutting({ input, revision })

            if (recut._tag !== 'Cut') return yield* uncutOrHeld(recut, { tag, revision, ...landed }, lands?.target)

            if (recut.tag === tag) return versionTaken(taken)

            picked = recut
            contents = picked.changeRequests
            tag = picked.tag
            previousTag = picked.previousTag ?? undefined
            recordedPrevious = picked.previousTag

            const redrafted = yield* drafting(
              picked,
              revision,
              `${approved.tag} was tagged elsewhere, and ${picked.previousTag ?? 'a version'} was tagged at an ancestor of ${revision} after the notes were approved, so they were drafted again. `
            )

            if (redrafted.outcome === 'rejected')
              return { ...(yield* rejectedAs(`release-notes:tag:${round}`, redrafted)), revision, ...landed }
            drafted = redrafted.draft
            notesRecord = yield* recordNotes(`release-notes:${round}`, drafted)
            approved = { tag, previousTag, title: drafted.title, notes: drafted.notes }

            const settled = plan
            plan = yield* planApprovedAgain(`grant-order:${round}`, settled, input)

            if (plan !== settled) {
              if (settled.deploy)
                yield* letGo(`deploy-target:let-go:${round}`, {
                  status: 'granted',
                  resource: `deploy:${settled.target}`
                })

              if (plan.deploy) yield* claimDeployTarget(plan.target, `deploy-target:${round}`)
            }

            released = yield* publishing()
            continue
          }

          const next = again?.next[bump]

          if (next === undefined)
            return {
              status: 'version_taken',
              reason: again === undefined ? 'No version to release' : takenWords(again, bump, revision),
              tag,
              notesArtifactId: notesRecord.artifactId,
              revision,
              ...landed
            } satisfies Output

          if (next === tag) return versionTaken(taken)

          tag = next
          previousTag = again?.previous?.tag
          recordedPrevious = again === undefined ? undefined : (previousTag ?? null)
          // Only the tag changes from what was approved, so nothing is published unreviewed.
          drafted = {
            title: renameTag(approved.title, approved.tag, tag),
            notes: renameTag(approved.notes, approved.tag, tag)
          }
          notesRecord = yield* recordNotes(`release-notes:${round}`, drafted)
          released = yield* publishing()
        }

        if (released._tag === 'DeployNotReady')
          return {
            status: 'deploy_not_ready',
            reason: released.reason,
            notesArtifactId: notesRecord.artifactId,
            revision,
            ...landed
          } satisfies Output

        if (released._tag === 'Rejected')
          return {
            status: 'rejected',
            reason: released.reason,
            tag,
            notesArtifactId: notesRecord.artifactId,
            revision,
            ...landed
          } satisfies Output

        const published = released

        yield* letGo('repository:let-go', { status: 'granted', resource: releaseResource(input, context) })

        return yield* deployPublished(
          {
            tag,
            revision: published.revision,
            url: published.url,
            notesArtifactId: notesRecord.artifactId,
            squashed,
            ...(previousTag === undefined ? undefined : { previousTag })
          },
          plan,
          landed
        )
      }).pipe(
        Effect.flatMap(output =>
          Effect.map(runContext, ({ releaseTrigger }): Output => ({
            ...output,
            releaseWhen: releaseTrigger,
            ...(contents === undefined ? undefined : { changeRequests: contents }),
            ...(input.deliversTo === undefined ? undefined : { deliversTo: input.deliversTo }),
            ...(input.releaseScope === undefined ? undefined : { shipped: shippedScope(input.releaseScope) })
          }))
        ),
        Effect.provide(Layer.mergeAll(versioning.versionScheme ?? Layer.empty, versioning.bumpPolicy ?? Layer.empty))
      )
    }
  })

export default releaseWith()
