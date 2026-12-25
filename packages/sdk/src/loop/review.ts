import * as Schema from 'effect/Schema'
import * as Tuple from 'effect/Tuple'

export const Severity = Schema.Literals(['blocker', 'major', 'minor'])

export type Severity = typeof Severity.Type

/** What a blocker or a major breaks: one of the Task's acceptance criteria, a repository file's rule, a regression or a security problem. */
export const Basis = Schema.Literals(['criterion', 'rule', 'regression', 'security'])

export type Basis = typeof Basis.Type

const absent = Schema.optionalKey(Schema.Never)

const onSurface = {
  kind: Schema.Literal('surface'),
  surface: Schema.String,
  /** None for a problem of the whole Surface. */
  target: Schema.optionalKey(Schema.String),
  /** None for a problem in every variant. */
  variant: Schema.optionalKey(Schema.String)
}

/** What a Look can find without an agent's judgement. */
export const SurfaceCheck = Schema.Literals([
  'not_up',
  'capture_failed',
  'tool_failed',
  'upload_refused',
  'not_found',
  'should_be_absent'
])

export type SurfaceCheck = typeof SurfaceCheck.Type

export const SurfaceDefectKind = Schema.Literals([
  'overflow',
  'clipping',
  'overlap',
  'contrast',
  'raw_identifier',
  'page_error',
  'guide_rule'
])

export type SurfaceDefectKind = typeof SurfaceDefectKind.Type

/** What the program saw on a Surface, with the Run Files that show it. */
export const ObservedBasis = Schema.Struct({
  kind: Schema.Literal('observed'),
  surface: Schema.String,
  target: Schema.optionalKey(Schema.String),
  variant: Schema.optionalKey(Schema.String),
  cause: Schema.String,
  runFiles: Schema.Array(Schema.String)
})

export type ObservedBasis = typeof ObservedBasis.Type

const argued = {
  basis: Schema.optionalKey(Basis),
  /** What the basis names: the criterion in the Task's words, the file and its rule, what worked at the base, or what an attacker can do. */
  cites: Schema.optionalKey(Schema.String)
}

const LineFinding = Schema.Struct({
  severity: Severity,
  file: Schema.String,
  line: Schema.Int,
  subject: absent,
  detail: Schema.String,
  ...argued
})

const JudgedFinding = Schema.Struct({
  severity: Severity,
  file: absent,
  line: absent,
  subject: Schema.Struct({
    ...onSurface,
    check: Schema.Literal('judged'),
    defect: Schema.Struct({
      kind: SurfaceDefectKind,
      /** The element at fault, by its accessible role and name. */
      element: Schema.Struct({ role: Schema.String, name: Schema.optionalKey(Schema.String) })
    })
  }).annotate({ description: 'A defect seen on a captured page of a Surface, in place of a file and line.' }),
  detail: Schema.String,
  ...argued
})

const ObservedFinding = Schema.Struct({
  severity: Severity,
  file: absent,
  line: absent,
  subject: Schema.Struct({ ...onSurface, check: SurfaceCheck, defect: absent }),
  detail: Schema.String,
  basis: ObservedBasis,
  cites: absent
})

/** What an agent may find; only the program gives an `observed` basis. */
export const AgentFinding = Schema.Union([LineFinding, JudgedFinding])

export type AgentFinding = typeof AgentFinding.Type

/** What one reviewer seat, or the program, found: at a file and line, or on a Surface. */
export const Finding = Schema.Union([...AgentFinding.members, ObservedFinding])

export type Finding = typeof Finding.Type

export type SurfaceSubject = NonNullable<Finding['subject']>

/** A finding after the panel's findings are merged; `id` is its `findingId`. */
export const MergedFinding = Finding.mapMembers(
  Tuple.map(
    Schema.fieldsAssign({
      id: Schema.String,
      seats: Schema.Array(Schema.String),
      /** The seats that raised it as a blocker or major, when others of its `seats` raised it as a minor. */
      blockingSeats: Schema.optionalKey(Schema.Array(Schema.String))
    })
  )
)

export type MergedFinding = typeof MergedFinding.Type

const idPart = (text: string) => text.replaceAll('%', '%25').replaceAll('/', '%2F')

const placePart = (text = '') => (text.trim() === '' ? '*' : idPart(text))

const subjectId = ({ surface, target, variant, check, defect }: SurfaceSubject) => {
  const name = defect?.element.name?.trim().replaceAll(/\s+/gu, ' ')

  return [
    `surface:${idPart(surface)}`,
    placePart(target),
    placePart(variant),
    check,
    ...(defect === undefined ? [] : [defect.kind, idPart(defect.element.role)]),
    ...(name === undefined || name === '' ? [] : [idPart(name)])
  ].join('/')
}

/** What findings merge by: the subject, or the file and line. */
export const findingId = (finding: Finding) =>
  finding.subject === undefined ? `${finding.file}:${finding.line}` : subjectId(finding.subject)

const isCited = Schema.is(Basis)

/** Whether the program saw it itself, so it needs no citation. */
export const isObserved = <F extends Pick<Finding, 'basis'>>(
  finding: F
): finding is Extract<F, { readonly basis: ObservedBasis }> => finding.basis !== undefined && !isCited(finding.basis)

export const Rebuttal = Schema.Struct({ findingId: Schema.String, reason: Schema.String })

export type Rebuttal = typeof Rebuttal.Type

export const RebuttalVerdict = Schema.Struct({ findingId: Schema.String, accepted: Schema.Boolean })

export type RebuttalVerdict = typeof RebuttalVerdict.Type

/** Whether a change does what its Task asks; `unmet` names each acceptance criterion not done. */
export const ScopeJudgement = Schema.Struct({ met: Schema.Boolean, unmet: Schema.Array(Schema.String) })

export type ScopeJudgement = typeof ScopeJudgement.Type

export type Disputed = { readonly finding: MergedFinding; readonly rebuttal: Rebuttal }

const rank = { blocker: 0, major: 1, minor: 2 } as const satisfies Record<Severity, number>

export const isBlocking = (finding: Pick<Finding, 'severity'>) => finding.severity !== 'minor'

/**
 * Whether a finding's basis lets it block; `isCriterion` says whether a text names one of the Task's criteria. A defect
 * judged on a Surface needs a rule, such as its guide's.
 */
export const isFounded = (
  finding: Pick<Finding, 'basis' | 'cites' | 'subject'>,
  isCriterion: (text: string) => boolean
) => {
  if (isObserved(finding)) return true
  const { basis, cites, subject } = finding

  if (basis === undefined || cites === undefined || cites.trim() === '') return false

  return subject === undefined ? basis !== 'criterion' || isCriterion(cites) : basis === 'rule'
}

/** A blocker or major with no basis that counts is a minor, with its detail and without the basis. */
export const grounded = (finding: Finding, isCriterion: (text: string) => boolean): Finding => {
  if (!isBlocking(finding) || isObserved(finding) || isFounded(finding, isCriterion)) return finding
  const { basis: _, cites: _cites, ...rest } = finding

  return { ...rest, severity: 'minor' }
}

/** One finding per `findingId`; the worst severity's detail wins, and every seat that raised it is kept. */
export const mergeFindings = (bySeat: { readonly [seat: string]: readonly Finding[] }): readonly MergedFinding[] => {
  const merged = new Map<string, MergedFinding>()
  const blocking = new Map<string, ReadonlySet<string>>()

  for (const [seat, findings] of Object.entries(bySeat))
    for (const finding of findings) {
      const id = findingId(finding)
      const known = merged.get(id)
      const seats = [...new Set([...(known?.seats ?? []), seat])]
      const worst = known === undefined || rank[finding.severity] < rank[known.severity] ? finding : known

      merged.set(id, { ...worst, id, seats })

      if (isBlocking(finding)) blocking.set(id, new Set([...(blocking.get(id) ?? []), seat]))
    }

  return [...merged.values()]
    .map(finding => {
      const blockingSeats = [...(blocking.get(finding.id) ?? [])]

      return blockingSeats.length === 0 || blockingSeats.length === finding.seats.length
        ? finding
        : { ...finding, blockingSeats }
    })
    .toSorted((left, right) => rank[left.severity] - rank[right.severity])
}

export const splitDisputed = (findings: readonly MergedFinding[], rebuttals: readonly Rebuttal[]) => {
  const disputed: Disputed[] = []
  const undisputed: MergedFinding[] = []

  for (const finding of findings) {
    const rebuttal = rebuttals.find(entry => entry.findingId === finding.id)

    if (rebuttal === undefined) undisputed.push(finding)
    else disputed.push({ finding, rebuttal })
  }

  return { disputed, undisputed }
}

export type SettledRound = {
  /** Findings still to fix. */
  readonly open: readonly MergedFinding[]
  /** Rebutted, and the reviewers accepted the rebuttal. */
  readonly withdrawn: readonly Disputed[]
  /** Rebutted, and the reviewers did not accept the rebuttal. */
  readonly standing: readonly Disputed[]
}

/** A Look of this round: the Surfaces it captured, and what it raised on them. */
export type Looked = { readonly surfaces: readonly string[]; readonly findings: readonly MergedFinding[] }

const isWorse = (finding: MergedFinding, than: MergedFinding) => rank[finding.severity] < rank[than.severity]

/** Only a Look ends or renews what stands on a Surface, so a finding it raises again keeps the worst severity it had. */
const lookedAgain = (findings: readonly MergedFinding[], { surfaces, findings: raised }: Looked) => {
  const before = new Map(findings.map(finding => [finding.id, finding]))
  const raisedIds = new Set(raised.map(finding => finding.id))

  return [
    ...findings.filter(
      ({ id, subject }) => !raisedIds.has(id) && (subject === undefined || !surfaces.includes(subject.surface))
    ),
    ...raised.map(finding => {
      const known = before.get(finding.id)

      return known !== undefined && isWorse(known, finding) ? known : finding
    })
  ]
}

/**
 * A rebutted finding is withdrawn only when every verdict on it accepts the rebuttal. A finding on a Surface also ends
 * when a Look at that Surface no longer raises it, and stays withdrawn in later rounds unless it is raised as worse.
 */
export const settleRound = (round: {
  readonly findings: readonly MergedFinding[]
  readonly rebuttals: readonly Rebuttal[]
  readonly verdicts: readonly RebuttalVerdict[]
  /** Left out when no Look ran, which ends nothing. */
  readonly looked?: Looked
  /** What earlier rounds withdrew. */
  readonly settledBefore?: readonly MergedFinding[]
}): SettledRound => {
  const found = round.looked === undefined ? round.findings : lookedAgain(round.findings, round.looked)
  const settledBefore = new Map((round.settledBefore ?? []).map(finding => [finding.id, finding]))

  const isSettled = (finding: MergedFinding) => {
    const settled = finding.subject === undefined ? undefined : settledBefore.get(finding.id)

    return settled !== undefined && !isWorse(finding, settled)
  }

  const { disputed, undisputed } = splitDisputed(
    found.filter(finding => !isSettled(finding)),
    round.rebuttals
  )

  const accepted = (entry: Disputed) => {
    const verdicts = round.verdicts.filter(verdict => verdict.findingId === entry.finding.id)

    return verdicts.length > 0 && verdicts.every(verdict => verdict.accepted)
  }

  return {
    open: undisputed,
    withdrawn: disputed.filter(accepted),
    standing: disputed.filter(entry => !accepted(entry))
  }
}

export type RallyStopReason = 'settled' | 'dispute_stands' | 'findings_returned' | 'round_cap'

export type RallyDecision =
  | { readonly stop: false }
  | { readonly stop: true; readonly reason: RallyStopReason; readonly unsettled: readonly string[] }

/** Whether the rally ends after this round; `previous` is the last round's blocking finding ids. */
export const rallyStop = (input: {
  readonly round: number
  readonly maxRounds: number
  readonly settled: SettledRound
  readonly previous?: readonly string[]
}): RallyDecision => {
  const open = input.settled.open.filter(isBlocking).map(finding => finding.id)
  const standing = input.settled.standing.flatMap(entry => (isBlocking(entry.finding) ? [entry.finding.id] : []))
  const unsettled = [...open, ...standing]
  const stop = (reason: RallyStopReason): RallyDecision => ({ stop: true, reason, unsettled })

  if (unsettled.length === 0) return stop('settled')

  if (standing.length > 0) return stop('dispute_stands')

  if (input.previous !== undefined && sameIds(input.previous, unsettled)) return stop('findings_returned')

  return input.round >= input.maxRounds ? stop('round_cap') : { stop: false }
}

const sameIds = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every(id => right.includes(id))
