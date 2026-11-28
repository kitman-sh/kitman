import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import { ConstraintKind, ConstraintSeverity, type Constraint, type Intent } from './intent'

/** How much of a boundary's evidence Kitman keeps: a change's excerpts, or an Output of the same size. */
export const EvidenceLimits = { files: 20, linesPerFile: 200, changedPaths: 1000, lineLength: 1000 } as const

const outputLines = EvidenceLimits.files * EvidenceLimits.linesPerFile

export const EvidenceFile = Schema.Struct({
  path: Schema.String,
  excerpt: Schema.String,
  redacted: Schema.Boolean,
  truncated: Schema.Boolean
})

export const ChangeEvidence = Schema.Struct({
  kind: Schema.Literal('change'),
  changedPaths: Schema.Array(Schema.String),
  /** Changed paths past the limit, so a rule could not see them. */
  omittedPaths: Schema.Int,
  files: Schema.Array(EvidenceFile),
  truncated: Schema.Boolean
})

export type ChangeEvidence = typeof ChangeEvidence.Type

export const OutputEvidence = Schema.Struct({
  kind: Schema.Literal('output'),
  text: Schema.String,
  truncated: Schema.Boolean
})

export type OutputEvidence = typeof OutputEvidence.Type

export const Evidence = Schema.Union([ChangeEvidence, OutputEvidence])

export type Evidence = typeof Evidence.Type

const globParts = new Map([
  ['**/', '(?:.*/)?'],
  ['**', '.*'],
  ['*', '[^/]*'],
  ['?', '[^/]']
])

const globExpression = (glob: string) =>
  new RegExp(
    `^${glob
      .split(/(\*\*\/|\*\*|\*|\?)/)
      .map(part => globParts.get(part) ?? part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))
      .join('')}$`
  )

/** A glob with no `/` matches a file of that name anywhere, as in `.gitignore`. */
export const matchesGlob = (glob: string, path: string) =>
  globExpression(glob).test(glob.includes('/') ? path : (path.split('/').at(-1) ?? path))

/** Each protected-paths rule and the changed paths it covers; no model is involved. */
export const checkRules = (constraints: readonly Constraint[], changedPaths: readonly string[]) =>
  constraints.flatMap((constraint): Finding[] => {
    const globs = constraint.rule?.globs ?? []
    const citedPaths = changedPaths.filter(path => globs.some(glob => matchesGlob(glob, path)))

    return citedPaths.length === 0 ? [] : [{ constraint, citedPaths }]
  })

const secretName =
  /^\.env(\..*)?$|^\.?credentials(\..*)?$|^\.(netrc|npmrc|pgpass)$|\.(pem|key|p12|pfx|jks|keystore)$|^id_(rsa|dsa|ecdsa|ed25519)|secret/i

/** A file whose name looks like it holds a secret: evidence lists it, never its content. */
export const looksSecret = (path: string) => secretName.test(path.split('/').at(-1) ?? path)

const capLines = (text: string, limit: number) => {
  const lines = text.split('\n')

  const capped = lines
    .slice(0, limit)
    .map(line => (line.length > EvidenceLimits.lineLength ? line.slice(0, EvidenceLimits.lineLength) : line))

  return {
    text: capped.join('\n'),
    truncated: lines.length > limit || lines.some(line => line.length > EvidenceLimits.lineLength)
  }
}

/** Bounds a Run's change and redacts secret-looking files; bounding it again changes nothing. */
export const boundChange = (change: {
  readonly changedPaths: readonly string[]
  readonly omittedPaths?: number
  readonly files: readonly { readonly path: string; readonly diff: string; readonly truncated?: boolean }[]
}): ChangeEvidence => {
  const changedPaths = change.changedPaths.slice(0, EvidenceLimits.changedPaths)
  const omittedPaths = (change.omittedPaths ?? 0) + change.changedPaths.length - changedPaths.length

  const files = changedPaths.slice(0, EvidenceLimits.files).map(path => {
    if (looksSecret(path)) return { path, excerpt: '', redacted: true, truncated: false }
    const given = change.files.find(file => file.path === path)
    const capped = capLines(given?.diff ?? '', EvidenceLimits.linesPerFile)

    return { path, excerpt: capped.text, redacted: false, truncated: capped.truncated || given?.truncated === true }
  })

  return {
    kind: 'change',
    changedPaths,
    omittedPaths,
    files,
    truncated: omittedPaths > 0 || changedPaths.length > files.length || files.some(file => file.truncated)
  }
}

const outputLength = outputLines * EvidenceLimits.lineLength

/** A Step without a write checkout offers its Output as evidence, capped at the size of a change but never per line. */
export const boundOutput = (text: string): OutputEvidence => {
  const capped = text.split('\n').slice(0, outputLines).join('\n').slice(0, outputLength)

  return { kind: 'output', text: capped, truncated: capped.length < text.length }
}

export const DriftStatus = Schema.Literals(['open', 'correction_sent', 'escalated', 'verified', 'dismissed'])

export type DriftStatus = typeof DriftStatus.Type

export const DriftActor = Schema.Struct({ actorType: Schema.String, actorId: Schema.String })

export type DriftActor = typeof DriftActor.Type

export const DriftResolution = Schema.Struct({
  status: DriftStatus,
  intentVersion: Schema.Int,
  at: Schema.Date,
  reason: Schema.optionalKey(Schema.String),
  actor: Schema.optionalKey(DriftActor)
})

export type DriftResolution = typeof DriftResolution.Type

/** One per constraint a Run was found against. */
export const DriftReport = Schema.Struct({
  constraintId: Schema.String,
  constraintText: Schema.String,
  kind: ConstraintKind,
  severity: ConstraintSeverity,
  intentVersion: Schema.Int,
  citedPaths: Schema.Array(Schema.String),
  truncated: Schema.Boolean,
  status: DriftStatus,
  /** Append-only, oldest first. */
  history: Schema.Array(DriftResolution)
})

export type DriftReport = typeof DriftReport.Type

export class DriftReportNotOpen extends Schema.TaggedError<DriftReportNotOpen>()('DriftReportNotOpen', {
  message: Schema.String
}) {}

/** Not yet verified or dismissed: open, corrected but not found clear since, or escalated. */
export const isUnresolved = (report: Pick<DriftReport, 'status'>) =>
  report.status !== 'verified' && report.status !== 'dismissed'

export const withResolution = (report: DriftReport, entry: DriftResolution): DriftReport => ({
  ...report,
  status: entry.status,
  intentVersion: entry.intentVersion,
  history: [...report.history, entry]
})

const sameReport = (left: DriftReport, right: DriftReport) =>
  left.status === right.status &&
  left.intentVersion === right.intentVersion &&
  left.truncated === right.truncated &&
  left.citedPaths.join('\n') === right.citedPaths.join('\n')

export type Finding = { readonly constraint: Constraint; readonly citedPaths: readonly string[] }

/**
 * Opens a report per finding or keeps it unresolved, and verifies each unresolved report on a constraint in `cleared`.
 * Returns the reports that changed. A dismissed report stays dismissed.
 */
export const settleFindings = (input: {
  readonly reports: readonly DriftReport[]
  readonly intentVersion: number
  readonly findings: readonly Finding[]
  readonly cleared: readonly string[]
  readonly truncated: boolean
  readonly at: Date
}): readonly DriftReport[] => {
  const version = input.intentVersion

  const found = input.findings.flatMap(({ constraint, citedPaths }): DriftReport[] => {
    const report = input.reports.find(existing => existing.constraintId === constraint.id)
    const finding = { citedPaths, truncated: input.truncated }

    if (report === undefined)
      return [
        {
          constraintId: constraint.id,
          constraintText: constraint.text,
          kind: constraint.kind,
          severity: constraint.severity,
          intentVersion: version,
          ...finding,
          status: 'open',
          history: [{ status: 'open', intentVersion: version, at: input.at }]
        }
      ]

    if (report.status === 'dismissed') return []

    const next = isUnresolved(report)
      ? { ...report, ...finding, intentVersion: version }
      : withResolution({ ...report, ...finding }, { status: 'open', intentVersion: version, at: input.at })

    return sameReport(report, next) ? [] : [next]
  })

  const gone = input.reports.filter(report => isUnresolved(report) && input.cleared.includes(report.constraintId))

  return [
    ...found,
    ...gone.map(report =>
      withResolution(report, { status: 'verified', intentVersion: report.intentVersion, at: input.at })
    )
  ]
}

/** Settles a Run's rule reports against a boundary's change: a rule no longer breached verifies its report. */
export const settleRuleReports = (input: {
  readonly reports: readonly DriftReport[]
  readonly intent: Intent
  readonly evidence: ChangeEvidence
  readonly at: Date
}): readonly DriftReport[] => {
  const rules = input.intent.constraints.filter(constraint => constraint.kind === 'rule')
  const breaches = checkRules(rules, input.evidence.changedPaths)

  return settleFindings({
    reports: input.reports,
    intentVersion: input.intent.version,
    findings: breaches,
    // A path the evidence left out may still breach, so nothing verifies on it.
    cleared:
      input.evidence.omittedPaths > 0
        ? []
        : rules
            .filter(constraint => !breaches.some(breach => breach.constraint.id === constraint.id))
            .map(constraint => constraint.id),
    truncated: input.evidence.truncated,
    at: input.at
  })
}

/** A person judges an unresolved report wrong; it stops counting as open. */
export const dismissReport = (
  report: DriftReport,
  input: { readonly reason: string; readonly actor: DriftActor; readonly at: Date }
) =>
  isUnresolved(report)
    ? Result.succeed(
        withResolution(report, {
          status: 'dismissed',
          intentVersion: report.intentVersion,
          at: input.at,
          reason: input.reason,
          actor: input.actor
        })
      )
    : Result.fail(new DriftReportNotOpen({ message: `The report is already ${report.status}` }))
