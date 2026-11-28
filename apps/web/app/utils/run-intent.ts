import type { RunIntentConstraint } from '@kitman/core'

/** A constraint as a person spells it to amend it: a rule's spelling parses back to the same rule. */
export const constraintSpelling = (constraint: RunIntentConstraint) =>
  constraint.rule === undefined ? constraint.text : `rule:${constraint.rule.kind}:${constraint.rule.globs.join(',')}`
