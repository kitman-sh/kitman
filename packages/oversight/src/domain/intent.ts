import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'

export const ConstraintKind = Schema.Literals(['rule', 'semantic'])

export const ConstraintSeverity = Schema.Literals(['block', 'warn'])

export const ConstraintSource = Schema.Literals(['launch', 'repository', 'plan', 'parent', 'human'])

export const ProtectedPathsRule = Schema.Struct({
  kind: Schema.Literal('protected_paths'),
  globs: Schema.Array(Schema.String)
})

export const Constraint = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  kind: ConstraintKind,
  severity: ConstraintSeverity,
  source: ConstraintSource,
  rule: Schema.optionalKey(ProtectedPathsRule)
})

export type Constraint = typeof Constraint.Type

/** A constraint as spelled, before an Intent gives it an id and a source. */
export type ConstraintSpec = Omit<Constraint, 'id' | 'source'>

export const Intent = Schema.Struct({
  version: Schema.Int,
  goal: Schema.String,
  doneWhen: Schema.Array(Schema.String),
  constraints: Schema.Array(Constraint),
  corrections: Schema.Boolean,
  /** Constraints a human removed; nothing adds them back. */
  removedConstraintIds: Schema.Array(Schema.String)
})

export type Intent = typeof Intent.Type

export class ConstraintSpellingInvalid extends Schema.TaggedError<ConstraintSpellingInvalid>()(
  'ConstraintSpellingInvalid',
  { message: Schema.String }
) {}

export class ConstraintNotFound extends Schema.TaggedError<ConstraintNotFound>()('ConstraintNotFound', {
  message: Schema.String
}) {}

const ruleSpelling =
  'Spell a rule as rule:protected_paths:<glob>[,<glob>…], for example rule:protected_paths:migrations/**,*.lock'

/** Reads a constraint as a person spells it: `rule:protected_paths:<glob>[,<glob>…]`, or any other text as semantic. */
export const parseConstraint = (spelled: string): Result.Result<ConstraintSpec, ConstraintSpellingInvalid> => {
  const text = spelled.trim()

  if (!text.startsWith('rule:')) return Result.succeed({ text, kind: 'semantic', severity: 'block' })

  const globs = text.startsWith('rule:protected_paths:')
    ? text
        .slice('rule:protected_paths:'.length)
        .split(',')
        .map(glob => glob.trim())
        .filter(glob => glob !== '')
    : []

  if (globs.length === 0) return Result.fail(new ConstraintSpellingInvalid({ message: `"${text}": ${ruleSpelling}` }))

  return Result.succeed({
    text: `Do not touch ${globs.join(', ')}`,
    kind: 'rule',
    severity: 'block',
    rule: { kind: 'protected_paths', globs }
  })
}

const nextConstraintId = (taken: readonly string[]) =>
  `c${Math.max(0, ...taken.map(id => Number(/^c(\d+)$/.exec(id)?.[1] ?? 0))) + 1}`

const withConstraint = (
  constraints: readonly Constraint[],
  removed: readonly string[],
  spec: ConstraintSpec,
  source: Constraint['source']
): readonly Constraint[] => [
  ...constraints,
  { id: nextConstraintId([...constraints.map(constraint => constraint.id), ...removed]), ...spec, source }
]

export type IntentSeed = {
  readonly loop: string
  readonly launchWords?: string
  readonly task?: {
    readonly title: string
    readonly description?: string
    readonly acceptanceCriteria: readonly string[]
    readonly promise?: string
    readonly outOfScope?: readonly string[]
  }
  readonly launchConstraints: readonly ConstraintSpec[]
  /** The RepoBinding's standing constraints, by their own id. */
  readonly repositoryConstraints?: readonly (ConstraintSpec & { readonly id: string })[]
  /** The out-of-scope list of the plan the Task came from. */
  readonly planOutOfScope?: readonly string[]
  /** A Child Run's parent's current Intent. */
  readonly parent?: Intent
}

/** Version 1 of a Run's Intent, from what Kitman knows when it admits the Run. */
export const seedIntent = (seed: IntentSeed): Intent => {
  const removed = seed.parent?.removedConstraintIds ?? []

  const inherited = (seed.parent?.constraints ?? [])
    .filter(constraint => !removed.includes(constraint.id))
    .map(constraint => ({ ...constraint, source: 'parent' as const }))

  // Ids are stable per seed, so a Child Run holds what its parent already passed on, or removed, once.
  const seeded: readonly Constraint[] = [
    ...(seed.repositoryConstraints ?? []).map(({ id, ...spec }) => ({
      ...spec,
      id: `repository:${id}`,
      source: 'repository' as const
    })),
    ...(seed.planOutOfScope ?? []).map((item, index) => ({
      id: `plan:${index + 1}`,
      text: `Out of scope: ${item}`,
      kind: 'semantic' as const,
      severity: 'block' as const,
      source: 'plan' as const
    }))
  ].filter(constraint => !removed.includes(constraint.id) && !inherited.some(held => held.id === constraint.id))

  const outOfScope = seed.task?.outOfScope ?? []

  const taskGoal =
    seed.task === undefined
      ? undefined
      : [
          seed.task.title,
          seed.task.promise === undefined ? undefined : `Promise: ${seed.task.promise}`,
          seed.task.description,
          outOfScope.length === 0 ? undefined : `Out of scope:\n\n${outOfScope.map(item => `- ${item}`).join('\n')}`
        ]
          .filter(part => part !== undefined && part.trim() !== '')
          .join('\n\n')

  // A Child Run's Output cannot show its parent's Task done; the parent's own evidence settles that.
  const childGoal =
    seed.parent === undefined
      ? undefined
      : `Do the ${seed.loop} work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names. The parent Run works toward:\n\n${taskGoal || seed.parent.goal}`

  return {
    version: 1,
    goal: seed.launchWords?.trim() || childGoal || taskGoal || `Run the ${seed.loop} Loop`,
    doneWhen:
      seed.parent === undefined
        ? (seed.task?.acceptanceCriteria ?? []).map(criterion => criterion.trim()).filter(criterion => criterion !== '')
        : [],
    constraints: seed.launchConstraints.reduce<readonly Constraint[]>(
      (constraints, spec) => withConstraint(constraints, removed, spec, 'launch'),
      [...inherited, ...seeded]
    ),
    corrections: true,
    removedConstraintIds: removed
  }
}

export type IntentAmendment =
  | { readonly kind: 'set_goal'; readonly goal: string }
  | { readonly kind: 'add_constraint'; readonly constraint: ConstraintSpec }
  | { readonly kind: 'remove_constraint'; readonly id: string }
  | { readonly kind: 'edit_constraint'; readonly id: string; readonly constraint: ConstraintSpec }
  | { readonly kind: 'set_corrections'; readonly on: boolean }

/** The next version of an Intent after its Delivery Owner amends it. */
export const amendIntent = (intent: Intent, amendment: IntentAmendment): Result.Result<Intent, ConstraintNotFound> => {
  const next = { ...intent, version: intent.version + 1 }

  switch (amendment.kind) {
    case 'set_goal':
      return Result.succeed({ ...next, goal: amendment.goal.trim() })
    case 'add_constraint':
      return Result.succeed({
        ...next,
        constraints: withConstraint(intent.constraints, intent.removedConstraintIds, amendment.constraint, 'human')
      })
    case 'remove_constraint':
      return intent.constraints.some(constraint => constraint.id === amendment.id)
        ? Result.succeed({
            ...next,
            constraints: intent.constraints.filter(constraint => constraint.id !== amendment.id),
            removedConstraintIds: [...intent.removedConstraintIds, amendment.id]
          })
        : Result.fail(new ConstraintNotFound({ message: `The Intent has no constraint ${amendment.id}` }))
    case 'edit_constraint': {
      if (!intent.constraints.some(constraint => constraint.id === amendment.id))
        return Result.fail(new ConstraintNotFound({ message: `The Intent has no constraint ${amendment.id}` }))
      const removed = [...intent.removedConstraintIds, amendment.id]

      // A fresh id, so Drift Reports against the old wording stay with it.
      const edited: Constraint = {
        id: nextConstraintId([...intent.constraints.map(constraint => constraint.id), ...removed]),
        ...amendment.constraint,
        source: 'human'
      }

      return Result.succeed({
        ...next,
        constraints: intent.constraints.map(constraint => (constraint.id === amendment.id ? edited : constraint)),
        removedConstraintIds: removed
      })
    }

    case 'set_corrections':
      return Result.succeed({ ...next, corrections: amendment.on })
  }
}

/** One line saying what an amendment changed, for an Intent version's history. */
export const describeAmendment = (amendment: IntentAmendment) => {
  switch (amendment.kind) {
    case 'set_goal':
      return 'Set the goal'
    case 'add_constraint':
      return `Added "${amendment.constraint.text}"`
    case 'remove_constraint':
      return `Removed ${amendment.id}`
    case 'edit_constraint':
      return `Changed ${amendment.id} to "${amendment.constraint.text}"`
    case 'set_corrections':
      return `Switched corrections ${amendment.on ? 'on' : 'off'}`
  }
}

/** The Intent as an agent Step's brief states it. */
export const renderIntentBrief = (intent: Intent) =>
  [
    `Goal: ${intent.goal}`,
    intent.doneWhen.length === 0
      ? undefined
      : `Done when:\n\n${intent.doneWhen.map(condition => `- ${condition}`).join('\n')}`,
    intent.constraints.length === 0
      ? undefined
      : `Constraints:\n\n${intent.constraints.map(constraint => `- ${constraint.text} (${constraint.severity === 'block' ? 'must hold' : 'should hold'})`).join('\n')}`
  ]
    .filter(part => part !== undefined)
    .join('\n\n')
