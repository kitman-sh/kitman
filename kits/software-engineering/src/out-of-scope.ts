import { MergedFinding } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'
import * as Tuple from 'effect/Tuple'
import type { ReviewedScope } from './reviewed-scope'

/** The number, from 1, of the case on the Task's Out of scope list it falls in. */
export const outOfScopeCase = { outOfScope: Schema.optional(Schema.Int) }

/** The Task's cases a waiver may name; a blank entry describes none. */
export const listedCases = (cases: readonly string[] | undefined) => (cases ?? []).filter(item => item.trim() !== '')

export const caseOf = (cases: readonly string[], marked: { readonly outOfScope?: number | undefined }) =>
  marked.outOfScope === undefined ? undefined : cases[marked.outOfScope - 1]

export const numberedCases = (cases: readonly string[]) => cases.map((item, index) => `${index + 1}. ${item}`)

export const inCase = (text: string, item: string) => `${text} (Out of scope: ${item})`

/** A finding kept apart, with its case, so a later review judges it again once the Task no longer lists that case. */
export const OutOfScopeFinding = MergedFinding.mapMembers(
  Tuple.map(
    Schema.fieldsAssign({
      severity: Schema.Literals(['major', 'minor']),
      item: Schema.String,
      /** The problem as the seat worded it, without the rule and checked cases a round adds, so a repeat is known. */
      problem: Schema.optionalKey(Schema.String)
    })
  )
)

export type OutOfScopeFinding = typeof OutOfScopeFinding.Type

export const outOfScopeLines = (findings: readonly OutOfScopeFinding[], scope: ReviewedScope | undefined) => [
  ...findings.map(finding => `${finding.id} (${finding.severity}): ${inCase(finding.detail, finding.item)}`),
  ...(scope?.outOfScope ?? []).map(({ part, item }) => inCase(part, item))
]

export const outOfScopeSection = (lines: readonly string[]) =>
  lines.length === 0 ? [] : ['## Out of scope', lines.map(line => `- ${line}`).join('\n')]
