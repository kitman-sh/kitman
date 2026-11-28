import { describe, expect, it } from 'vitest'
import { assigneeMenu } from './assignee-menu'

const people = [
  { id: 'ada', name: 'Ada Lovelace', email: 'ada@example.com' },
  { id: 'bob', name: 'Bob Marley', email: 'bob@kitman.sh' }
]

const loops = [
  { id: 'plan', title: 'Plan' },
  { id: 'build', title: 'Build' },
  { id: 'research', title: 'Research' }
]

const menu = (input: Partial<Parameters<typeof assigneeMenu>[0]> = {}) =>
  assigneeMenu({ people, loops, teamId: 'team-1', typeLoop: 'build', query: '', ...input })

const labels = (groups: ReturnType<typeof assigneeMenu>) =>
  groups.map(group => [group.label, group.options.map(option => option.label)])

describe('the assignee menu model', () => {
  it("lists people first, then the Loops the Task's Team can run, its Type's default Loop first", () => {
    expect(labels(menu())).toEqual([
      ['People', ['No assignee', 'Ada Lovelace', 'Bob Marley']],
      ['Loops', ['Build agent', 'Plan agent', 'Research agent']]
    ])
    expect(menu()[1]?.options[0]).toMatchObject({ kind: 'loop', id: 'build', hint: 'Type default' })
  })

  it('filters people by name or email and Loops by title or id, ignoring case', () => {
    expect(labels(menu({ query: 'KITMAN' }))).toEqual([['People', ['Bob Marley']]])
    expect(labels(menu({ query: ' ad' }))).toEqual([['People', ['Ada Lovelace']]])
    expect(labels(menu({ query: 'res' }))).toEqual([['Loops', ['Research agent']]])
    expect(menu({ query: 'nobody matches' })).toEqual([])
  })

  it('offers no Loops when the Task has no Team', () => {
    expect(labels(menu({ teamId: undefined }))).toEqual([['People', ['No assignee', 'Ada Lovelace', 'Bob Marley']]])
  })

  it('offers to stop the working agent instead of a second Loop', () => {
    const groups = menu({ agent: { runId: 'run-1', loop: { id: 'build', title: 'Build' } } })

    expect(groups[1]?.options[0]).toEqual({ kind: 'stop', runId: 'run-1', label: 'Stop Build agent' })
    expect(groups[1]?.options.slice(1).every(option => option.kind === 'loop' && option.disabled)).toBe(true)
  })
})
