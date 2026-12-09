import * as Schema from 'effect/Schema'

export const Severity = Schema.Literals(['blocker', 'major', 'minor'])

export type Severity = typeof Severity.Type

/** What a blocker or a major breaks: one of the Task's acceptance criteria, a repository file's rule, a regression or a security problem. */
export const Basis = Schema.Literals(['criterion', 'rule', 'regression', 'security'])

export type Basis = typeof Basis.Type

/** What one reviewer seat found. */
export const Finding = Schema.Struct({
  severity: Severity,
  file: Schema.String,
  line: Schema.Int,
  detail: Schema.String,
  basis: Schema.optionalKey(Basis),
  /** What the basis names: the criterion in the Task's words, the file and its rule, what worked at the base, or what an attacker can do. */
  cites: Schema.optionalKey(Schema.String)
})

export type Finding = typeof Finding.Type

/** A finding after the panel's findings are merged; `id` is its file and line. */
export const MergedFinding = Schema.Struct({
  id: Schema.String,
  ...Finding.fields,
  seats: Schema.Array(Schema.String),
  /** The seats that raised it as a blocker or major, when others of its `seats` raised it as a minor. */
  blockingSeats: Schema.optionalKey(Schema.Array(Schema.String))
})

export type MergedFinding = typeof MergedFinding.Type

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

/** Whether a basis and its citation let a finding block; `isCriterion` says whether a text names one of the Task's criteria. */
export const isFounded = ({ basis, cites }: Pick<Finding, 'basis' | 'cites'>, isCriterion: (text: string) => boolean) =>
  basis !== undefined && cites !== undefined && cites.trim() !== '' && (basis !== 'criterion' || isCriterion(cites))

/** A blocker or major with no basis that counts is a minor, with its detail and without the basis. */
export const grounded = (finding: Finding, isCriterion: (text: string) => boolean): Finding => {
  if (!isBlocking(finding) || isFounded(finding, isCriterion)) return finding
  const { basis: _, cites: _cites, ...rest } = finding

  return { ...rest, severity: 'minor' }
}

/** One finding per file and line; the worst severity's detail wins, and every seat that raised it is kept. */
export const mergeFindings = (bySeat: { readonly [seat: string]: readonly Finding[] }): readonly MergedFinding[] => {
  const merged = new Map<string, MergedFinding>()
  const blocking = new Map<string, ReadonlySet<string>>()

  for (const [seat, findings] of Object.entries(bySeat))
    for (const finding of findings) {
      const id = `${finding.file}:${finding.line}`
      const known = merged.get(id)
      const seats = [...new Set([...(known?.seats ?? []), seat])]
      const worst = known === undefined || rank[finding.severity] < rank[known.severity] ? finding : known

      merged.set(id, {
        id,
        severity: worst.severity,
        file: worst.file,
        line: worst.line,
        detail: worst.detail,
        ...(worst.basis === undefined ? undefined : { basis: worst.basis }),
        ...(worst.cites === undefined ? undefined : { cites: worst.cites }),
        seats
      })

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

/** A rebutted finding is withdrawn only when every verdict on it accepts the rebuttal. */
export const settleRound = (round: {
  readonly findings: readonly MergedFinding[]
  readonly rebuttals: readonly Rebuttal[]
  readonly verdicts: readonly RebuttalVerdict[]
}): SettledRound => {
  const { disputed, undisputed } = splitDisputed(round.findings, round.rebuttals)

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
