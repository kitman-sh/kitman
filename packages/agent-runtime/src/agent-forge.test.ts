import { describe, expect, it } from '@effect/vitest'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { TestClock } from 'effect/testing'
import { agentForge } from './agent-forge'
import type { GitCredential } from './agent-step-executor'
import { KitmanAnswer } from './agent-step-executor.test-support'
import { runCommand } from './command'
import { decideSecretRequest, type SecretRegistryEntry } from './secret-proxy'
import * as BunServices from '@effect/platform-bun/BunServices'

const binding = {
  id: 'repo-1',
  provider: 'github',
  host: 'github.com',
  owner: 'acme',
  name: 'platform',
  defaultTargetBranch: 'main'
} as const

const gitlab = { ...binding, provider: 'gitlab', host: 'gitlab.example.com' } as const

const token = (password: string): GitCredential => ({ username: 'x-access-token', password })

const reference = 'secret://forge/github'

const olderGitlab = new KitmanAnswer({
  message: 'The GitLab at gitlab.example.com is older than 19.2, so no token can be limited to what an agent may do',
  code: 'forge_token_missing',
  status: 400
})

/** What git makes of `setting` for `url` with only `env`, or the URL it fetches from `remote`. */
const git = (env: Readonly<Record<string, string>>, ...args: readonly string[]) =>
  runCommand('git', [...args], {
    env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
  }).pipe(
    Effect.map(output => output.trim()),
    Effect.orElseSucceed(() => '')
  )

describe('how an agent in an Environment reaches its forge', () => {
  it.effect('holds a reference alone, for the hosts of its forge, and says what it is for', () =>
    Effect.gen(function* () {
      const { note, access } = yield* agentForge(binding, Effect.succeed(token('the-value')))

      expect(access).toMatchObject({
        reference,
        entry: { value: 'the-value', hosts: ['github.com', 'api.github.com'] },
        env: { GH_TOKEN: reference }
      })
      expect(Object.values(access?.env ?? {}).join()).not.toContain('the-value')
      expect(note).toContain('acme/platform at github.com')
      expect(note).toContain('only Kitman pushes, and opens, edits, approves and merges its pull requests')
      expect(note).not.toContain('\n')
    })
  )

  it.effect.each([
    {
      name: "GitLab's",
      repoBinding: gitlab,
      env: { GITLAB_TOKEN: 'secret://forge/gitlab', GITLAB_HOST: 'gitlab.example.com' },
      hosts: ['gitlab.example.com']
    },
    {
      name: "a GitHub Enterprise Server's",
      repoBinding: { ...binding, host: 'github.example.com' },
      env: { GH_TOKEN: reference, GH_ENTERPRISE_TOKEN: reference, GH_HOST: 'github.example.com' },
      hosts: ['github.example.com']
    }
  ])('tells $name command which host it is for', ({ repoBinding, env, hosts }) =>
    Effect.gen(function* () {
      const { access } = yield* agentForge(repoBinding, Effect.succeed(token('the-value')))

      expect(access).toMatchObject({ env, entry: { hosts } })
    })
  )

  it.live('sends the reference with git to its repository alone, also where a remote names it over SSH', () =>
    Effect.gen(function* () {
      const { access } = yield* agentForge(
        { ...binding, repositoryUrl: 'ssh://git@github.com:22/acme/platform.git' },
        Effect.succeed(token('the-value'))
      )

      const env = access?.env ?? {}
      const headerFor = (url: string) => git(env, 'config', '--get-urlmatch', 'http.extraHeader', url)
      const url = 'https://github.com/acme/platform.git'

      for (const remote of [
        url,
        'git@github.com:acme/platform.git',
        'ssh://git@github.com/acme/platform.git',
        'ssh://git@github.com:22/acme/platform.git'
      ])
        expect(yield* git(env, 'ls-remote', '--get-url', remote)).toBe(url)

      for (const remote of [
        'git@github.com:acme/platform',
        'ssh://git@github.com/acme/platform',
        'ssh://git@github.com:22/acme/platform'
      ])
        expect(yield* git(env, 'ls-remote', '--get-url', remote)).toBe('https://github.com/acme/platform')

      const neighbour = yield* git(env, 'ls-remote', '--get-url', 'git@github.com:acme/platform-docs.git')

      expect(neighbour).toBe('https://github.com/acme/platform-docs.git')
      expect(yield* headerFor(`${neighbour}/info/refs`)).toBe('')

      const header = yield* headerFor(`${url}/info/refs`)

      expect(yield* headerFor('https://github.com/acme/platform/info/refs')).toBe(header)
      expect(yield* headerFor('https://github.com/acme/other.git/info/refs')).toBe('')

      const [name = '', value = ''] = header.split(': ')

      const sentTo = (host: string) =>
        decideSecretRequest(
          { scheme: 'https', host, port: 443, method: 'GET', target: '/', headers: [[name, value]] },
          () => (access === undefined ? {} : { [access.reference]: access.entry })
        )

      expect(sentTo('gitlab.com')).toMatchObject({ action: 'deny' })
      expect(sentTo('github.com')).toMatchObject({
        action: 'allow',
        setHeaders: [['Authorization', `Basic ${btoa('x-access-token:the-value')}`]]
      })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('gives each new token behind the same reference, and keeps the last while none can be had', () =>
    Effect.gen(function* () {
      const answers = [
        Effect.succeed(token('first')),
        Effect.succeed(token('second')),
        Effect.fail(new KitmanAnswer({ message: 'away', code: 'forge_unavailable', status: 503 })),
        Effect.undefined,
        Effect.die('unreadable'),
        Effect.succeed(token('third'))
      ]

      const held: [string, SecretRegistryEntry][] = []

      const { access } = yield* agentForge(
        binding,
        Effect.suspend(() => answers.shift() ?? Effect.never)
      )

      const renewing = yield* Effect.forkChild(
        access?.renewing((...entry) => Effect.sync(() => void held.push(entry))) ?? Effect.never
      )

      const { hosts } = access?.entry ?? {}

      yield* TestClock.adjust('0 seconds')
      expect(held).toEqual([[reference, { value: 'second', hosts }]])
      yield* TestClock.adjust('4 minutes')
      expect(held).toHaveLength(1)
      yield* TestClock.adjust('90 seconds')
      expect(held.map(([, { value }]) => value)).toEqual(['second', 'third'])
      yield* Fiber.interrupt(renewing)
    })
  )

  it.effect('holds the reference of GitLab, and of no other forge, to what an agent may do there', () =>
    Effect.gen(function* () {
      const atGitlab = yield* agentForge(gitlab, Effect.succeed(token('the-value')))
      const atGithub = yield* agentForge(binding, Effect.succeed(token('the-value')))

      expect(atGitlab.access?.entry).toHaveProperty('use', 'gitlab_agent')
      expect(atGitlab.note).toContain('no line may start with a slash')
      expect(atGitlab.note).toContain('Git LFS files that git fetches there stay pointers')
      expect(atGitlab.access?.env).toHaveProperty('GIT_LFS_SKIP_SMUDGE', '1')
      expect(atGithub.access?.entry).not.toHaveProperty('use')
      expect(atGithub.access?.env).not.toHaveProperty('GIT_LFS_SKIP_SMUDGE')
      expect(atGithub.note).not.toContain('slash')
    })
  )

  it.effect.each([
    { blocked: { host: 'github.com', level: 'workspace' }, says: 'the Workspace blocks github.com' },
    { blocked: { host: '*.github.com', level: 'team' }, says: 'the Team blocks api.github.com' }
  ] as const)('is none where $says, and Kitman is not asked', ({ blocked, says }) =>
    Effect.gen(function* () {
      const forge = yield* agentForge(binding, Effect.die('never asked'), { blockedHosts: [blocked] })

      expect(forge).not.toHaveProperty('access')
      expect(forge.note).toContain(`You have no access to acme/platform at github.com: ${says}.`)
    })
  )

  it.effect('says when a forge of its own may be out of reach, unless it is listed as private', () =>
    Effect.gen(function* () {
      const ask = Effect.succeed(token('the-value'))

      const noteFor = (at: typeof binding | typeof gitlab, reach = {}) =>
        Effect.map(agentForge(at, ask, reach), ({ note }) => note)

      const other = { blockedHosts: [{ host: 'gitlab.example.com:22', level: 'team' }] }

      expect(yield* noteFor(gitlab, other)).toContain('If gitlab.example.com is on a private network')
      expect(yield* noteFor(gitlab, { privateHosts: ['gitlab.example.com:443'] })).not.toContain('private network')
      expect(yield* noteFor(binding)).not.toContain('private network')
    })
  )

  it.effect.each([
    { name: 'a GitLab older than 19.2', repoBinding: gitlab, ask: Effect.fail(olderGitlab), says: 'older than 19.2' },
    { name: 'no connection', repoBinding: binding, ask: Effect.undefined, says: 'no connection to github.com' },
    {
      name: 'another forge',
      repoBinding: { ...binding, provider: 'bitbucket' as const },
      ask: Effect.die('never asked'),
      says: 'none at bitbucket'
    },
    {
      name: 'a Kitman that stays away',
      repoBinding: binding,
      ask: Effect.fail(new KitmanAnswer({ message: 'It is down.', code: 'forge_unavailable', status: 503 })),
      says: 'It is down. Kitman pushes'
    },
    {
      name: 'a Kitman that cannot read the question',
      repoBinding: binding,
      ask: Effect.die('unreadable'),
      says: 'Kitman could not answer'
    }
  ])('is none with $name, which the brief says', ({ repoBinding, ask, says }) =>
    Effect.gen(function* () {
      const asking = yield* Effect.forkChild(agentForge(repoBinding, ask))
      yield* TestClock.adjust(Duration.minutes(1))
      const forge = yield* Fiber.join(asking)

      expect(forge).not.toHaveProperty('access')
      expect(forge.note).toContain('You have no access to acme/platform')
      expect(forge.note).toContain(says)
      expect(forge.note).toContain('opens, edits and merges')
    })
  )

  it.effect('leaves a Step the Runner no longer holds to its other holder', () =>
    Effect.gen(function* () {
      const lost = new KitmanAnswer({ message: 'held by another', code: 'stale_lease', status: 409 })

      expect(yield* Effect.flip(agentForge(binding, Effect.fail(lost)))).toBe(lost)
    })
  )
})
