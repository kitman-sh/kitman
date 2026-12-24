import { describe, expect, it } from 'vitest'
import * as Result from 'effect/Result'
import {
  amendIntent,
  describeAmendment,
  followCriteria,
  holdConfigConstraints,
  parseConstraint,
  seedIntent,
  type Intent
} from './intent'

const launched = (text: string) => {
  const parsed = parseConstraint(text)

  if (Result.isFailure(parsed)) throw new Error(parsed.failure.message)

  return parsed.success
}

const amended = (intent: Intent, amendment: Parameters<typeof amendIntent>[1]) => {
  const result = amendIntent(intent, amendment)

  if (Result.isFailure(result)) throw new Error(result.failure.message)

  return result.success
}

describe('seedIntent', () => {
  it('takes the goal from the launch words and holds the launch constraints', () => {
    expect(
      seedIntent({ loop: 'build', launchWords: 'Fix the login page', launchConstraints: [launched('Keep the API')] })
    ).toEqual({
      version: 1,
      goal: 'Fix the login page',
      doneWhen: [],
      constraints: [{ id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'launch' }],
      corrections: true,
      removedConstraintIds: []
    })
  })

  it('takes the goal from the Task and its Acceptance Criteria as doneWhen, when there are no launch words', () => {
    expect(
      seedIntent({
        loop: 'build',
        task: {
          title: 'ENG-1 Login',
          description: 'Users cannot log in.',
          acceptanceCriteria: ['Login works', ' ', 'Tests pass']
        },
        launchConstraints: []
      })
    ).toMatchObject({ goal: 'ENG-1 Login\n\nUsers cannot log in.', doneWhen: ['Login works', 'Tests pass'] })
  })

  it("states the Task's Promise and Out of scope list in the goal", () => {
    expect(
      seedIntent({
        loop: 'build',
        task: {
          title: 'ENG-1 Login',
          description: 'Users cannot log in.',
          acceptanceCriteria: [],
          promise: 'Every user can log in.',
          outOfScope: ['SAML', 'Password reset']
        },
        launchConstraints: []
      })
    ).toMatchObject({
      goal: 'ENG-1 Login\n\nPromise: Every user can log in.\n\nUsers cannot log in.\n\nOut of scope:\n\n- SAML\n- Password reset',
      constraints: []
    })
  })

  it('names the Loop when nothing else says what the Run is for', () => {
    expect(seedIntent({ loop: 'release', launchConstraints: [] }).goal).toBe('Run the release Loop')
  })

  it("holds a Child Run to the work its parent called it for, not to its parent's Task, so its Output can settle it", () => {
    const task = { title: 'ENG-1 Login', description: 'Users cannot log in.', acceptanceCriteria: ['Login works'] }
    const parent = seedIntent({ loop: 'build', task, launchConstraints: [] })

    expect(seedIntent({ loop: 'review', task, launchConstraints: [], parent })).toMatchObject({
      goal: "Do the review work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names. The parent Run works toward:\n\nENG-1 Login\n\nUsers cannot log in.",
      doneWhen: []
    })
  })

  it("quotes a parent's declared goal in a Child Run's goal, and nothing of the Child Run's Task", () => {
    const task = { title: 'ENG-1 Login', description: 'Users cannot log in.', acceptanceCriteria: ['Login works'] }

    const parent = seedIntent({
      loop: 'release',
      task,
      declared: { goal: 'Ship the release', doneWhen: [] },
      launchConstraints: []
    })

    const child = seedIntent({ loop: 'review', task, declared: 'task', child: true, launchConstraints: [], parent })

    expect(child).toMatchObject({
      goal: "Do the review work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names. The parent Run works toward:\n\nShip the release",
      doneWhen: []
    })
    expect(
      [child.goal, ...child.doneWhen, ...child.constraints.map(constraint => constraint.text)].join('\n')
    ).not.toMatch(/ENG-1|log in|Login works/)
  })

  it('holds a Child Run whose parent has no Intent to its call, with nothing of its Task and nothing inherited', () => {
    const child = seedIntent({
      loop: 'review',
      task: { title: 'ENG-1 Login', promise: 'Login works', acceptanceCriteria: ['Login works'], outOfScope: ['SSO'] },
      declared: 'task',
      child: true,
      launchConstraints: [],
      planOutOfScope: ['Billing']
    })

    expect(child).toEqual({
      version: 1,
      goal: "Do the review work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names.",
      doneWhen: [],
      constraints: [
        { id: 'plan:1', text: 'Out of scope: Billing', kind: 'semantic', severity: 'block', source: 'plan' }
      ],
      corrections: true,
      removedConstraintIds: []
    })
  })

  it("leaves out a parent's goal that is private to a Team the Child Run is not in", () => {
    const parent = seedIntent({ loop: 'build', launchWords: 'Rotate the leaked key', launchConstraints: [] })

    expect(
      seedIntent({ loop: 'review', child: true, parent, parentGoalPrivate: true, launchConstraints: [] }).goal
    ).toBe(
      "Do the review work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names."
    )
  })

  it('gives a Child Run an empty done-when list whatever its Loop declares', () => {
    expect(
      seedIntent({
        loop: 'review',
        declared: { goal: 'Review', doneWhen: ['Reviewed'] },
        child: true,
        launchConstraints: []
      }).doneWhen
    ).toEqual([])
  })
})

describe("seedIntent from its Loop's declaration", () => {
  const task = {
    title: 'ENG-1 Login',
    description: 'Users cannot log in.',
    promise: 'People log in',
    acceptanceCriteria: ['Login works'],
    outOfScope: ['SSO']
  }

  const declared = { goal: 'Ship the next release', doneWhen: ['The release is deployed'] }

  it('holds a top-level Run to its Loop’s declared goal and list, with nothing of its Task', () => {
    const intent = seedIntent({ loop: 'release', task, declared, launchConstraints: [] })

    expect(intent).toMatchObject({ goal: 'Ship the next release', doneWhen: ['The release is deployed'] })
    expect(
      [intent.goal, ...intent.doneWhen, ...intent.constraints.map(constraint => constraint.text)].join('\n')
    ).not.toMatch(/ENG-1|log in|People log in|Login works|SSO/)
  })

  it('takes launch words as the goal, with an empty done-when list', () => {
    expect(
      seedIntent({ loop: 'release', task, declared, launchWords: 'Ship 0.12.0', launchConstraints: [] })
    ).toMatchObject({ goal: 'Ship 0.12.0', doneWhen: [] })
  })

  it('takes the goal and done-when list from the Task for a Loop that says task', () => {
    expect(seedIntent({ loop: 'build', task, declared: 'task', launchConstraints: [] })).toMatchObject({
      goal: 'ENG-1 Login\n\nPromise: People log in\n\nUsers cannot log in.\n\nOut of scope:\n\n- SSO',
      doneWhen: ['Login works']
    })
    expect(
      seedIntent({ loop: 'build', task, declared: 'task', launchWords: 'Fix it', launchConstraints: [] })
    ).toMatchObject({
      goal: 'Fix it',
      doneWhen: ['Login works']
    })
  })

  it('seeds from the Task when the manifest predates declarations', () => {
    expect(seedIntent({ loop: 'release', task, launchConstraints: [] })).toEqual(
      seedIntent({ loop: 'release', task, declared: 'task', launchConstraints: [] })
    )
  })

  it("names its parent's goal for a Child Run without a Task", () => {
    const parent = seedIntent({ loop: 'build', launchWords: 'Fix it', launchConstraints: [] })

    expect(seedIntent({ loop: 'conductor', launchConstraints: [], parent }).goal).toBe(
      "Do the conductor work its parent Run's call input asks for, and report in its Output the result of that work on what the call input names. The parent Run works toward:\n\nFix it"
    )
  })

  it("keeps a Child Run's launch words as its goal", () => {
    const parent = seedIntent({ loop: 'build', launchWords: 'Fix it', launchConstraints: [] })

    expect(seedIntent({ loop: 'review', launchWords: 'Review the fix', launchConstraints: [], parent }).goal).toBe(
      'Review the fix'
    )
  })

  it("gives a Child Run its parent's current constraints, marked as from the parent", () => {
    const parent = seedIntent({
      loop: 'build',
      launchWords: 'Fix it',
      launchConstraints: [launched('rule:protected_paths:migrations/**'), launched('Keep the API')]
    })

    const child = seedIntent({ loop: 'review', launchConstraints: [], parent })

    expect(child.constraints).toEqual([
      {
        id: 'c1',
        text: 'Do not touch migrations/**',
        kind: 'rule',
        severity: 'block',
        source: 'parent',
        rule: { kind: 'protected_paths', globs: ['migrations/**'] }
      },
      { id: 'c2', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'parent' }
    ])
  })

  it('never brings back a constraint a human removed, through inheritance or a later seed', () => {
    const parent = amended(
      seedIntent({ loop: 'build', launchWords: 'Fix it', launchConstraints: [launched('Keep the API')] }),
      { kind: 'remove_constraint', id: 'c1' }
    )

    const resurrected: Intent = {
      ...parent,
      constraints: [{ id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'launch' }]
    }

    const child = seedIntent({ loop: 'review', launchConstraints: [launched('Be brief')], parent: resurrected })

    expect(child.constraints.map(constraint => constraint.id)).toEqual(['c2'])
    expect(child.removedConstraintIds).toEqual(['c1', expect.stringMatching(/^repository:config:/u)])
  })
})

describe('seedIntent from the repository and the plan', () => {
  const standing = [{ id: 'sc-1', ...launched('rule:protected_paths:db/migrations/released/**') }]

  it('holds the repository’s standing constraints and the plan’s out-of-scope items', () => {
    expect(
      seedIntent({
        loop: 'build',
        launchConstraints: [launched('Keep the API')],
        repositoryConstraints: standing,
        planOutOfScope: ['SAML', 'Self-service sign-up']
      }).constraints
    ).toEqual([
      {
        id: 'repository:sc-1',
        text: 'Do not touch db/migrations/released/**',
        kind: 'rule',
        severity: 'block',
        source: 'repository',
        rule: { kind: 'protected_paths', globs: ['db/migrations/released/**'] }
      },
      { id: 'plan:1', text: 'Out of scope: SAML', kind: 'semantic', severity: 'block', source: 'plan' },
      { id: 'plan:2', text: 'Out of scope: Self-service sign-up', kind: 'semantic', severity: 'block', source: 'plan' },
      { id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'launch' }
    ])
  })

  it('gives a Child Run each seed once, and leaves out what a human removed from its parent', () => {
    const parent = amended(
      seedIntent({
        loop: 'build',
        launchConstraints: [],
        repositoryConstraints: standing,
        planOutOfScope: ['SAML', 'SCIM']
      }),
      { kind: 'remove_constraint', id: 'plan:1' }
    )

    const child = seedIntent({
      loop: 'review',
      launchConstraints: [],
      repositoryConstraints: standing,
      planOutOfScope: ['SAML', 'SCIM'],
      parent
    })

    expect(child.constraints.map(constraint => `${constraint.id} ${constraint.source}`)).toEqual([
      'repository:sc-1 parent',
      'plan:2 parent'
    ])
  })
})

describe('amendIntent', () => {
  const seeded = seedIntent({ loop: 'build', launchWords: 'Fix it', launchConstraints: [launched('Keep the API')] })

  it('bumps the version for each amendment kind', () => {
    expect(amended(seeded, { kind: 'set_goal', goal: 'Fix it properly' })).toMatchObject({
      version: 2,
      goal: 'Fix it properly'
    })

    expect(
      amended(seeded, { kind: 'add_constraint', constraint: launched('rule:protected_paths:a/**,b/*.ts') })
    ).toMatchObject({
      version: 2,
      constraints: [
        { id: 'c1' },
        { id: 'c2', source: 'human', kind: 'rule', rule: { kind: 'protected_paths', globs: ['a/**', 'b/*.ts'] } }
      ]
    })

    expect(amended(seeded, { kind: 'remove_constraint', id: 'c1' })).toMatchObject({
      version: 2,
      constraints: [],
      removedConstraintIds: ['c1', expect.stringMatching(/^repository:config:/u)]
    })

    expect(amended(seeded, { kind: 'set_corrections', on: false })).toMatchObject({ version: 2, corrections: false })
  })

  it('gives a constraint added after a removal a fresh id', () => {
    const removed = amended(seeded, { kind: 'remove_constraint', id: 'c1' })

    expect(amended(removed, { kind: 'add_constraint', constraint: launched('Be brief') }).constraints).toEqual([
      { id: 'c2', text: 'Be brief', kind: 'semantic', severity: 'block', source: 'human' }
    ])
  })

  it('edits a constraint in one version: the new wording takes its place under a fresh id', () => {
    const twice = amended(seeded, { kind: 'add_constraint', constraint: launched('Be brief') })

    expect(amended(twice, { kind: 'edit_constraint', id: 'c1', constraint: launched('Keep the public API') })).toEqual({
      ...twice,
      version: 3,
      constraints: [
        { id: 'c3', text: 'Keep the public API', kind: 'semantic', severity: 'block', source: 'human' },
        { id: 'c2', text: 'Be brief', kind: 'semantic', severity: 'block', source: 'human' }
      ],
      removedConstraintIds: ['c1', expect.stringMatching(/^repository:config:/u)]
    })
    expect(describeAmendment({ kind: 'edit_constraint', id: 'c1', constraint: launched('Keep the public API') })).toBe(
      'Changed c1 to "Keep the public API"'
    )
  })

  it('refuses to edit a constraint the Intent does not hold', () => {
    const result = amendIntent(seeded, { kind: 'edit_constraint', id: 'c9', constraint: launched('Be brief') })

    expect(Result.isFailure(result) && result.failure._tag).toBe('ConstraintNotFound')
  })

  it('refuses to remove a constraint the Intent does not hold', () => {
    const result = amendIntent(seeded, { kind: 'remove_constraint', id: 'c9' })

    expect(Result.isFailure(result) && result.failure._tag).toBe('ConstraintNotFound')
  })
})

describe('parseConstraint', () => {
  it('spells a protected_paths rule', () => {
    expect(parseConstraint('rule:protected_paths:migrations/**, *.lock')).toEqual(
      Result.succeed({
        text: 'Do not touch migrations/**, *.lock',
        kind: 'rule',
        severity: 'block',
        rule: { kind: 'protected_paths', globs: ['migrations/**', '*.lock'] }
      })
    )
  })

  it.each(['rule:protected_paths:', 'rule:protected_paths: , ', 'rule:forbidden:x', 'rule:'])(
    'refuses %j with how to spell a rule',
    text => {
      const result = parseConstraint(text)

      expect(Result.isFailure(result) && result.failure.message).toMatch(/rule:protected_paths:<glob>\[,<glob>…\]/)
    }
  )

  it('reads any other text as a semantic constraint', () => {
    expect(parseConstraint('  Do not change the public API  ')).toEqual(
      Result.succeed({ text: 'Do not change the public API', kind: 'semantic', severity: 'block' })
    )
  })
})

describe('followCriteria', () => {
  const amended: Intent = {
    version: 3,
    goal: 'Amended goal',
    doneWhen: ['Login works', 'Logout works'],
    constraints: [{ id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'human' }],
    corrections: false,
    removedConstraintIds: ['plan:1']
  }

  it("changes only the done-when list, to the Task's trimmed criteria without blank ones, in its order", () => {
    expect(followCriteria(amended, ['  Logout works ', '', '   ', 'SSO works'])).toEqual({
      ...amended,
      version: 4,
      doneWhen: ['Logout works', 'SSO works']
    })
  })

  it('makes no version when only whitespace or blank items changed', () => {
    expect(followCriteria(amended, [' Login works', '', 'Logout works  '])).toBeUndefined()
  })
})

describe('holdConfigConstraints', () => {
  const seeded: Intent = {
    version: 1,
    goal: 'Fix the login page',
    doneWhen: [],
    constraints: [{ id: 'c1', text: 'Keep the API', kind: 'semantic', severity: 'block', source: 'launch' }],
    corrections: true,
    removedConstraintIds: []
  }

  it("holds the Run to the config's constraints as the repository's, after those it holds", () => {
    const held = holdConfigConstraints(seeded, [
      launched('No new dependencies'),
      launched('rule:protected_paths:db/**')
    ])

    expect(held?.intent.version).toBe(2)
    expect(held?.intent.constraints).toEqual([
      seeded.constraints[0],
      {
        id: expect.stringMatching(/^repository:config:/u),
        text: 'No new dependencies',
        kind: 'semantic',
        severity: 'block',
        source: 'repository'
      },
      {
        id: expect.stringMatching(/^repository:config:/u),
        text: 'Do not touch db/**',
        kind: 'rule',
        severity: 'block',
        source: 'repository',
        rule: { kind: 'protected_paths', globs: ['db/**'] }
      }
    ])
    expect(held?.added.map(constraint => constraint.text)).toEqual(['No new dependencies', 'Do not touch db/**'])
  })

  it('gives a constraint the same id at every read, and adds nothing the Run already holds', () => {
    const first = holdConfigConstraints(seeded, [launched('No new dependencies')])

    expect(first).toBeDefined()
    expect(holdConfigConstraints(first?.intent ?? seeded, [launched(' No new dependencies ')])).toBeUndefined()
  })

  it('never brings back a constraint a person removed', () => {
    const first = holdConfigConstraints(seeded, [launched('No new dependencies')])
    const id = first?.added[0]?.id ?? ''
    const removed = amended(first?.intent ?? seeded, { kind: 'remove_constraint', id })

    expect(holdConfigConstraints(removed, [launched('No new dependencies')])).toBeUndefined()
  })

  it.each([
    ['removed', { kind: 'remove_constraint', id: 'repository:sc-1' }],
    ['edited', { kind: 'edit_constraint', id: 'repository:sc-1', constraint: launched('No new packages') }]
  ] as const)('never brings back the text of a standing constraint a person %s', (_, amendment) => {
    const standing: Intent = {
      ...seeded,
      constraints: [
        {
          id: 'repository:sc-1',
          text: 'No new dependencies',
          kind: 'semantic',
          severity: 'block',
          source: 'repository'
        }
      ]
    }

    expect(holdConfigConstraints(amended(standing, amendment), [launched('No new dependencies')])).toBeUndefined()
  })

  it('never brings back the text of a constraint removed before removals named its config id', () => {
    const standing: Intent = {
      ...seeded,
      constraints: [
        {
          id: 'repository:sc-1',
          text: 'No new dependencies',
          kind: 'semantic',
          severity: 'block',
          source: 'repository'
        }
      ]
    }

    const removedEarlier: Intent = {
      ...standing,
      version: 2,
      constraints: [],
      removedConstraintIds: ['repository:sc-1']
    }

    expect(holdConfigConstraints(removedEarlier, [launched('No new dependencies')], [standing])).toBeUndefined()
    expect(holdConfigConstraints(removedEarlier, [launched('No new dependencies')])).toBeDefined()
  })

  it('adds no copy of a constraint a Child Run inherited with the same text', () => {
    const inherited: Intent = {
      ...seeded,
      constraints: [
        { id: 'repository:sc-1', text: 'No new dependencies', kind: 'semantic', severity: 'block', source: 'parent' }
      ]
    }

    expect(holdConfigConstraints(inherited, [launched('No new dependencies')])).toBeUndefined()
  })

  it('adds no copy of a standing constraint Kitman holds with the same text', () => {
    const standing: Intent = {
      ...seeded,
      constraints: [
        {
          id: 'repository:sc-1',
          text: 'No new dependencies',
          kind: 'semantic',
          severity: 'block',
          source: 'repository'
        }
      ]
    }

    expect(holdConfigConstraints(standing, [launched('No new dependencies')])).toBeUndefined()
  })
})
