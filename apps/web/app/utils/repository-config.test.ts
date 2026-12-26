import type { RepoBinding } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { repositoryConfigLink } from './repository-config'

const binding = (over: Partial<RepoBinding> = {}) => ({
  provider: 'github' as const,
  host: 'github.com',
  owner: 'acme',
  name: 'web',
  defaultTargetBranch: 'main',
  ...over
})

describe("the link to a repository's kitman.config.ts", () => {
  test.each([
    ['on GitHub', binding(), 'https://github.com/acme/web/blob/main/kitman.config.ts'],
    [
      'on a GitLab, in a subgroup and on a branch with a slash',
      binding({
        provider: 'gitlab',
        host: 'gitlab.acme.test',
        owner: 'acme/apps',
        repositoryUrl: 'https://gitlab.acme.test/acme/apps/web.git',
        defaultTargetBranch: 'release/1.x#2'
      }),
      'https://gitlab.acme.test/acme/apps/web/-/blob/release/1.x%232/kitman.config.ts'
    ],
    [
      "on another host, whose file addresses Kitman does not know, is the repository's page",
      binding({ host: 'forgejo.acme.test' }),
      'https://forgejo.acme.test/acme/web'
    ],
    [
      'of a plain git remote is none',
      binding({ provider: 'generic_git', repositoryUrl: 'git@acme.test:web.git' }),
      undefined
    ]
  ])('%s', (_where, repository, link) => {
    expect(repositoryConfigLink(repository, 'kitman.config.ts')).toBe(link)
  })

  test("is the repository's page while its file is not known", () => {
    expect(repositoryConfigLink(binding(), undefined)).toBe('https://github.com/acme/web')
  })
})
