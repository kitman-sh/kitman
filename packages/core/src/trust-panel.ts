import { noForgeChecks, type ChangeRequest } from './change-request'
import type { RunShow } from './loop'
import { reportedUnsettled } from './run-display'
import * as RuntimeType from './runtime-type'

export type TrustStatus = 'failed' | 'partial' | 'unproved' | 'verified' | 'claims'

/** One kind of evidence a person reads before merging, with where it came from. */
export type TrustRow = {
  readonly kind: 'checks' | 'criteria' | 'review' | 'forge' | 'claims'
  readonly status: TrustStatus
  readonly label: string
  readonly word: string
  readonly detail: string
  readonly source: string
}

export type TrustPanel = {
  /** Failed when any evidence fails, partial while any is open or unproved; claims never count. */
  readonly state: 'verified' | 'partial' | 'failed'
  /** What the Run's Output left unsettled, unmet acceptance criteria first. */
  readonly gaps: readonly string[]
  /** Failing, then open, then unproved evidence, before the verified and the claims. */
  readonly rows: readonly TrustRow[]
}

export type TrustPanelInput = {
  readonly shown: Pick<RunShow, 'run' | 'steps' | 'evidence' | 'findings'>
  readonly acceptanceCriteria: readonly string[]
  readonly changeRequest?: Pick<ChangeRequest, 'provider' | 'providerMetadata'> | undefined
}

const words: Record<TrustStatus, string> = {
  failed: 'Failing',
  partial: 'Partly met',
  unproved: 'Unproved',
  verified: 'Verified',
  claims: 'Claims'
}

const order: readonly TrustStatus[] = ['failed', 'partial', 'unproved', 'verified', 'claims']

const forgePassed = ['success', 'successful', 'passed']

const forgeFailed = ['failure', 'failed', 'error', 'canceled', 'cancelled', 'timed_out', 'action_required']

const counted = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

const strings = (value: RuntimeType.JsonValue | undefined) =>
  Array.isArray(value) ? value.filter(RuntimeType.isString) : undefined

const fieldOf = <Value>(value: Value, field: string) => {
  const json = value === undefined ? undefined : RuntimeType.toJsonValue(value)

  return RuntimeType.isJsonObject(json) ? json[field] : undefined
}

const listOf = <Value>(value: Value, field: string) => {
  const listed = fieldOf(value, field)

  return Array.isArray(listed) ? listed : []
}

const textsOf = (values: readonly RuntimeType.JsonValue[], field: string) =>
  values.flatMap(value => strings([fieldOf(value, field) ?? null]) ?? [])

/** A scope gap from its finding's id on: what follows Build's lead-in, so a rebuttal's words are never read as the id. */
const scopeFindingOf = (gap: string) => /^(?:Unresolved \w+ at|Dispute stands on) (scope: .*)$/s.exec(gap)?.[1]

/** A gap about the Task's scope, by its finding's id rather than by any words of its detail. */
const isScope = (gap: string) => scopeFindingOf(gap) !== undefined

const buildLine = (criterion: string) => `Criterion not met: ${criterion} (`

/** Whether a gap is about the criterion as Build words it: the scope finding with that id, or Build's own line for it. */
const namesCriterion = (gap: string, criterion: string) =>
  gap.startsWith(buildLine(criterion)) || (scopeFindingOf(gap) ?? '').startsWith(`scope: ${criterion}: `)

/** The criterion a gap names, the longest when one criterion's words begin another's. */
const namedBy = (gap: string, criteria: readonly string[]) =>
  criteria
    .filter(criterion => namesCriterion(gap, criterion))
    .reduce<string | undefined>(
      (longest, criterion) => (criterion.length > (longest?.length ?? -1) ? criterion : longest),
      undefined
    )

/**
 * What the Output left open, by the identities it records: the parts its last review's scope left unmet, and the
 * criteria, in the implementer's words, Build lists as not met. Only an Output that records neither is read from its
 * gaps.
 */
const openParts = (
  output: TrustPanelInput['shown']['run']['output'],
  criteria: readonly string[],
  gaps: readonly string[]
) => {
  const scope = fieldOf(output, 'scope')
  const answered = textsOf(listOf(output, 'criteria'), 'criterion')

  const fromGaps = (kept: (gap: string) => boolean) =>
    gaps.flatMap(gap => (kept(gap) ? [namedBy(gap, criteria) ?? gap] : []))

  return new Set([
    ...(scope === undefined ? fromGaps(isScope) : (strings(fieldOf(scope, 'unmet')) ?? [])),
    ...(answered.length === 0
      ? fromGaps(gap => gap.startsWith('Criterion not met: '))
      : answered.filter(criterion => gaps.some(gap => gap.startsWith(buildLine(criterion)))))
  ])
}

/**
 * The acceptance criteria as the last review left them, by the criterion each judgement names: reported apart when it
 * judged one out of scope or an answer did, open when it judged one not done or left it open, and met otherwise. A part
 * open or apart that is no criterion, such as the Promise or one Review worded its own way, is another part.
 */
const criteriaJudged = (
  output: TrustPanelInput['shown']['run']['output'],
  criteria: readonly string[],
  gaps: readonly string[]
) => {
  const scope = fieldOf(output, 'scope')

  const judged = new Map(
    listOf(scope, 'criteria').flatMap(entry => {
      const criterion = fieldOf(entry, 'criterion')
      const status = fieldOf(entry, 'status')

      return RuntimeType.isString(criterion) && RuntimeType.isString(status) ? [[criterion, status] as const] : []
    })
  )

  const partsApart = new Set([
    ...textsOf(listOf(scope, 'outOfScope'), 'part'),
    ...(strings(fieldOf(scope, 'reported')) ?? []),
    ...[...judged].flatMap(([criterion, status]) =>
      status === 'out_of_scope' || status === 'reported' ? [criterion] : []
    )
  ])

  const open = openParts(output, criteria, gaps)

  for (const [criterion, status] of judged) if (status === 'open') open.add(criterion)

  const statusOf = (criterion: string) => {
    const status = judged.get(criterion)

    if (status === 'met') return 'met'

    if (status === 'open') return 'open'

    if (partsApart.has(criterion)) return 'apart'

    return open.has(criterion) ? 'open' : 'met'
  }

  const statuses = criteria.map(statusOf)
  const other = (parts: ReadonlySet<string>) => [...parts].filter(part => !criteria.includes(part)).length

  return {
    unmet: statuses.filter(status => status === 'open').length,
    apart: statuses.filter(status => status === 'apart').length,
    otherOpen: other(open),
    otherApart: other(partsApart)
  }
}

/** What the review judged of the criteria; one Review put in an out-of-scope case is reported, never met. */
const criteriaRow = ({ unmet, apart, otherOpen, otherApart }: ReturnType<typeof criteriaJudged>, criteria: number) =>
  row(
    'criteria',
    'Acceptance criteria',
    unmet + apart + otherOpen + otherApart > 0 ? 'partial' : 'verified',
    [
      `${Math.max(criteria - unmet - apart, 0)} of ${criteria} met`,
      ...(unmet === 0 ? [] : [`${unmet} open`]),
      ...(apart === 0 ? [] : [`${apart} out of scope`]),
      ...(otherOpen === 0 ? [] : [`${counted(otherOpen, 'other part')} open`]),
      ...(otherApart === 0 ? [] : [`${counted(otherApart, 'other part')} out of scope`])
    ].join(', '),
    'Judged by the review'
  )

const row = (kind: TrustRow['kind'], label: string, status: TrustStatus, detail: string, source: string): TrustRow => ({
  kind,
  status,
  label,
  word: words[status],
  detail,
  source
})

/** The verify Step that ran last, by the newest evidence it recorded. */
const checksRow = (evidence: RunShow['evidence']) => {
  const latest = evidence.reduce<RunShow['evidence'][number] | undefined>(
    (newest, entry) => (newest === undefined || entry.recordedAt > newest.recordedAt ? entry : newest),
    undefined
  )

  if (latest === undefined) return row('checks', 'Checks', 'unproved', 'No verify Step ran', 'No evidence')
  const checks = evidence.filter(entry => entry.step === latest.step && entry.tree === latest.tree)
  const revision = latest.revision.slice(0, 7)
  const failed = checks.filter(entry => entry.status === 'failed' && !entry.preExisting)

  if (failed.length > 0)
    return row(
      'checks',
      'Checks',
      'failed',
      `${failed.map(entry => entry.name).join(', ')} failed at ${revision}`,
      latest.step
    )
  const passed = checks.filter(entry => entry.status === 'passed').length
  const preExisting = checks.length - passed

  const notRun = checks.reduce(
    (sum, entry) => sum + (entry.newNotRun?.length ?? 0) + (entry.skippedSinceBaseline?.length ?? 0),
    0
  )

  return row(
    'checks',
    'Checks',
    notRun === 0 ? 'verified' : 'partial',
    `${passed} passed at ${revision}${preExisting === 0 ? '' : `, ${preExisting} also failing where the branch began`}${notRun === 0 ? '' : `, ${counted(notRun, 'test')} never ran`}`,
    latest.step
  )
}

const forgeRow = (changeRequest: NonNullable<TrustPanelInput['changeRequest']>) => {
  const metadata = changeRequest.providerMetadata
  const state = metadata?.checkState?.toLowerCase()
  const source = 'Reported by the forge'

  if (state === undefined || state === noForgeChecks)
    return row('forge', 'Forge checks', 'unproved', 'The forge reported no checks', source)

  if (forgeFailed.includes(state)) return row('forge', 'Forge checks', 'failed', `Checks ${state} on the forge`, source)

  if (!forgePassed.includes(state))
    return row('forge', 'Forge checks', 'unproved', `Checks ${state} on the forge`, source)

  if (
    metadata?.checkHeadCommitSha !== undefined &&
    metadata.headCommitSha !== undefined &&
    metadata.checkHeadCommitSha !== metadata.headCommitSha
  )
    return row('forge', 'Forge checks', 'unproved', 'Checks passed on an older head', source)

  return row('forge', 'Forge checks', 'verified', 'Checks passed on the forge', source)
}

/** The rows of "Why you can trust this": each kind of evidence the Run has, set apart from what its agents claim. */
export const trustPanel = (input: TrustPanelInput): TrustPanel => {
  const { run, steps, evidence, findings } = input.shown
  const unsettled = reportedUnsettled(run.output)
  const gaps = [...(unsettled ?? []).filter(isScope), ...(unsettled ?? []).filter(item => !isScope(item))]
  const reviews = findings.filter(artifact => artifact.kind === 'review-findings')

  const reported = reviews.flatMap(artifact => listOf(artifact.data, 'findings'))

  // Each review lists those before it again.
  const outOfScope = [
    ...new Map(
      reviews
        .flatMap(artifact => [
          ...listOf(artifact.data, 'outOfScopeFindings'),
          ...listOf(artifact.data, 'approvedFindings').filter(finding => fieldOf(finding, 'item') !== undefined)
        ])
        .map(finding => [
          JSON.stringify([
            fieldOf(finding, 'file') ?? null,
            fieldOf(finding, 'line') ?? null,
            fieldOf(finding, 'subject') === undefined ? null : (fieldOf(finding, 'id') ?? null),
            fieldOf(finding, 'problem') ?? fieldOf(finding, 'detail') ?? null,
            fieldOf(finding, 'item') ?? null
          ]),
          finding
        ])
    ).values()
  ]

  const seats = [...new Set([...reported, ...outOfScope].flatMap(finding => strings(fieldOf(finding, 'seats')) ?? []))]
  const rounds = counted(reviews.length, 'round')
  const settled = reviews.length > 0 && unsettled !== undefined
  const criteria = input.acceptanceCriteria.length
  const judged = criteriaJudged(run.output, input.acceptanceCriteria, gaps)
  const open = gaps.filter(item => !isScope(item)).length

  const claimedBy = steps.flatMap(step => {
    const claims = strings(fieldOf(step.output, 'claims')) ?? []

    return claims.length === 0 ? [] : [{ step: step.name, count: claims.length }]
  })

  const claimCount = claimedBy.reduce((sum, entry) => sum + entry.count, 0)

  const rows = [
    checksRow(evidence),
    criteria === 0
      ? row('criteria', 'Acceptance criteria', 'unproved', 'The Task lists none', 'The Task')
      : !settled
        ? row(
            'criteria',
            'Acceptance criteria',
            'unproved',
            `${counted(criteria, 'criterion')}, none judged`,
            'No settled review'
          )
        : criteriaRow(judged, criteria),
    reviews.length === 0
      ? row('review', 'Review', 'unproved', 'No review ran', 'No reviewer seats')
      : row(
          'review',
          'Review',
          !settled ? 'unproved' : open > 0 ? 'partial' : 'verified',
          `${rounds} · ${counted(reported.length, 'finding')}${outOfScope.length === 0 ? '' : ` · ${outOfScope.length} out of scope`} · ${!settled ? 'not settled' : open > 0 ? `${open} open` : 'none open'}`,
          seats.length === 0 ? 'Reviewer seats' : seats.join(', ')
        ),
    ...(input.changeRequest === undefined ? [] : [forgeRow(input.changeRequest)]),
    row(
      'claims',
      'Agent claims',
      'claims',
      `${counted(claimCount, 'claim')}, not evidence`,
      claimedBy.length === 0 ? 'No Output claims' : claimedBy.map(entry => entry.step).join(', ')
    )
  ].toSorted((left, right) => order.indexOf(left.status) - order.indexOf(right.status))

  const state = rows.some(entry => entry.status === 'failed')
    ? 'failed'
    : rows.some(entry => entry.status === 'partial' || entry.status === 'unproved')
      ? 'partial'
      : 'verified'

  return { state, gaps, rows }
}
