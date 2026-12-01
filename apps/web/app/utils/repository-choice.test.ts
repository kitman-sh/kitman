import { describe, expect, test } from 'vitest'
import { choiceLabel, coveringGroup, effectiveChoice, repositoryPage, selectAllState } from './repository-choice'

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

describe('paging the repository list', () => {
  const paths = Array.from({ length: 45 }, (_, index) => `acme/repo-${index + 1}`)

  test('shows one page at a time and says where it is', () => {
    expect(repositoryPage(paths, 2, 20, false)).toEqual({
      items: paths.slice(20, 40),
      page: 2,
      pageCount: 3,
      label: 'Page 2 of 3',
      hasPrevious: true,
      hasNext: true
    })
  })

  test('on the last loaded page, offers the next one only while the forge has more', () => {
    expect(repositoryPage(paths, 3, 20, false)).toMatchObject({
      items: paths.slice(40),
      hasNext: false,
      label: 'Page 3 of 3'
    })
    expect(repositoryPage(paths, 3, 20, true)).toMatchObject({ hasNext: true, label: 'Page 3 of 3 or more' })
  })

  test('keeps the page in range when a search leaves fewer, and has one empty page for nothing', () => {
    expect(repositoryPage(paths.slice(0, 5), 3, 20, false)).toMatchObject({ page: 1, pageCount: 1, hasPrevious: false })
    expect(repositoryPage([], 1, 20, false)).toMatchObject({ items: [], page: 1, pageCount: 1, hasNext: false })
  })
})
