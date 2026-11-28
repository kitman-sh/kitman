import { describe, expect, it } from 'vitest'
import { recommendationProblem, splitQuestionOptions } from './question-recommendation'

describe('recommendationProblem', () => {
  it('takes a Question that recommends one of its options and says why', () => {
    expect(
      recommendationProblem({
        options: [{ value: 'Okta', description: 'What the team uses' }, 'Entra'],
        recommended: 'Okta',
        recommendationReason: 'The team already signs in with it.'
      })
    ).toBeUndefined()
  })

  it('refuses a Question with no recommendation, naming the options and the one exception', () => {
    const problem = recommendationProblem({ options: ['Okta', 'Entra'] })

    expect(problem).toContain('Add `recommended`: the answer you would pick, one of: Okta, Entra.')
    expect(problem).toContain('`recommendationReason`')
    expect(problem).toContain('`informationOnly`')
  })

  it('refuses a recommendation outside the options, or one with no reason', () => {
    expect(
      recommendationProblem({ options: ['Okta', 'Entra'], recommended: 'Auth0', recommendationReason: 'Cheaper.' })
    ).toBe('The recommended answer "Auth0" is not one of the options: Okta, Entra.')
    expect(recommendationProblem({ recommended: 'Okta', recommendationReason: ' ' })).toContain(
      'Add `recommendationReason`'
    )
  })

  it('lets a free-text Question that only asks for information recommend nothing, once it says why', () => {
    expect(
      recommendationProblem({ informationOnly: true, recommendationReason: 'Only you know the Secret name.' })
    ).toBeUndefined()
    expect(recommendationProblem({ informationOnly: true })).toContain('why you cannot suggest an answer')
    expect(recommendationProblem({ informationOnly: true, options: ['a', 'b'], recommendationReason: 'x' })).toContain(
      'always has one to recommend'
    )
  })
})

describe('splitQuestionOptions', () => {
  it('gives the values in order and the descriptions by value', () => {
    expect(splitQuestionOptions([{ value: 'a', description: 'First' }, 'b', { value: 'c' }])).toEqual({
      options: ['a', 'b', 'c'],
      optionDescriptions: { a: 'First' }
    })
    expect(splitQuestionOptions(['a', 'b'])).toEqual({ options: ['a', 'b'] })
  })
})
