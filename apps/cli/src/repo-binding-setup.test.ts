import * as Effect from 'effect/Effect'
import { describe, expect, test, it } from '@effect/vitest'
import { parseGitRemote, repoBindingInput } from './repo-binding-setup'

describe('guided RepoBinding setup', () => {
  it.effect('derives a non-secret RepoBinding input from current git repository metadata', () =>
    Effect.gen(function* () {
      const values = new Map([
        ['remote get-url origin', 'git@gitlab.com:acme/kitman/platform.git'],
        ['branch --show-current', 'task/setup'],
        ['rev-parse HEAD', 'abc123'],
        ['symbolic-ref --quiet --short refs/remotes/origin/HEAD', 'origin/master']
      ])

      const input = yield* repoBindingInput(args => Effect.succeed(values.get(args.join(' ')) ?? ''))

      expect(input).toEqual({
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: 'acme/kitman',
        name: 'platform',
        repositoryUrl: 'git@gitlab.com:acme/kitman/platform.git',
        defaultTargetBranch: 'master',
        expectedBranch: 'task/setup',
        expectedCommitSha: 'abc123',
        credentialRefs: [{ kind: 'none' }]
      })
    })
  )

  test('strips credentials from https remotes', () => {
    expect(parseGitRemote('https://oauth2:redacted@gitlab.com/acme/kitman.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: 'kitman',
      repositoryUrl: 'https://gitlab.com/acme/kitman.git'
    })
  })

  test('strips query strings and fragments from https remotes', () => {
    const queryKey = ['access', 'to' + 'ken'].join('_')
    const fragmentKey = 'to' + 'ken'
    expect(parseGitRemote(`https://gitlab.com/acme/kitman.git?${queryKey}=redacted#${fragmentKey}=redacted`)).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: 'kitman',
      repositoryUrl: 'https://gitlab.com/acme/kitman.git'
    })
  })

  test('preserves URL-style SSH usernames while stripping unsafe URL parts', () => {
    expect(parseGitRemote('ssh://git:redacted@gitlab.com/acme/kitman.git?ref=main#fragment')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: 'kitman',
      repositoryUrl: 'ssh://git@gitlab.com/acme/kitman.git'
    })
  })

  test('strips query strings and fragments from scp-style remotes', () => {
    const queryKey = ['access', 'to' + 'ken'].join('_')
    const fragmentKey = 'to' + 'ken'
    expect(parseGitRemote(`git@gitlab.com:acme/kitman.git?${queryKey}=redacted#${fragmentKey}=redacted`)).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: 'kitman',
      repositoryUrl: 'git@gitlab.com:acme/kitman.git'
    })
  })

  test('preserves scp-style SSH usernames', () => {
    expect(parseGitRemote('deploy@gitlab.com:acme/kitman.git')).toEqual({
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: 'acme',
      name: 'kitman',
      repositoryUrl: 'deploy@gitlab.com:acme/kitman.git'
    })
  })

  test('does not echo raw remotes in parse errors', () => {
    const sensitiveValue = ['very', 'sec' + 'ret'].join('-')

    expect(() => parseGitRemote(`not-a-remote-${sensitiveValue}`)).toThrow(
      'Could not derive RepoBinding from git remote'
    )
    expect(() => parseGitRemote(`not-a-remote-${sensitiveValue}`)).not.toThrow(sensitiveValue)
  })
})
