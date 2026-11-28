import { describe, expect, test } from 'vitest'
import { personOf, pickupOwner, picksUp, UserId, WorkflowState, WorkflowStateId } from './index'

const state = (id: string, agentPickup: boolean) =>
  new WorkflowState({
    id: WorkflowStateId.make(id),
    name: id,
    category: 'unstarted',
    position: 0,
    color: '#000000',
    agentPickup
  })

const team = { states: [state('todo', false), state('ready', true), state('agents', true)] }

const sid = (id: string) => WorkflowStateId.make(id)

describe('agent pickup', () => {
  test('fires when a Task enters a pickup state from one that is not', () => {
    expect(picksUp(team, sid('todo'), sid('ready'))).toBe(true)
  })

  test('does not fire between two pickup states, out of one, or between two others', () => {
    expect(picksUp(team, sid('ready'), sid('agents'))).toBe(false)
    expect(picksUp(team, sid('ready'), sid('todo'))).toBe(false)
    expect(picksUp({ states: [...team.states, state('doing', false)] }, sid('todo'), sid('doing'))).toBe(false)
  })
})

describe('the Delivery Owner of a picked-up Task', () => {
  const ada = UserId.make('ada')
  const bob = UserId.make('bob')
  const zed = UserId.make('zed')

  test('is the person behind its mover, else its assignee, else the person behind its creator', () => {
    expect(pickupOwner({ mover: ada, assigneeId: bob, creator: zed })).toBe(ada)
    expect(pickupOwner({ mover: undefined, assigneeId: bob, creator: zed })).toBe(bob)
    expect(pickupOwner({ mover: undefined, creator: zed })).toBe(zed)
    expect(pickupOwner({ mover: undefined, creator: undefined })).toBeUndefined()
  })
})

describe('the person an actor is', () => {
  test('is a person, or the person a tool acts for', () => {
    expect(personOf({ type: 'human', id: 'ada' })).toBe('ada')
    expect(personOf({ type: 'agent', id: 'tool-1', onBehalfOf: 'ada' })).toBe('ada')
    expect(personOf({ type: 'agent', id: 'run:1' })).toBeUndefined()
    expect(personOf({ type: 'system', id: 'triage_rule:1' })).toBeUndefined()
  })
})
