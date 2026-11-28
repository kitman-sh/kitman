import * as Result from 'effect/Result'
import { describe, expect, test } from 'vitest'
import { removeTaskType, TaskType, TaskTypeId, taskTypeFor, taskTypeNameTaken, type TaskOutcome } from './index'

const type = (id: string, name: string, outcome?: TaskOutcome, isDefault = false) =>
  new TaskType({
    id: TaskTypeId.make(id),
    workspaceId: 'acme',
    name,
    color: '#5e6ad2',
    ...(outcome === undefined ? undefined : { outcome }),
    position: 0,
    isDefault
  })

const feature = type('feature', 'Feature', 'feature', true)

const bug = type('bug', 'Bug', 'bug')

const hotfix = type('hotfix', 'Hotfix', 'bug')

const query = type('query', 'Query')

describe('Task Type names', () => {
  test('are taken by another Type of the same name in any case, but not by the Type itself', () => {
    expect(taskTypeNameTaken([feature, bug], 'BUG')).toBe(true)
    expect(taskTypeNameTaken([feature, bug], 'Bug', bug.id)).toBe(false)
    expect(taskTypeNameTaken([feature, bug], 'Query')).toBe(false)
  })
})

describe('Removing a Task Type', () => {
  test('names a replacement that keeps its place, its Tasks moving there', () => {
    expect(removeTaskType([feature, bug, hotfix], hotfix.id, bug.id)).toEqual(
      Result.succeed({ removed: hotfix, replacement: bug })
    )
  })

  test('makes the replacement the default when it removes the default', () => {
    const removal = removeTaskType([feature, bug], feature.id, bug.id)

    expect(Result.map(removal, ({ replacement }) => replacement.isDefault)).toEqual(Result.succeed(true))
  })

  test('refuses a replacement that is the removed Type or not in the Workspace', () => {
    expect(Result.isFailure(removeTaskType([feature, bug], bug.id, bug.id))).toBe(true)
    expect(Result.isFailure(removeTaskType([feature, bug], bug.id, TaskTypeId.make('elsewhere')))).toBe(true)
    expect(Result.isFailure(removeTaskType([feature, bug], TaskTypeId.make('gone'), bug.id))).toBe(true)
  })
})

describe('The Task Type of an Outcome', () => {
  test('is the first Type with that Outcome, else the default', () => {
    const types = [query, bug, hotfix, feature]

    expect(taskTypeFor(types, 'bug')).toBe(bug)
    expect(taskTypeFor(types, 'docs')).toBe(feature)
    expect(taskTypeFor(types, undefined)).toBe(feature)
  })
})
