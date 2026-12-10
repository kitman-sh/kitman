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
  /** The Loop manifest's declaration; left out for a Kit built before Loops declared one, which seeds from the Task. */
  readonly declared?: LoopIntent
  /** The Run has a parent Run. */
  readonly child?: boolean
  /** A Child Run's parent's current Intent; a parent admitted before Runs had an Intent has none. */
  readonly parent?: Intent
  /** The parent's goal is private to a Team the Child Run is not in. */
  readonly parentGoalPrivate?: boolean
}

/** A Task's acceptance criteria as a done-when list: trimmed, without blank ones, in the Task's order. */
const doneWhenOf = (criteria: readonly string[]) =>
  criteria.flatMap(criterion => {
    const trimmed = criterion.trim()

    return trimmed === '' ? [] : [trimmed]
  })

/** What a Loop's manifest says its Runs are held to. */
export type LoopIntent = 'task' | { readonly goal: string; readonly doneWhen: readonly string[] }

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

  const child = seed.child === true || seed.parent !== undefined
  const declared = seed.declared === undefined || seed.declared === 'task' ? undefined : seed.declared
  const task = child || declared !== undefined ? undefined : seed.task
  const outOfScope = task?.outOfScope ?? []

  const taskGoal =
    task === undefined
      ? undefined
      : [
          task.title,
          task.promise === undefined ? undefined : `Promise: ${task.promise}`,
          task.description,
          outOfScope.length === 0 ? undefined : `Out of scope:\n\n${outOfScope.map(item => `- ${item}`).join('\n')}`
        ]
          .filter(part => part !== undefined && part.trim() !== '')
          .join('\n\n')

  // A Child Run's Output cannot show its parent's Task done; the parent's own evidence settles that.
  const call = `Do the ${seed.loop} work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names.`

  const childGoal = !child
    ? undefined
    : seed.parent === undefined || seed.parentGoalPrivate === true
      ? call
      : `${call} The parent Run works toward:\n\n${seed.parent.goal}`

  const launchWords = seed.launchWords?.trim()

  const doneWhen =
    child || (declared !== undefined && launchWords)
      ? []
      : declared !== undefined
        ? declared.doneWhen
        : doneWhenOf(task?.acceptanceCriteria ?? [])

  return {
    version: 1,
    goal: launchWords || childGoal || declared?.goal || taskGoal || `Run the ${seed.loop} Loop`,
    doneWhen,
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

/** A stable id for a constraint of the repository's `kitman.config.ts`, the same at every read of its text. */
const configConstraintId = (text: string) => {
  // FNV-1a, 64-bit: no collision in the few constraints a repository names, and needs no crypto here.
  let hash = 0xcbf29ce484222325n

  for (const byte of new TextEncoder().encode(text)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)

  return `repository:config:${hash.toString(16).padStart(16, '0')}`
}

/** What a person removing `constraint` rules out: its id, and the config's constraint of its text. */
const removalOf = (constraint: Constraint) => [constraint.id, configConstraintId(constraint.text)]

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
    case 'remove_constraint': {
      const removing = intent.constraints.find(constraint => constraint.id === amendment.id)

      return removing === undefined
        ? Result.fail(new ConstraintNotFound({ message: `The Intent has no constraint ${amendment.id}` }))
        : Result.succeed({
            ...next,
            constraints: intent.constraints.filter(constraint => constraint.id !== amendment.id),
            removedConstraintIds: [...new Set([...intent.removedConstraintIds, ...removalOf(removing)])]
          })
    }

    case 'edit_constraint': {
      const editing = intent.constraints.find(constraint => constraint.id === amendment.id)

      if (editing === undefined)
        return Result.fail(new ConstraintNotFound({ message: `The Intent has no constraint ${amendment.id}` }))

      const removed = [...new Set([...intent.removedConstraintIds, ...removalOf(editing)])]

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

/**
 * The next version holding the constraints of the repository's `kitman.config.ts` the Intent lacks, after those it
 * holds, with those it added; undefined when it lacks none. One the Intent holds by text, or whose text a person removed
 * in any constraint, of this or an `earlier` version, is not added.
 */
export const holdConfigConstraints = (
  intent: Intent,
  specs: readonly ConstraintSpec[],
  earlier: readonly Intent[] = []
) => {
  const removedTexts = new Set(
    earlier.flatMap(version =>
      version.constraints.flatMap(constraint =>
        intent.removedConstraintIds.includes(constraint.id) ? [constraint.text] : []
      )
    )
  )

  const added: Constraint[] = []

  for (const spec of specs) {
    const id = configConstraintId(spec.text)

    const holds = [...intent.constraints, ...added].some(
      constraint => constraint.id === id || constraint.text === spec.text
    )

    const removed = intent.removedConstraintIds.includes(id) || removedTexts.has(spec.text)

    if (!holds && !removed) added.push({ id, ...spec, source: 'repository' })
  }

  return added.length === 0
    ? undefined
    : { intent: { ...intent, version: intent.version + 1, constraints: [...intent.constraints, ...added] }, added }
}

export const criteriaChanged = 'Acceptance criteria changed on the Task'

/** The next version holding the Task's current acceptance criteria; undefined when the Intent already holds them. */
export const followCriteria = (intent: Intent, acceptanceCriteria: readonly string[]): Intent | undefined => {
  const doneWhen = doneWhenOf(acceptanceCriteria)

  return doneWhen.length === intent.doneWhen.length && doneWhen.every((item, index) => item === intent.doneWhen[index])
    ? undefined
    : { ...intent, version: intent.version + 1, doneWhen }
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
