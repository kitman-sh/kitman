import { describe, expect, test } from 'vitest'
import { choiceLabel, coveringGroup, effectiveChoice, selectAllState } from './repository-choice'

describe('choosing GitLab groups', () => {
  test('a chosen group covers its projects and subgroups, but not a sibling that shares its prefix', () => {
    expect(coveringGroup('acme/platform/app', ['acme/platform'])).toBe('acme/platform')
    expect(coveringGroup('acme/platform/tools/cli', ['acme/platform'])).toBe('acme/platform')
    expect(coveringGroup('acme/platform', ['acme/platform'])).toBeUndefined()
    expect(coveringGroup('acme/platform-legacy/app', ['acme/platform'])).toBeUndefined()
  })

  test('sends only what no chosen group already covers', () => {
    expect(
      effectiveChoice({
        groups: ['acme/platform', 'acme/platform/tools', 'acme/web'],
        repositories: ['acme/platform/app', 'acme/web/site', 'acme/api']
      })
    ).toEqual({ groups: ['acme/platform', 'acme/web'], repositories: ['acme/api'] })
  })

  test('names the choice in words for the bind button', () => {
    expect(choiceLabel({ groups: [], repositories: ['a/b'] })).toBe('1 repository')
    expect(choiceLabel({ groups: ['a'], repositories: ['a/b', 'c/d'] })).toBe('1 group and 2 repositories')
    expect(choiceLabel({ groups: ['a', 'b'], repositories: [] })).toBe('2 groups')
    expect(choiceLabel({ groups: [], repositories: [] })).toBe('nothing')
  })

  test('the select-all toggle reads all, some or none of what can be chosen', () => {
    expect(selectAllState(3, 3)).toBe(true)
    expect(selectAllState(3, 1)).toBe('indeterminate')
    expect(selectAllState(3, 0)).toBe(false)
    expect(selectAllState(0, 0)).toBe(false)
  })
})
