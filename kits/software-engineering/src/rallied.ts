import {
  agent,
  call,
  changedSurfaces,
  type Disputed,
  isBlocking,
  LoopOutcome,
  type LoopServices,
  Measurement,
  MergedFinding,
  phase,
  rallyStop,
  Rebuttal,
  RebuttalVerdict,
  runFileRoom,
  settleRound,
  type SettledRound,
  step,
  type StepError,
  stepName,
  syncBase,
  taskCriteria,
  testsNotRunReasons,
  verify,
  VerifyResult
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as SchemaTransformation from 'effect/SchemaTransformation'
import {
  brokenChecks,
  checkFindings,
  codeFindings,
  isCheckFinding,
  scopeFindings,
  unsettledIds,
  withoutOutput
} from './change-request-body'
import { Conclusion, conclusionClaims, revisedConclusionGuidance } from './conclusion'
import { blockingCount } from './convergence'
import { isCriterionOf, sameCriteria } from './current-criteria'
import { Look, shownIn, SurfaceLook, surfaceLooked, surfaceRebuttalsJudged, surfacesChanged } from './look'
import { OutOfScopeFinding } from './out-of-scope'
import review, { basisNote } from './review'
import { ReviewedScope } from './reviewed-scope'
import {
  changedCheck,
  ranNoTest,
  Rebinding,
  rebindPrompt,
  rebound,
  relocated,
  runningCheck,
  setUpWith
} from './reproducing-test'
import { verifyPastOverload } from './runner-stopped'
import { SuggestedCheck } from './suggested-check'
import { ChangeRequestSummary, OneSentence, Reason, ShortStatement } from './text-limits'

const FixRebuttal = Schema.Struct({ ...Rebuttal.fields, reason: Reason })

const FixOrRebuttal = Schema.Struct({
  summary: ChangeRequestSummary,
  claims: Schema.Array(ShortStatement),
  rebuttals: Schema.Array(FixRebuttal)
})

const FixOnly = Schema.Struct({ summary: OneSentence })

const fixPrompt = (settled: SettledRound, guidance: string | undefined, look: readonly SurfaceLook[] = []) => {
  const findingLine = (finding: MergedFinding) =>
    `- **${finding.severity}** \`${finding.id}\` ${finding.detail}${basisNote(finding)}${shownIn(look, finding)}`

  const disputeLine = ({ finding, rebuttal }: Disputed) => `${findingLine(finding)}\n  You rebutted: ${rebuttal.reason}`

  const checks = settled.open.filter(finding => isCheckFinding(finding.id))

  const findings = settled.open.filter(finding => !isCheckFinding(finding.id) && isBlocking(finding))

  const disputes = settled.standing.filter(entry => isBlocking(entry.finding))

  return [
    ...(guidance === undefined ? [] : [`${guidance}\n`]),
    ...(checks.length === 0
      ? []
      : [
          'These checks fail on your head and are not known to fail on the base. Only the check passing closes one. If you are sure the change did not cause it, such as a flaky test, rebut it with your reason: the ChangeRequest reports that as your claim and the check stays open. If you change nothing, a check runs again only when it reads the target branch; when only these are open and they fail as you were shown, the rally ends.',
          ...checks.map(findingLine),
          'Read the full output of a failed check with the Kitman tool check_output, by its name.'
        ]),
    ...(findings.length === 0
      ? []
      : [
          'The review found these. Fix each, or rebut it with your reason if it is wrong; reviewers judge the rebuttals next round.',
          ...findings.map(findingLine)
        ]),
    ...(disputes.length === 0
      ? []
      : [
          'The reviewers rejected your rebuttal of these. Fix each, or rebut it again with a better reason; one you leave stays a dispute for a person to settle.',
          ...disputes.map(disputeLine)
        ])
  ].join('\n')
}

const blockingPrompt = (settled: SettledRound, intro = 'The review found these. Fix each.') =>
  [intro, ...settled.open.filter(isBlocking).map(finding => `- ${finding.id}: ${finding.detail}`)].join('\n\n')

const onlyChecksBlock = (settled: SettledRound) => unsettledIds(settled).every(isCheckFinding)

const Dispute = Schema.Struct({ finding: MergedFinding, rebuttal: Rebuttal })

const rally = {
  /** Less what its checks printed, which its verify Step's entry holds: a journal entry is at most 256 KiB. */
  head: VerifyResult,
  /** The last round that reviewed. */
  round: Schema.Int,
  /** The highest Loop round launched, when a later fix or review ran past `round` (as on `SameEvidence`). */
  lastRound: Schema.optionalKey(Schema.Int),
  /** That round's findings: open, withdrawn by the reviewers, and disputes that stand. */
  settled: Schema.Struct({
    open: Schema.Array(MergedFinding),
    withdrawn: Schema.Array(Dispute),
    standing: Schema.Array(Dispute)
  }),
  /** The last Review's judgement of the scope, when it made one. */
  scope: Schema.optionalKey(ReviewedScope),
  /** The Task's acceptance criteria as Kitman read them just before the last Review, when the rally reads them. */
  criteria: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The Reviews' findings kept apart as out of scope, as the last one left them. */
  outOfScope: Schema.Array(OutOfScopeFinding),
  /** Each Review round's blocking count, first to last, which decides whether a Rebuild may follow. */
  blockingCounts: Schema.Array(Schema.Int),
  /** The Step of the last Review, which an approval of `head` names as its `review`. */
  review: Schema.String,
  /** The claims given and those of each fix. */
  claims: Schema.Array(Schema.String),
  /** The rounds that could not merge the target in, since the last one that could. */
  conflicts: Schema.Array(Schema.String),
  /** The reproducing check as last bound, when the rally was given one. */
  reproducing: Schema.optionalKey(SuggestedCheck),
  /** The conclusion as last revised, when the rally was given one. */
  conclusion: Schema.optionalKey(Conclusion),
  /** What the last round's Look came to at each Surface the change touches, when it touches one. */
  look: Schema.optionalKey(Schema.Array(SurfaceLook))
}

/** Nothing blocks. */
export class Settled extends Schema.TaggedClass<Settled>()('Settled', rally) {}

/** The reviewers rejected a rebuttal of a blocking finding. */
export class DisputeStands extends Schema.TaggedClass<DisputeStands>()('DisputeStands', rally) {}

/**
 * A round found the same blocking findings as the one before it, or a fix left the tree as it was, with only checks open
 * and nothing rebutted.
 */
export class FindingsReturned extends Schema.TaggedClass<FindingsReturned>()('FindingsReturned', rally) {}

/** The last round left findings that block. */
export class RoundCap extends Schema.TaggedClass<RoundCap>()('RoundCap', rally) {}

/** No base was given and no base sync said which target commit it merged, so a review would have nothing fixed to diff against. */
export class BaseUnpinned extends Schema.TaggedError<BaseUnpinned>()('BaseUnpinned', {
  message: Schema.String
}) {}

/** An `afterFix` ends the rally with this, before another review; `reason` is the caller's own. */
export class Halted extends Schema.TaggedError<Halted>()('Halted', {
  reason: Schema.String,
  message: Schema.String,
  /** What it measured, when that is why. */
  measurement: Schema.optionalKey(Measurement)
}) {}

type AfterFix = Effect.Effect<VerifyResult | void, Halted | StepError, LoopServices>

/** An Effect has no JSON, so the journal and the manifest hold null for it. */
const AfterFix = Schema.declare((value): value is AfterFix => Effect.isEffect(value), {
  toCodecJson: () =>
    Schema.link<AfterFix>()(
      Schema.Null,
      SchemaTransformation.transform({ decode: (): AfterFix => Effect.void, encode: () => null })
    )
})

const given = {
  base: Schema.optional(Schema.String).annotate({
    description: "What each Review diffs against; the target's commit the round merged in when left out."
  }),
  target: Schema.optional(Schema.String).annotate({
    description: 'The branch to merge in before each review; the default branch when left out.'
  }),
  outcome: Schema.optional(LoopOutcome).annotate({ description: 'The Outcome the change must prove.' }),
  claims: Schema.Array(Schema.String).annotate({
    description: 'What the change is claimed to do so far, for Review to check.'
  }),
  suggested: Schema.Array(SuggestedCheck).annotate({
    description: 'Checks to run when the repository resolves none.'
  }),
  extra: Schema.optional(Schema.Array(SuggestedCheck)).annotate({
    description: "Checks to run on every head besides the repository's own, such as a bug's reproducing check."
  }),
  reproducing: Schema.optional(SuggestedCheck).annotate({
    description:
      "The bug's reproducing check, also in `extra`, which runs one test: the fixer re-binds it when it renames or moves that test, each fix is refused when it runs no test there, on a head where it runs no test the fixer is asked to re-bind it once before the round is refused, and where the checkout lacks its test runner a person is asked to set it up."
  }),
  conclusion: Schema.optional(Conclusion).annotate({
    description:
      "An investigation's conclusion, which each Review checks as a claim and the fixer gives anew when a fix changes it. Not given with `reproducing`, which only a bug has."
  }),
  fixer: Schema.String.annotate({
    description: "The Loop's name for the agent that fixes or rebuts, and settles a conflict merging the target in."
  }),
  reviewed: Schema.optional(Schema.String).annotate({
    description: 'The head an earlier review read, whose fix the first round reviews.'
  }),
  earlier: Schema.optional(Schema.Array(MergedFinding)).annotate({
    description: "That earlier review's open findings, which the first round checks."
  }),
  verified: Schema.optional(VerifyResult).annotate({
    description:
      'A head the caller verified, which the first round reviews as it is: it merges no target in and verifies nothing, so `base` is required.'
  }),
  deliveredBy: Schema.optional(Schema.String).annotate({
    description: "The ChangeRequest the change delivers, for Review to read its Task's Out of scope list."
  }),
  outOfScopeFindings: Schema.optional(Schema.Array(OutOfScopeFinding)).annotate({
    description: "Earlier reviews' findings kept apart as out of scope."
  }),
  unmetCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'The acceptance criteria the implementer answered not met, for the scope seat to judge.'
  }),
  metCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'The acceptance criteria the implementer answered met.'
  }),
  afterMergeCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description: 'The acceptance criteria the implementer answered can only be seen once merged.'
  }),
  unsplitCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      'The acceptance criteria the implementer answered split that no Task took, which each Review judges, with or without an Out of scope list.'
  }),
  scope: Schema.optional(ReviewedScope).annotate({
    description: "That earlier review's scope judgement, which the first round judges again."
  }),
  answeredCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The Task's acceptance criteria as Kitman read them when the implementer answered them. With it, each round reads them again before its Review, which judges them as the Task has them then."
  }),
  judgedCriteria: Schema.optional(Schema.Array(Schema.String)).annotate({
    description:
      "The Task's acceptance criteria the earlier review that gave `earlier` and `scope` judged; when the Task has others now, the first round judges them afresh."
  }),
  look: Schema.optional(Look).annotate({
    description:
      'Looks at each Surface the change touches, beside each Review, at the commits the round pinned; no Look when left out. The calling Loop needs the `surfaces` capability.'
  })
}

const Conflict = Schema.Struct({ files: Schema.Array(Schema.String), reason: Schema.String })

const headRead = {
  head: VerifyResult,
  /** The reproducing check the fixer re-bound to its test, as it ran no test on the head. */
  rebound: Schema.optionalKey(SuggestedCheck),
  /** Why the round could not merge the target in. */
  conflict: Schema.optionalKey(Conflict)
}

export class Reviewed extends Schema.TaggedClass<Reviewed>()('Reviewed', {
  ...headRead,
  findings: Schema.Array(MergedFinding),
  verdicts: Schema.Array(RebuttalVerdict),
  scope: Schema.optionalKey(ReviewedScope),
  outOfScopeFindings: Schema.optionalKey(Schema.Array(OutOfScopeFinding)),
  /** The Task's acceptance criteria as Kitman read them just before the Review. */
  criteria: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The Review's Step. */
  review: Schema.String,
  looked: Schema.optionalKey(
    Schema.Struct({
      /** The Surfaces whose earlier findings this Look ends or raises again. */
      settles: Schema.Array(Schema.String),
      look: Schema.Array(SurfaceLook),
      /** Verdicts from the looker on rebuttals of findings on reused Surfaces. */
      verdicts: Schema.optionalKey(Schema.Array(RebuttalVerdict))
    })
  )
}) {}

/** The head is the base, so there is no change to review; `reverted` when a fix in a later round returned it there. */
export class Unchanged extends Schema.TaggedClass<Unchanged>()('Unchanged', {
  head: VerifyResult,
  reverted: Schema.Boolean
}) {}

/** The head's tree and evidence are those of the head `known`, so a review would judge the same change. */
export class SameEvidence extends Schema.TaggedClass<SameEvidence>()('SameEvidence', headRead) {}

/** Two checks can print the same, so a failure is its check's and what it printed. */
const ShownFailure = Schema.Struct({ id: Schema.String, detail: Schema.String })

type ShownFailure = typeof ShownFailure.Type

const Known = Schema.Struct({
  head: VerifyResult,
  /** What the fixer was told of each check that failed. */
  shown: Schema.Array(ShownFailure)
})

const unshownFailure = (head: VerifyResult, shown: readonly ShownFailure[]) =>
  checkFindings(head).some(({ id, detail }) => !shown.some(failure => failure.id === id && failure.detail === detail))

const isSameEvidence = ({ head: before, shown }: typeof Known.Type, now: VerifyResult) => {
  const read = (head: VerifyResult) =>
    JSON.stringify([head.tree, brokenChecks(head).map(check => check.name), testsNotRunReasons(head)])

  return read(before) === read(now) && !unshownFailure(now, shown)
}

type Check = typeof SuggestedCheck.Type

/** What a Review is told of the checks on its head: what they found, or that they run beside it. */
type Checked = {
  readonly failing?: readonly string[]
  readonly notRun?: readonly string[]
  readonly verifying?: true
}

/**
 * The head with its reproducing check re-bound by the fixer to its one test, or verified again with its `others` once
 * set up, when it ran no test there.
 */
const reboundHead = (
  verifiedHead: VerifyResult,
  reproducing: Check,
  fixer: string,
  others: { readonly suggested: readonly Check[]; readonly extra?: readonly Check[] }
) =>
  Effect.gen(function* () {
    if (!ranNoTest(verifiedHead, reproducing)) return { head: verifiedHead, rebound: undefined }

    let head = verifiedHead
    const setUpHead = setUpWith({ tier: 'inner', revision: head.revision, ...others })

    const { check, verified } = yield* relocated(
      'reviewed',
      reproducing,
      `the head tree ${head.tree}`,
      head,
      (name, prompt) => agent(fixer)(name, { prompt, output: Rebinding }),
      (_, again) => verify('verify-rebound', { revision: head.revision, checks: [], extra: [again] }),
      (prompt, again) =>
        Effect.tap(setUpHead(prompt, again), ran =>
          Effect.sync(() => {
            if (ran._tag === 'RanAgain') head = ran.verified
          })
        )
    )

    const run = verified.checks.find(entry => entry.name === check.name)
    const checks = head.checks.map(entry => (entry.name === check.name && run !== undefined ? run : entry))

    return {
      head: { ...head, checks, passed: checks.every(entry => entry.status === 'passed' || entry.preExisting) },
      rebound: changedCheck(reproducing, check)
    }
  })

/** A Look that captured nothing of a Surface ends no finding on it. */
const endsFindings = ({ outcome }: SurfaceLook) =>
  outcome !== 'no-targets' && outcome !== 'no-capture' && outcome !== 'unsupported'

/**
 * Looks at each of `changed`, the Surfaces the change touches between the two commits the round pinned. The room left
 * for Run Files is shared between them and the rounds to come, with a round's worth kept for a review after the rally.
 */
const lookedAt = (
  { described, looker }: typeof Look.Type,
  changed: readonly string[],
  {
    from,
    to,
    earlier,
    roundsLeft
  }: {
    readonly from: string
    readonly to: string
    readonly earlier: readonly MergedFinding[]
    readonly roundsLeft: number
  }
) =>
  Effect.gen(function* () {
    const room = yield* runFileRoom('look-room')
    const files = Math.floor(room.files / (roundsLeft + 1) / changed.length)

    return yield* Effect.forEach(changed, name =>
      surfaceLooked({
        surface: name,
        described: { ...described, surfaces: described.surfaces.filter(candidate => candidate.name === name) },
        looker,
        from,
        to,
        files,
        open: earlier.filter(({ subject }) => subject?.surface === name)
      })
    )
  })

/**
 * One round of a rally before its fix: merges the target in, then verifies the head and has it reviewed side by side.
 * The Review waits for the checks only on a head the Runner did not name, or that the last round read, whose evidence
 * decides whether there is anything to review. It runs the repository's `inner` checks alone: its pipeline and other
 * `gate` checks run once, before the change lands. With `look` it looks at the Surfaces the change touches, beside the
 * Review, once the head is verified.
 */
export const reviewed = step('reviewed', {
  payload: {
    ...given,
    round: Schema.Int,
    maxRounds: Schema.optional(Schema.Int).annotate({ description: 'The rounds the rally has before it stops.' }),
    loopRound: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
      description: 'The Loop round number for the Review; `round` when left out.'
    }),
    rebuttals: Schema.Array(Rebuttal).annotate({ description: 'For the reviewers to judge.' }),
    previousLook: Schema.optional(Schema.Array(SurfaceLook)).annotate({
      description: 'The last round’s Look results, reused for Surfaces untouched since the commit each looked at.'
    }),
    known: Schema.optional(Known).annotate({
      description:
        'A head already reviewed, and what the fixer was told of its failing checks; a head with its tree and evidence, and no failure the fixer was not told of, is not reviewed again.'
    })
  },
  success: Schema.Union([Reviewed, SameEvidence, Unchanged]),
  error: BaseUnpinned,
  run: payload =>
    Effect.gen(function* () {
      const {
        base,
        target,
        outcome,
        claims,
        suggested,
        extra,
        reproducing,
        fixer,
        earlier = [],
        verified,
        rebuttals,
        deliveredBy,
        outOfScopeFindings = [],
        answeredCriteria,
        judgedCriteria,
        conclusion
      } = payload

      // Reviewers see what will merge; a conflict the fixer cannot settle is left unsettled, not hidden.
      const synced =
        verified === undefined
          ? yield* syncBase('sync', { agent: fixer, ...(target === undefined ? undefined : { target }) })
          : undefined

      // The synced commit is pinned, so a target that moves during the round does not move what is reviewed.
      const reviewBase = base ?? synced?.base
      const reviewRound = payload.loopRound ?? payload.round

      if (reviewBase === undefined)
        return yield* new BaseUnpinned({
          message:
            verified === undefined
              ? `The Runner did not report which commit of ${target ?? 'the default branch'} it merged in round ${reviewRound}, so there is no base to review against; update the Runner`
              : 'A head the caller verified is reviewed with no target merged in, so it needs a base to review against'
        })

      const reviewing = (head: string, checked: Checked) =>
        Effect.gen(function* () {
          // A person may edit the Task's criteria while the rally runs, so the Review judges them as the Task has them now.
          const criteria =
            answeredCriteria === undefined && judgedCriteria === undefined
              ? undefined
              : (yield* taskCriteria('criteria')).acceptanceCriteria

          const answersEdited =
            criteria !== undefined && answeredCriteria !== undefined && !sameCriteria(answeredCriteria, criteria)

          const judgedEdited =
            criteria !== undefined && judgedCriteria !== undefined && !sameCriteria(judgedCriteria, criteria)

          const current = (named: readonly string[] = []) =>
            criteria === undefined || !answersEdited ? named : named.filter(item => isCriterionOf(criteria, item))

          const unmetCriteria = current(payload.unmetCriteria)
          const metCriteria = current(payload.metCriteria)
          const afterMergeCriteria = current(payload.afterMergeCriteria)
          const unsplitCriteria = current(payload.unsplitCriteria)
          const judged = judgedEdited ? undefined : payload.scope

          const { findings, verdicts, scope, ...apart } = yield* call('review', review, {
            base: reviewBase,
            head,
            round: reviewRound,
            ...(deliveredBy === undefined ? undefined : { deliveredBy }),
            ...(rebuttals.length === 0 ? undefined : { rebuttals }),
            ...(earlier.length === 0 ? undefined : { earlier }),
            ...(payload.reviewed === undefined ? undefined : { reviewed: payload.reviewed }),
            ...(outOfScopeFindings.length === 0 ? undefined : { outOfScopeFindings }),
            ...(unmetCriteria.length === 0 ? undefined : { unmetCriteria }),
            ...(metCriteria.length === 0 ? undefined : { metCriteria }),
            ...(afterMergeCriteria.length === 0 ? undefined : { afterMergeCriteria }),
            ...(unsplitCriteria.length === 0 ? undefined : { unsplitCriteria }),
            ...(judged === undefined ? undefined : { scope: judged }),
            ...(answersEdited || judgedEdited ? { criteriaEdited: true } : undefined),
            ...(outcome === undefined ? undefined : { outcome }),
            ...checked,
            claims: conclusion === undefined ? claims : [...claims, ...conclusionClaims(conclusion)]
          })

          return {
            findings,
            verdicts,
            ...(scope === undefined ? undefined : { scope }),
            ...(apart.outOfScopeFindings === undefined ? undefined : { outOfScopeFindings: apart.outOfScopeFindings }),
            ...(criteria === undefined ? undefined : { criteria })
          }
        })

      const verifying = () =>
        verifyPastOverload('verify', {
          tier: 'inner',
          ...(synced?.head === undefined ? undefined : { revision: synced.head }),
          suggested,
          ...(extra === undefined ? undefined : { extra }),
          changedSince: reviewBase
        })

      const provenOn = (verifiedHead: VerifyResult) =>
        verified === undefined && reproducing !== undefined
          ? reboundHead(verifiedHead, reproducing, fixer, {
              suggested,
              ...(extra === undefined ? undefined : { extra })
            })
          : Effect.succeed({ head: verifiedHead, rebound: undefined })

      const foundOn = ({ head, rebound }: Effect.Success<ReturnType<typeof provenOn>>) => ({
        head,
        ...(rebound === undefined ? undefined : { rebound }),
        ...(synced?.status === 'conflict' ? { conflict: { files: synced.files, reason: synced.reason } } : undefined)
      })

      // Pinned before anything is selected, so a push or a target that moves changes nothing in this round.
      const looking = (to: string) =>
        Effect.gen(function* () {
          const { look } = payload

          if (look === undefined) return {}

          const previousBySurface = new Map(
            (payload.previousLook ?? []).flatMap(entry =>
              entry.commit === undefined ? [] : [[entry.surface, entry] as const]
            )
          )

          const unseen: (typeof look.described.surfaces)[number][] = []
          const byCommit = new Map<string, (typeof look.described.surfaces)[number][]>()

          for (const declared of look.described.surfaces) {
            const prev = previousBySurface.get(declared.name)

            if (prev?.commit === undefined) {
              unseen.push(declared)
            } else {
              const group = byCommit.get(prev.commit) ?? []

              group.push(declared)
              byCommit.set(prev.commit, group)
            }
          }

          const unseenChanged =
            unseen.length === 0
              ? []
              : yield* changedSurfaces(
                  'changed-surfaces',
                  { ...look.described, surfaces: unseen },
                  { from: reviewBase, to }
                )

          const reusedChangedGroups = yield* Effect.forEach([...byCommit.entries()], ([from, surfaces]) =>
            surfacesChanged({ described: { ...look.described, surfaces }, from, to })
          )

          const changedSet = new Set([...unseenChanged, ...reusedChangedGroups.flat()])
          const changed = look.described.surfaces.map(({ name }) => name).filter(name => changedSet.has(name))

          const reused = look.described.surfaces.flatMap(({ name }) => {
            if (changedSet.has(name)) return []
            const prev = previousBySurface.get(name)

            return prev === undefined ? [] : [prev]
          })

          const disputedReused = reused.flatMap(previous => {
            const open = earlier.filter(({ subject }) => subject?.surface === previous.surface)
            const disputed = rebuttals.filter(rebuttal => open.some(finding => finding.id === rebuttal.findingId))

            return disputed.length === 0 ? [] : [{ previous, open, disputed }]
          })

          const noFresh: readonly SurfaceLook[] = []
          const noVerdicts: readonly RebuttalVerdict[] = []

          const { fresh, verdicts } =
            changed.length === 0 && disputedReused.length === 0
              ? { fresh: noFresh, verdicts: noVerdicts }
              : yield* phase(
                  'Look',
                  Effect.gen(function* () {
                    const fresh =
                      changed.length === 0
                        ? []
                        : yield* lookedAt(look, changed, {
                            from: reviewBase,
                            to,
                            earlier,
                            roundsLeft: Math.max(1, (payload.maxRounds ?? payload.round) - payload.round + 1)
                          })

                    const verdicts = (yield* Effect.forEach(disputedReused, ({ previous, open, disputed }) =>
                      surfaceRebuttalsJudged({
                        surface: previous.surface,
                        described: {
                          ...look.described,
                          surfaces: look.described.surfaces.filter(candidate => candidate.name === previous.surface)
                        },
                        looker: look.looker,
                        previous,
                        to,
                        open,
                        rebuttals: disputed
                      })
                    )).flat()

                    return { fresh, verdicts }
                  })
                )

          const freshBySurface = new Map(fresh.map(entry => [entry.surface, entry]))
          const reusedBySurface = new Map(reused.map(entry => [entry.surface, entry]))

          const looks = look.described.surfaces.flatMap(({ name }) => {
            const entry = freshBySurface.get(name) ?? reusedBySurface.get(name)

            return entry === undefined ? [] : [entry]
          })

          const lookedNames = new Set(looks.map(({ surface }) => surface))

          const untouched = earlier.flatMap(({ subject }) =>
            subject === undefined || lookedNames.has(subject.surface) ? [] : [subject.surface]
          )

          const settles = [...new Set([...looks.filter(endsFindings).map(({ surface }) => surface), ...untouched])]

          return { looked: { settles, look: looks, ...(verdicts.length === 0 ? undefined : { verdicts }) } }
        })

      const seenBefore = (head: VerifyResult) => payload.known !== undefined && isSameEvidence(payload.known, head)

      const reviewsBeside =
        synced?.head !== undefined && synced.head !== reviewBase && synced.head !== payload.known?.head.revision

      const rounds =
        payload.maxRounds === undefined ? undefined : { round: payload.round, maxRounds: payload.maxRounds }

      // The checks and the Review read one commit, so neither waits for the other, and one fix round gets what both find.
      if (reviewsBeside) {
        const [proven, judged] = yield* Effect.all(
          [
            Effect.result(
              Effect.gen(function* () {
                const found = foundOn(yield* phase('Verify', Effect.flatMap(verifying(), provenOn)))

                return { found, look: seenBefore(found.head) ? {} : yield* looking(found.head.revision) }
              })
            ),
            Effect.result(phase('Review', reviewing(synced.head, { verifying: true }), rounds))
          ],
          { concurrency: 'unbounded' }
        )

        const { found, look } = yield* Effect.fromResult(proven)

        // A new commit with the tree the last round reviewed.
        if (seenBefore(found.head)) return new SameEvidence(found)

        return new Reviewed({
          ...found,
          ...(yield* Effect.fromResult(judged)),
          ...look,
          review: yield* stepName('review')
        })
      }

      const checked = yield* phase(
        'Verify',
        Effect.gen(function* () {
          const verifiedHead = verified ?? (yield* verifying())

          // A head back on the base has no reproducing test to re-bind, as when a fix reverted the branch.
          if (verifiedHead.revision === reviewBase) return { isUnchanged: true as const, head: verifiedHead }

          return { isUnchanged: false as const, found: foundOn(yield* provenOn(verifiedHead)) }
        })
      )

      if (checked.isUnchanged) return new Unchanged({ head: checked.head, reverted: payload.round > 1 })

      const { found } = checked

      if (seenBefore(found.head)) return new SameEvidence(found)

      const failing = brokenChecks(found.head).map(check => check.name)
      const notRun = testsNotRunReasons(found.head)

      const [judged, look] = yield* Effect.all(
        [
          Effect.result(
            phase(
              'Review',
              reviewing(found.head.revision, {
                ...(failing.length === 0 ? undefined : { failing }),
                ...(notRun.length === 0 ? undefined : { notRun })
              }),
              rounds
            )
          ),
          Effect.result(looking(found.head.revision))
        ],
        { concurrency: 'unbounded' }
      )

      return new Reviewed({
        ...found,
        ...(yield* Effect.fromResult(judged)),
        ...(yield* Effect.fromResult(look)),
        review: yield* stepName('review')
      })
    })
})

export class Fixed extends Schema.TaggedClass<Fixed>()('Fixed', {
  claims: Schema.Array(Schema.String),
  rebuttals: Schema.Array(Rebuttal),
  /** The reproducing check re-bound by the fixer, as its test was renamed or moved. */
  reproducing: Schema.optionalKey(SuggestedCheck),
  /** The conclusion as the fix changed it. */
  conclusion: Schema.optionalKey(Conclusion)
}) {}

const ConcludingFix = {
  conclusion: Schema.optional(Conclusion).annotate({
    description: 'The whole conclusion, when your fix changed it or its sources; left out otherwise.'
  })
}

const ConcludingFixOrRebuttal = Schema.Struct({ ...FixOrRebuttal.fields, ...ConcludingFix })

const ConcludingFixOnly = Schema.Struct({ ...FixOnly.fields, ...ConcludingFix })

const Rebound = {
  reproducing: Schema.optional(Rebinding).annotate({
    description:
      'The command that runs only the reproducing test now, when you renamed or moved it; left out otherwise.'
  })
}

export const fixed = step('fixed', {
  payload: {
    fixer: given.fixer,
    prompt: Schema.String,
    rebuts: Schema.Boolean.annotate({ description: 'Whether the fixer may rebut a finding instead of fixing it.' }),
    reproducing: given.reproducing,
    conclusion: given.conclusion,
    round: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
      description: 'The Loop round number for the fixer agent Step.'
    })
  },
  success: Fixed,
  run: ({ fixer, prompt, rebuts, reproducing, conclusion, round }) =>
    Effect.gen(function* () {
      const fix = agent(fixer)
      const roundSent = round === undefined ? undefined : { round }

      if (reproducing !== undefined) {
        const told = `${prompt}\n\n${rebindPrompt(reproducing)}`

        const { claims, rebuttals, ...answered } = rebuts
          ? yield* fix('fix', {
              prompt: told,
              output: Schema.Struct({ ...FixOrRebuttal.fields, ...Rebound }),
              ...roundSent
            })
          : {
              claims: [],
              rebuttals: [],
              ...(yield* fix('fix', {
                prompt: told,
                output: Schema.Struct({ ...FixOnly.fields, ...Rebound }),
                ...roundSent
              }))
            }

        // Only run standalone when the fixer rebound the test; otherwise the next round verifies it in `extra`.
        const check =
          answered.reproducing === undefined
            ? undefined
            : changedCheck(
                reproducing,
                yield* runningCheck(
                  'fixed',
                  rebound(reproducing, answered.reproducing),
                  (name, rebinding) => fix(name, { prompt: rebinding, output: Rebinding }),
                  (attempt, ran) =>
                    verify(attempt === 'first' ? 'reproducing' : 'reproducing-rebound', { checks: [], extra: [ran] }),
                  setUpWith({ checks: [] })
                )
              )

        return new Fixed({ claims, rebuttals, ...(check === undefined ? undefined : { reproducing: check }) })
      }

      const told = conclusion === undefined ? prompt : `${prompt}\n\n${revisedConclusionGuidance(conclusion)}`

      const answered: Pick<Fixed, 'claims' | 'rebuttals'> & { readonly conclusion?: Conclusion | undefined } = rebuts
        ? yield* fix('fix', {
            prompt: told,
            output: conclusion === undefined ? FixOrRebuttal : ConcludingFixOrRebuttal,
            ...roundSent
          })
        : {
            claims: [],
            rebuttals: [],
            ...(yield* fix('fix', {
              prompt: told,
              output: conclusion === undefined ? FixOnly : ConcludingFixOnly,
              ...roundSent
            }))
          }

      const { claims, rebuttals, conclusion: revised } = answered

      return new Fixed({ claims, rebuttals, ...(revised === undefined ? undefined : { conclusion: revised }) })
    })
})

class FixChecked extends Schema.TaggedClass<FixChecked>()('FixChecked', {
  /** The fixed head, when the caller verified it. */
  head: Schema.optionalKey(VerifyResult)
}) {}

/** Not exported, so no Layer that replaces `fixed` or this skips it. */
const afterFixed = step('afterFix', {
  payload: { afterFix: AfterFix },
  success: FixChecked,
  error: Halted,
  run: ({ afterFix }) => Effect.map(afterFix, head => new FixChecked(head === undefined ? {} : { head }))
})

/**
 * Merges the target in, verifies the head and has it reviewed, then has the fixer fix or rebut the findings, until the
 * rally stops. The last Step that changes code comes before the last review, so the reviewed revision is the one that
 * ships. The calling Loop lists Review in `calls`.
 */
export const rallied = step('rallied', {
  payload: {
    ...given,
    maxRounds: Schema.Int.annotate({ description: 'Review rounds before the rally stops.' }),
    firstRound: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).annotate({
      description: 'The Loop round number of the first review in this rally; 1 when left out.'
    }),
    guidance: Schema.optional(Schema.String).annotate({
      description: 'What the fixer is told before the findings, such as what each fix has to keep.'
    }),
    fixes: Schema.optional(Schema.Literals(['open', 'blocking'])).annotate({
      description:
        'What each round fixes; `open` when left out. `open`: every open finding and what Review finds not done of the Task, each fixed or rebutted, until the rally stops. `blocking`: what blocks alone, none of it rebutted, until nothing blocks or the last round; what Review finds not done is only reported, in `scope`.'
    }),
    afterFix: Schema.optional(AfterFix).annotate({
      description:
        'An Effect to run after each fix, before the round that reviews it. A head it gives, having verified it, is reviewed as `verified` is. Failing with `Halted` ends the rally. The journal holds null for it.'
    })
  },
  success: Schema.Union([Settled, DisputeStands, FindingsReturned, RoundCap, Unchanged]),
  error: Schema.Union([BaseUnpinned, Halted]),
  run: ({ maxRounds, firstRound = 1, guidance, fixes = 'open', afterFix, ...payload }) =>
    Effect.gen(function* () {
      const fixesOpen = fixes === 'open'
      const claims = [...payload.claims]
      const conflicts: string[] = []
      const blockingCounts: number[] = []
      let outOfScope = payload.outOfScopeFindings ?? []
      let rebuttals: readonly Rebuttal[] = []
      let earlier = payload.earlier ?? []
      let { verified } = payload
      let previous: readonly string[] | undefined
      let last: Pick<Settled, 'head' | 'settled' | 'scope' | 'criteria' | 'review' | 'look'> | undefined
      const shown: ShownFailure[] = []
      const withdrawn: MergedFinding[] = []
      let { reproducing, extra, conclusion } = payload

      // A re-bound reproducing check runs on every head after, in place of the one it re-binds.
      const rebind = (check: Check) => {
        reproducing = check
        extra = extra?.map(entry => (entry.name === check.name ? check : entry))
      }

      for (let round = 1; ; round++) {
        const reviewRound = firstRound + round - 1

        const found = yield* reviewed({
          ...payload,
          extra,
          reproducing,
          conclusion,
          round,
          maxRounds,
          loopRound: reviewRound,
          claims: [...claims],
          rebuttals,
          earlier,
          verified,
          reviewed: last?.head.revision ?? payload.reviewed,
          outOfScopeFindings: outOfScope.length === 0 ? undefined : outOfScope,
          scope: last === undefined ? payload.scope : last.scope,
          judgedCriteria: last === undefined ? payload.judgedCriteria : last.criteria,
          ...(last?.look === undefined || last.look.length === 0 ? undefined : { previousLook: last.look }),
          known:
            fixesOpen && last !== undefined && rebuttals.length === 0 && onlyChecksBlock(last.settled)
              ? { head: last.head, shown: [...shown] }
              : undefined
        })

        if (found._tag === 'Unchanged')
          return new Unchanged({ head: withoutOutput(found.head), reverted: found.reverted })

        const { head, conflict } = found

        if (found.rebound !== undefined) rebind(found.rebound)

        // A round that merges or finds the branch up to date settles every round before it that could not merge.
        if (conflict !== undefined)
          conflicts.push(
            `Could not merge the target branch in round ${reviewRound}: ${conflict.files.join(', ')} (${conflict.reason})`
          )
        else if (verified === undefined) conflicts.length = 0

        if (found._tag === 'SameEvidence') {
          if (last === undefined) return yield* Effect.die(new Error('Evidence is the same as no round before it'))

          return new FindingsReturned({
            ...last,
            round: round - 1,
            lastRound: reviewRound,
            head: withoutOutput(head),
            claims,
            conflicts,
            outOfScope,
            blockingCounts,
            ...(reproducing === undefined ? undefined : { reproducing }),
            ...(conclusion === undefined ? undefined : { conclusion })
          })
        }

        outOfScope = found.outOfScopeFindings ?? []
        const checks = checkFindings(head)

        const settledBefore = [...withdrawn]

        const lookVerdicts = found.looked?.verdicts ?? []
        const lookVerdictIds = new Set(lookVerdicts.map(({ findingId }) => findingId))

        const verdicts = [...found.verdicts.filter(({ findingId }) => !lookVerdictIds.has(findingId)), ...lookVerdicts]

        const settledWith = (checked: readonly MergedFinding[]) =>
          settleRound({
            findings: [...found.findings, ...(fixesOpen ? scopeFindings(found.scope) : []), ...checked],
            rebuttals,
            verdicts,
            settledBefore,
            ...(found.looked === undefined
              ? undefined
              : {
                  looked: {
                    surfaces: found.looked.settles,
                    findings: found.looked.look.flatMap(({ findings }) => findings)
                  }
                })
          })

        const settled = settledWith(checks)

        // Review leaves a finding it withdrew out of `findings`, so only its verdict on the earlier one tells.
        const upheld = settleRound({ findings: earlier, rebuttals, verdicts }).withdrawn

        // Rounds that judged other criteria do not say whether this one is converging.
        if (
          last?.criteria !== undefined &&
          found.criteria !== undefined &&
          !sameCriteria(last.criteria, found.criteria)
        )
          blockingCounts.length = 0

        blockingCounts.push(blockingCount(settled))

        // A dispute that stands stays in front of the reviewers when a broken check carries the rally on past it.
        earlier = codeFindings(settled)

        // A failure the fixer has not been shown has not returned, and a dispute does not keep it from them.
        const unseen = unshownFailure(head, shown)

        const decision = rallyStop({
          round,
          maxRounds,
          settled,
          ...(previous === undefined || unseen || !fixesOpen ? undefined : { previous })
        })

        const quiet = withoutOutput(head)

        last = {
          head: quiet,
          settled: settledWith(checkFindings(quiet)),
          ...(found.scope === undefined ? undefined : { scope: found.scope }),
          ...(found.criteria === undefined ? undefined : { criteria: found.criteria }),
          review: found.review,
          ...(found.looked === undefined || found.looked.look.length === 0 ? undefined : { look: found.looked.look })
        }

        withdrawn.push(...[...upheld, ...settled.withdrawn].map(entry => entry.finding))

        if (decision.stop && (!unseen || round >= maxRounds)) {
          const ended = {
            ...last,
            round,
            claims,
            conflicts,
            outOfScope,
            blockingCounts,
            ...(reproducing === undefined ? undefined : { reproducing }),
            ...(conclusion === undefined ? undefined : { conclusion })
          }

          switch (decision.reason) {
            case 'settled':
              return new Settled(ended)
            case 'dispute_stands':
              return new DisputeStands(ended)
            case 'findings_returned':
              return new FindingsReturned(ended)
            case 'round_cap':
              return new RoundCap(ended)
          }
        }

        for (const { id, detail } of checks) shown.push({ id, detail })

        const fix = yield* phase(
          'Implement',
          fixed({
            fixer: payload.fixer,
            prompt: fixesOpen ? fixPrompt(settled, guidance, found.looked?.look) : blockingPrompt(settled, guidance),
            rebuts: fixesOpen,
            reproducing,
            conclusion,
            round: reviewRound + 1
          })
        )

        if (fix.reproducing !== undefined) rebind(fix.reproducing)

        conclusion = fix.conclusion ?? conclusion

        verified = afterFix === undefined ? undefined : (yield* afterFixed({ afterFix })).head
        claims.push(
          ...fix.claims,
          ...fix.rebuttals.flatMap(rebuttal =>
            isCheckFinding(rebuttal.findingId) ? [`Rebutted ${rebuttal.findingId}: ${rebuttal.reason}`] : []
          )
        )
        // Evidence is not the reviewers' to withdraw.
        const rebutted = fix.rebuttals.filter(rebuttal => !isCheckFinding(rebuttal.findingId))

        // A blocking dispute the fixer does not repeat is still one, unless the fix ends the finding.
        rebuttals = [
          ...rebutted,
          ...settled.standing
            .filter(entry => isBlocking(entry.finding))
            .map(entry => entry.rebuttal)
            .filter(rebuttal => !rebutted.some(entry => entry.findingId === rebuttal.findingId))
        ]
        previous = settled.open.filter(isBlocking).map(finding => finding.id)
      }
    })
})
