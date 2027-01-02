import {
  agent,
  capture,
  captureBaseline,
  captureLimits,
  changedSurfaces,
  type CaptureResult,
  deletedFiles,
  DescribedSurfaces,
  type Finding,
  grounded,
  leavingSteers,
  linkToRunFile,
  MergedFinding,
  mergeFindings,
  Rebuttal,
  RebuttalVerdict,
  Severity,
  step,
  surface,
  type SurfaceCheck,
  SurfaceDefectKind
} from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { FindingDetail, Reason, ShortStatement } from './text-limits'

/** How a Loop has its rally look at the Surfaces its change touches. */
export const Look = Schema.Struct({
  described: DescribedSurfaces.annotate({ description: 'What the Loop read with `surfaces`, once.' }),
  looker: Schema.String.annotate({
    description: "The Loop's name for the agent that names the targets and judges them."
  })
})

const captureCauses = ['not_up', 'tool_failed', 'upload_refused', 'unsupported', 'not_found'] as const

type CaptureCause = (typeof captureCauses)[number]

export const LookPair = Schema.Struct({
  target: Schema.String,
  variant: Schema.String,
  before: Schema.optionalKey(Schema.String).annotate({ description: 'The Run File of the target at the review base.' }),
  after: Schema.optionalKey(Schema.String).annotate({
    description: 'The Run File of the target at the reviewed head.'
  }),
  cause: Schema.optionalKey(Schema.Literals([...captureCauses, 'expected_absent'])).annotate({
    description: 'Why the pair has no `after`, or, when it has one, why it has no `before`.'
  })
})

export type LookPair = typeof LookPair.Type

const UnprovenAbsence = Schema.Struct({
  target: Schema.String,
  removedFile: Schema.String,
  causes: Schema.Array(Schema.Literals(['not_deleted', 'captured', ...captureCauses])).annotate({
    description:
      '`not_deleted`: the change does not delete the file. Otherwise what came of the target at the base without the file.'
  })
})

type UnprovenAbsence = typeof UnprovenAbsence.Type

/** What a Look at one Surface came to. */
export const SurfaceLook = Schema.Struct({
  surface: Schema.String,
  commit: Schema.optionalKey(Schema.String).annotate({
    description: 'The head commit this Look looked at.'
  }),
  outcome: Schema.Literals(['no-targets', 'no-capture', 'not-up', 'unsupported', 'capture-failed', 'looked']),
  reason: Schema.optionalKey(Schema.String),
  pairs: Schema.Array(LookPair),
  findings: Schema.Array(MergedFinding),
  absenceUnproven: Schema.optionalKey(Schema.Array(UnprovenAbsence)).annotate({
    description: 'The targets said to be removed whose removal was not proven, which were looked for as present.'
  })
})

export type SurfaceLook = typeof SurfaceLook.Type

const mostTargets = 20

const TargetId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u)).annotate({
  description: 'Short and stable, such as `inbox-empty`: letters, digits, `.`, `_` and `-` only.'
})

const Locator = Schema.Json.annotate({ description: "What the Surface's capture hook reads to find the target." })

const Target = Schema.Union([
  Schema.Struct({ id: TargetId, locator: Locator, expect: Schema.Literal('present') }),
  Schema.Struct({
    id: TargetId,
    locator: Locator,
    expect: Schema.Literal('absent'),
    removedFile: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "The file, from the repository's root, whose deletion in this change removes the target."
    })
  })
])

type Target = typeof Target.Type

/** At most `most` targets, with every one an open finding is on among them. */
const Targets = (most: number, open: readonly MergedFinding[]) => {
  const onTargets = [...new Set(open.flatMap(({ subject }) => (subject?.target === undefined ? [] : [subject.target])))]
  const limit = Math.max(most, onTargets.length)

  return Schema.Struct({
    targets: Schema.Array(Target).check(
      Schema.isMaxLength(limit),
      Schema.makeFilter(targets => {
        const ids = new Set(targets.map(({ id }) => id))
        const left = onTargets.filter(id => !ids.has(id))

        if (ids.size < targets.length) return 'each target needs an id of its own'

        if (left.length > 0)
          return `name the targets of the open findings again, under the same ids: ${left.join(', ')}`

        if (open.length > 0 && targets.length === 0) return 'an open finding is on this Surface, so name a target'

        return JSON.stringify(targets.map(({ locator }) => locator)).length <= captureLimits.locatorChars
          ? undefined
          : `the locators together are over ${captureLimits.locatorChars} characters`
      })
    ),
    reason: Reason.annotate({ description: 'Why these targets, or why the change shows on none.' })
  })
}

const Judged = Schema.Struct({
  target: Schema.String,
  variant: Schema.String,
  severity: Severity,
  kind: SurfaceDefectKind.annotate({ description: '`guide_rule` for anything that is not one of the others.' }),
  element: Schema.Struct({
    role: Schema.String.annotate({ description: "The element's accessible role." }),
    name: Schema.optional(Schema.String).annotate({ description: 'Its accessible name, when it has one.' })
  }),
  detail: FindingDetail,
  rule: Schema.optional(ShortStatement).annotate({
    description: "The rule of the guide it breaks, in the guide's words; left out when it breaks none."
  })
})

type Judged = typeof Judged.Type

const spotOf = ({ target, variant }: { readonly target: string; readonly variant: string }) =>
  JSON.stringify([target, variant])

const Judgement = (pairs: readonly LookPair[]) => {
  const spots = new Set(pairs.map(spotOf))

  return Schema.Struct({
    findings: Schema.Array(Judged).check(
      Schema.makeFilter(findings => {
        const other = findings.find(finding => !spots.has(spotOf(finding)))

        return other === undefined
          ? undefined
          : `target ${other.target} in variant ${other.variant} is no pair you were given to judge`
      })
    )
  })
}

/** The rule an objective defect breaks when the guide states none; `contrast` and `guide_rule` rest on the guide alone. */
const objectiveRules = {
  overflow: 'Look: nothing on a page overflows it or its container.',
  clipping: 'Look: nothing on a page is cut off.',
  overlap: 'Look: nothing on a page covers something else on it.',
  raw_identifier: 'Look: a page shows people no ids, ISO times, event names or step paths.',
  page_error: 'Look: a page opens with no console or page error.',
  contrast: undefined,
  guide_rule: undefined
} as const satisfies Record<SurfaceDefectKind, string | undefined>

const judgedFinding = (name: string, { target, variant, severity, kind, element, detail, rule }: Judged): Finding => {
  const cites = rule === undefined || rule.trim() === '' ? objectiveRules[kind] : rule

  return grounded(
    {
      severity,
      subject: {
        kind: 'surface',
        surface: name,
        target,
        variant,
        check: 'judged',
        defect: {
          kind,
          element: { role: element.role, ...(element.name === undefined ? undefined : { name: element.name }) }
        }
      },
      detail,
      ...(cites === undefined ? undefined : { basis: 'rule' as const, cites })
    },
    () => false
  )
}

const observed = (
  check: SurfaceCheck,
  severity: Severity,
  on: { readonly surface: string; readonly target?: string; readonly variant?: string },
  {
    detail,
    cause = check,
    runFiles = []
  }: {
    readonly detail: string
    readonly cause?: string
    readonly runFiles?: readonly string[]
  }
): Finding => ({
  severity,
  subject: { kind: 'surface', ...on, check },
  detail,
  basis: { kind: 'observed', ...on, cause, runFiles }
})

type Capture = CaptureResult['captures'][number]

const came = (shot: Capture) => (shot.status === 'captured' ? shot.status : shot.cause)

/** What came of a target in a variant; a capture that says nothing of it failed to take it. */
const shotIn = ({ captures }: CaptureResult) => {
  const bySpot = new Map(captures.map(shot => [spotOf(shot), shot]))

  return (spot: { readonly target: string; readonly variant: string }): Capture =>
    bySpot.get(spotOf(spot)) ?? { ...spot, status: 'missing', cause: 'tool_failed' }
}

const pairOf = (after: Capture, before: Capture | undefined, isAbsent: boolean): LookPair => {
  const isExpectedAbsent = isAbsent && came(after) === 'not_found'
  const missing = after.status === 'missing' ? after : before?.status === 'missing' ? before : undefined

  return {
    target: after.target,
    variant: after.variant,
    ...(before?.status === 'captured' ? { before: before.runFile.id } : undefined),
    ...(after.status === 'captured' ? { after: after.runFile.id } : undefined),
    ...(missing === undefined ? undefined : { cause: isExpectedAbsent ? 'expected_absent' : missing.cause })
  }
}

/** What the program finds of one pair of a Surface it looked at; none for one that is left to the looker. */
const pairFindings = (name: string, pair: LookPair, isAbsent: boolean): readonly Finding[] => {
  const on = { surface: name, target: pair.target, variant: pair.variant }
  const place = `${pair.target} in ${pair.variant}`
  const runFiles = [pair.before, pair.after].flatMap(id => (id === undefined ? [] : [id]))

  if (pair.after !== undefined)
    return isAbsent
      ? [
          observed('should_be_absent', 'major', on, {
            detail: `The change deletes the file that shows ${place}, and it still shows.`,
            runFiles
          })
        ]
      : []

  switch (pair.cause) {
    case 'tool_failed':
      return [
        observed('tool_failed', 'major', on, {
          detail: `The capture tool failed on ${place}, so Look could not see it.`,
          runFiles
        })
      ]
    case 'upload_refused':
      return [
        observed('upload_refused', 'minor', on, {
          detail: `Kitman refused to keep the capture of ${place}, so Look could not see it.`,
          runFiles
        })
      ]
    case 'not_found':
      return [
        observed('not_found', 'major', on, {
          detail: `${place} was expected on the Surface and was not found.`,
          runFiles
        })
      ]
    default:
      return []
  }
}

const seenChecks: ReadonlySet<string> = new Set(['judged', 'not_found', 'should_be_absent', 'tool_failed'])

const surfaceChecks: ReadonlySet<string> = new Set(['not_up', 'capture_failed'])

/** The open findings on what this Look could not see again, which it therefore does not end. */
const unseenAgain = (open: readonly MergedFinding[], pairs: readonly LookPair[], outcome: SurfaceLook['outcome']) => {
  const seen = new Set(
    pairs.flatMap(pair =>
      pair.after !== undefined || pair.cause === 'not_found' || pair.cause === 'expected_absent' ? [spotOf(pair)] : []
    )
  )

  return open.filter(({ subject }) => {
    if (subject === undefined) return false

    if (subject.target === undefined) return outcome === 'unsupported' && surfaceChecks.has(subject.check)

    if (!seenChecks.has(subject.check)) return false
    const { target, variant } = subject

    return variant === undefined
      ? !pairs.some(pair => pair.target === target && seen.has(spotOf(pair)))
      : !seen.has(spotOf({ target, variant }))
  })
}

const change = { from: Schema.String, to: Schema.String }

type Change = { readonly from: string; readonly to: string }

const guideOf = ({ guide }: DescribedSurfaces['surfaces'][number]) =>
  guide === null
    ? 'It has no guide, so nothing but an objective defect may block.'
    : `Its guide, ${guide.path}:\n\n${guide.text}`

const openLines = (open: readonly MergedFinding[]) =>
  open.length === 0
    ? []
    : [
        'These findings of earlier Looks at it are open. A finding that is still there keeps its target, variant, kind, and element role and name:',
        open.map(finding => `- ${finding.severity} ${finding.id}: ${finding.detail}`).join('\n')
      ]

const targetsPrompt = (
  declared: DescribedSurfaces['surfaces'][number],
  { from, to }: Change,
  most: number,
  open: readonly MergedFinding[]
) =>
  [
    `Name what to look at on the Surface \`${declared.name}\` for the change \`git diff ${from} ${to}\`. Read the parts of the diff under its paths, ${declared.paths.map(path => `\`${path}\``).join(', ')}, and find the pages, or parts of pages, that show it. Kitman captures each target you name at both commits, in every variant${declared.variants.length === 0 ? '' : ` (${declared.variants.join(', ')})`}.`,
    `Give each target as its \`id\` and the \`locator\` that the Surface's capture hook reads; \`kitman.config.ts\` names the hook under \`surfaces.${declared.name}.capture\`, and the hook shows the locator's shape. Name at most ${most}, those that show the change most. Name none when nothing people see changes, and say why in \`reason\`.`,
    'Expect a target `absent` only when this change deletes the one file that shows it, and name that file as `removedFile`. Kitman checks that deleting the file is what removes the target, and otherwise looks for it as present.',
    ...openLines(open),
    ...(open.length === 0 ? [] : ['Name the targets of those findings again, with the same ids and locators.']),
    guideOf(declared)
  ].join('\n\n')

const pageErrorsOf = (at: string, result: CaptureResult) =>
  result.problems.flatMap(({ kind, target, variant, message }) =>
    kind === 'page_error' ? [`- ${at}, ${target ?? 'the Surface'} in ${variant ?? 'every variant'}: ${message}`] : []
  )

const judgePrompt = (
  declared: DescribedSurfaces['surfaces'][number],
  { from, to }: Change,
  pairs: readonly LookPair[],
  pageErrors: readonly string[],
  open: readonly MergedFinding[]
) =>
  [
    `Judge how the Surface \`${declared.name}\` looks at \`${to}\`, after the change \`git diff ${from} ${to}\`. Open each capture with Kitman's \`run_file\` tool, by its id. The Surface is up at \`${to}\` for you too, at the address in your brief, so open a page yourself where a capture does not settle it.`,
    [
      'Judge each `after` against its `before`, or against the guide alone where there is none. A missing `before` is no finding.',
      ...pairs.map(
        ({ target, variant, before, after }) =>
          `- target ${target}, variant ${variant}: ${before === undefined ? 'no `before`' : `before \`${before}\``}, after \`${after}\``
      )
    ].join('\n'),
    ...(pageErrors.length === 0
      ? []
      : [
          ['The capture tool saw these page errors. One the change did not cause is no finding.', ...pageErrors].join(
            '\n'
          )
        ]),
    ...openLines(open),
    guideOf(declared)
  ].join('\n\n')

/** Of the `claimed` targets, those that deleting their `removedFile` is shown to remove, and why the others are not. */
const absences = (
  claimed: readonly Extract<Target, { readonly expect: 'absent' }>[],
  request: CaptureResult['request'],
  { from, to }: Change
) =>
  Effect.gen(function* () {
    if (claimed.length === 0) return { proven: new Set<string>(), unproven: [] }

    const named = [...new Set(claimed.map(({ removedFile }) => removedFile))]
    const deleted = yield* deletedFiles('deleted', named, { from, to })
    const byFile = named.map(file => ({ file, targets: claimed.filter(({ removedFile }) => removedFile === file) }))

    const probed = yield* Effect.forEach(byFile, ({ file, targets }, index) =>
      Effect.gen(function* () {
        const unprovenAs = (id: string, causes: UnprovenAbsence['causes']): UnprovenAbsence => ({
          target: id,
          removedFile: file,
          causes
        })

        if (!deleted.includes(file)) return targets.map(({ id }) => unprovenAs(id, ['not_deleted']))

        const probe = yield* captureBaseline(
          `probe:${index + 1}`,
          { request: { ...request, targets: targets.map(({ id, locator }) => ({ id, locator })) } },
          { at: 'base', commit: from, remove: [file] }
        )

        // A Surface that is not up without the file, or not declared at the base, says nothing of its targets.
        if (probe.surface.status !== 'up') return targets.map(({ id }) => unprovenAs(id, ['not_up']))

        const shot = shotIn(probe)

        return targets.flatMap(({ id }) => {
          const causes = [...new Set(request.variants.map(variant => came(shot({ target: id, variant }))))]

          return causes.every(cause => cause === 'not_found') ? [] : [unprovenAs(id, causes)]
        })
      })
    )

    const unproven = probed.flat()
    const left = new Set(unproven.map(({ target }) => target))

    return { proven: new Set(claimed.flatMap(({ id }) => (left.has(id) ? [] : [id]))), unproven }
  })

const RebuttalJudgement = (rebuttals: readonly Rebuttal[]) => {
  const ids = new Set(rebuttals.map(({ findingId }) => findingId))

  return Schema.Struct({
    verdicts: Schema.Array(RebuttalVerdict).check(
      Schema.makeFilter(verdicts => {
        const seen = new Set<string>()

        for (const { findingId } of verdicts) {
          if (!ids.has(findingId)) return `finding ${findingId} was not rebutted on this Surface`

          if (seen.has(findingId)) return `finding ${findingId} has more than one verdict`

          seen.add(findingId)
        }

        const missing = [...ids].filter(id => !seen.has(id))

        return missing.length === 0 ? undefined : `give a verdict for every rebutted finding: ${missing.join(', ')}`
      })
    )
  })
}

const rebuttalPrompt = (
  declared: DescribedSurfaces['surfaces'][number],
  previous: SurfaceLook,
  to: string,
  disputed: readonly { readonly finding: MergedFinding; readonly rebuttal: Rebuttal }[]
) =>
  [
    `Judge the rebuttals of findings on the Surface \`${declared.name}\` after the fix \`git diff ${previous.commit ?? 'unknown'} ${to}\`. No file under its paths changed since \`${previous.commit ?? 'unknown'}\`, so Kitman did not bring the Surface up or capture it again; open the reused captures with Kitman's \`run_file\` tool, by their ids.`,
    ...(previous.pairs.length === 0
      ? []
      : [
          [
            'Reused pairs:',
            ...previous.pairs.map(
              ({ target, variant, before, after, cause }) =>
                `- target ${target}, variant ${variant}: ${before === undefined ? 'no `before`' : `before \`${before}\``}, ${after === undefined ? `no \`after\`${cause === undefined ? '' : ` (${cause})`}` : `after \`${after}\``}`
            )
          ].join('\n')
        ]),
    [
      'For each disputed finding, give a verdict: accepted if the rebuttal is right and the finding should be dropped.',
      ...disputed.map(
        ({ finding, rebuttal }) =>
          `- ${finding.severity} \`${finding.id}\`: ${finding.detail}\n  Rebutted: ${rebuttal.reason}`
      )
    ].join('\n'),
    guideOf(declared)
  ].join('\n\n')

/** Checks which Surfaces changed between `from` and `to`, keyed by `from` so several groups do not collide. */
export const surfacesChanged = step('surfacesChanged', {
  payload: {
    described: DescribedSurfaces,
    from: Schema.String,
    to: Schema.String
  },
  success: Schema.Array(Schema.String),
  key: ({ from }) => from,
  run: ({ described, from, to }) => changedSurfaces('changed-surfaces', described, { from, to })
})

/**
 * Has the looker judge rebuttals of open findings on a Surface whose paths did not change since its last Look, over
 * the reused pairs and the fix diff, without bringing the Surface up or capturing it again.
 */
export const surfaceRebuttalsJudged = step('surfaceRebuttalsJudged', {
  payload: {
    surface: Schema.String,
    described: DescribedSurfaces,
    looker: Schema.String,
    previous: SurfaceLook,
    to: Schema.String,
    open: Schema.Array(MergedFinding),
    rebuttals: Schema.Array(Rebuttal)
  },
  success: Schema.Array(RebuttalVerdict),
  key: ({ surface }) => surface,
  run: ({ surface: name, described, looker, previous, to, open, rebuttals }) =>
    Effect.gen(function* () {
      const [declared] = described.surfaces.filter(candidate => candidate.name === name)

      if (declared === undefined) return yield* Effect.die(new Error(`No Surface ${name} is described`))

      const disputed = open.flatMap(finding => {
        const rebuttal = rebuttals.find(entry => entry.findingId === finding.id)

        return rebuttal === undefined ? [] : [{ finding, rebuttal }]
      })

      if (disputed.length === 0) return []

      const { verdicts } = yield* leavingSteers(
        agent(looker)('rebuttals', {
          prompt: rebuttalPrompt(declared, previous, to, disputed),
          output: RebuttalJudgement(disputed.map(({ rebuttal }) => rebuttal))
        })
      )

      return verdicts
    })
})

/**
 * Looks at one Surface a change touches: the looker names the targets, Kitman captures them at both commits, and the
 * looker judges the pairs. Each failure is decided by its typed cause, never by a message.
 */
export const surfaceLooked = step('surfaceLooked', {
  payload: {
    surface: Schema.String,
    described: DescribedSurfaces,
    looker: Schema.String,
    ...change,
    files: Schema.Int.annotate({ description: 'The Run Files this Look may keep.' }),
    open: Schema.Array(MergedFinding).annotate({ description: 'The open findings of earlier Looks at this Surface.' })
  },
  success: SurfaceLook,
  key: ({ surface }) => surface,
  run: ({ surface: name, described, looker, from, to, files, open }) =>
    Effect.gen(function* () {
      const head = surface(described, name, { at: to })
      const [declared] = described.surfaces.filter(candidate => candidate.name === name)

      if (declared === undefined) return yield* Effect.die(new Error(`No Surface ${name} is described`))

      const variants = declared.variants.length === 0 ? ['default'] : declared.variants
      const most = Math.max(1, Math.min(mostTargets, Math.floor(files / (2 * variants.length))))

      const { targets, reason } = yield* leavingSteers(
        agent(looker)('targets', {
          prompt: targetsPrompt(declared, { from, to }, most, open),
          output: Targets(Math.min(most, Math.floor(captureLimits.captures / variants.length)), open)
        })
      )

      const unlooked = { surface: name, commit: to, pairs: [], findings: [] }

      if (targets.length === 0) return { ...unlooked, outcome: 'no-targets' as const, reason }

      if (!declared.hasCapture)
        return {
          ...unlooked,
          outcome: 'no-capture' as const,
          reason: 'It declares no capture hook, so Kitman could not look at it.'
        }

      const request = { surface: head, targets: targets.map(({ id, locator }) => ({ id, locator })), variants }

      const { proven, unproven } = yield* absences(
        targets.flatMap(target => (target.expect === 'absent' ? [target] : [])),
        request,
        { from, to }
      )

      const absenceUnproven = unproven.length === 0 ? undefined : { absenceUnproven: unproven }
      const after = yield* capture('head', head, { targets: request.targets, variants })
      const spots = variants.flatMap(variant => targets.map(({ id }) => ({ target: id, variant })))
      const shotAfter = shotIn(after)
      const headPairs = spots.map(spot => pairOf(shotAfter(spot), undefined, proven.has(spot.target)))

      const ended = (
        outcome: 'not-up' | 'unsupported' | 'capture-failed' | 'looked',
        why: string,
        pairs: readonly LookPair[],
        findings: readonly Finding[]
      ): SurfaceLook => ({
        surface: name,
        commit: to,
        outcome,
        reason: why,
        pairs,
        findings: mergeFindings({ look: [...findings, ...unseenAgain(open, pairs, outcome)] }),
        ...absenceUnproven
      })

      if (after.surface.status === 'not_up') {
        const { stage, problem } = after.surface

        return ended(
          'not-up',
          `It did not come up at the stage ${stage}.`,
          spots.map(spot => ({ ...spot, cause: 'not_up' as const })),
          [
            observed(
              'not_up',
              'major',
              { surface: name },
              {
                detail: `The Surface ${name} did not come up at the stage ${stage}: ${problem.replaceAll(/\s+/gu, ' ').trim().slice(0, 600)}`,
                cause: `not_up at ${stage}`
              }
            )
          ]
        )
      }

      const causes = [...new Set(spots.map(spot => came(shotAfter(spot))))].filter(cause => cause !== 'unsupported')

      if (causes.length === 0)
        return ended(
          'unsupported',
          `The capture tool supports none of the requested variants: ${variants.join(', ')}.`,
          headPairs,
          []
        )

      if (causes.every(cause => cause === 'tool_failed' || cause === 'upload_refused'))
        return ended('capture-failed', `Nothing of it could be captured: ${causes.join(', ')}.`, headPairs, [
          observed(
            'capture_failed',
            'major',
            { surface: name },
            {
              detail: `Look could not see the Surface ${name}: every capture of it is missing (${causes.join(', ')}).`,
              cause: causes.join(', ')
            }
          )
        ])

      const before = yield* captureBaseline('base', after, { at: 'base', commit: from })
      const shotBefore = shotIn(before)
      const pairs = spots.map(spot => pairOf(shotAfter(spot), shotBefore(spot), proven.has(spot.target)))
      const judging = pairs.filter(pair => pair.after !== undefined && !proven.has(pair.target))

      const { findings: judged } =
        judging.length === 0
          ? { findings: [] }
          : yield* leavingSteers(
              agent(looker)('judge', {
                prompt: judgePrompt(
                  declared,
                  { from, to },
                  judging,
                  [...pageErrorsOf('after', after), ...pageErrorsOf('before', before)],
                  open
                ),
                output: Judgement(judging),
                surfaces: [head]
              })
            )

      return ended('looked', reason, pairs, [
        ...pairs.flatMap(pair => pairFindings(name, pair, proven.has(pair.target))),
        ...judged.map(finding => judgedFinding(name, finding))
      ])
    })
})

/** The Run Files that show what a Look's finding is about, as an agent opens them. */
export const shownIn = (look: readonly SurfaceLook[], { subject }: Pick<Finding, 'subject'>) => {
  if (subject?.target === undefined) return ''

  const shots = look
    .filter(({ surface: name }) => name === subject.surface)
    .flatMap(({ pairs }) => pairs)
    .filter(({ target, variant }) => target === subject.target && variant === (subject.variant ?? variant))
    .flatMap(({ before, after }) => [
      ...(before === undefined ? [] : [`before \`${before}\``]),
      ...(after === undefined ? [] : [`after \`${after}\``])
    ])

  return shots.length === 0 ? '' : ` (Kitman's \`run_file\` tool opens it: ${shots.join(', ')})`
}

const cell = (text: string) => text.replaceAll('|', '\\|')

const causeWords = {
  not_up: 'not up',
  tool_failed: 'the tool failed',
  upload_refused: 'the file was refused',
  unsupported: 'unsupported',
  not_found: 'not found',
  expected_absent: 'removed, as expected'
} as const satisfies Record<CaptureCause | 'expected_absent', string>

const pairRow = ({ target, variant, before, after, cause }: LookPair) => {
  const shown = (label: string, id: string | undefined, why: string) =>
    id === undefined ? why : linkToRunFile(label, { id })

  const why = cause === undefined ? '' : causeWords[cause]

  return `| ${cell(target)} | ${cell(variant)} | ${shown('before', before, after === undefined ? '' : why)} | ${shown('after', after, why)} |`
}

const unprovenLine = ({ target, removedFile, causes }: UnprovenAbsence) =>
  `- \`absence_unproven\`: ${target} was looked for as present, as deleting \`${removedFile}\` is not shown to remove it (${causes.join(', ')}).`

const looksLine = ({ surface: name, outcome, reason }: SurfaceLook) =>
  `**${name}** (${outcome})${reason === undefined ? '' : `: ${reason}`}`

/** What the last review round's Look came to, for a ChangeRequest's body; nothing when it looked at no Surface. */
export const lookSection = (look: readonly SurfaceLook[] = []) =>
  look.length === 0
    ? []
    : [
        '## Look',
        'Each Surface the change touches, before and after it.',
        ...look.flatMap(entry => [
          looksLine(entry),
          ...(entry.pairs.length === 0
            ? []
            : [
                [
                  '| Target | Variant | Before | After |',
                  '| --- | --- | --- | --- |',
                  ...entry.pairs.map(pairRow)
                ].join('\n')
              ]),
          ...(entry.absenceUnproven === undefined ? [] : [entry.absenceUnproven.map(unprovenLine).join('\n')]),
          ...(entry.findings.length === 0
            ? []
            : [entry.findings.map(({ severity, detail }) => `- **${severity}** ${detail}`).join('\n')])
        ])
      ]
