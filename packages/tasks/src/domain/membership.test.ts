import * as Result from 'effect/Result'
import { describe, expect, test } from 'vitest'
import { membersWithout, UserId, withVisibility } from './index'

const ada = UserId.make('ada')

const bob = UserId.make('bob')

describe('Membership of a Project or Initiative', () => {
  test('making it private keeps whoever made it so among its members', () => {
    expect(withVisibility({ visibility: 'workspace', memberIds: [bob] }, 'private', ada)).toEqual({
      visibility: 'private',
      memberIds: [bob, ada]
    })
    expect(withVisibility({ visibility: 'workspace', memberIds: [ada] }, 'private', ada).memberIds).toEqual([ada])
  })

  test('opening it keeps its members', () => {
    expect(withVisibility({ visibility: 'private', memberIds: [bob] }, 'workspace', ada)).toEqual({
      visibility: 'workspace',
      memberIds: [bob]
    })
  })

  test('a member may leave while someone stays', () => {
    expect(membersWithout({ id: 'p', visibility: 'private', memberIds: [ada, bob] }, ada)).toEqual(
      Result.succeed([bob])
    )
  })

  test('the last member of a private one cannot leave', () => {
    expect(Result.isFailure(membersWithout({ id: 'p', visibility: 'private', memberIds: [ada] }, ada))).toBe(true)
  })

  test('the last member of an open one may leave', () => {
    expect(membersWithout({ id: 'p', visibility: 'workspace', memberIds: [ada] }, ada)).toEqual(Result.succeed([]))
  })
})
