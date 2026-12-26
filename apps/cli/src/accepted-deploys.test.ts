import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { acceptedDeploys } from './accepted-deploys'
import { runEffect } from './commands'
import { cliTest, failureMessage, fakeFetch, logged, makeDir, readText, withFetch, writeText } from './test-support'

/** `kitman runner deploys`, which must ask Kitman nothing. */
const deploys = (...args: readonly string[]) =>
  runEffect(['runner', 'deploys', ...args]).pipe(withFetch(fakeFetch(url => expect.fail(`asked ${url}`))))

const app = { host: 'github.com', path: 'acme/app', target: 'production' }

describe('kitman runner deploys', () => {
  it.live('accepts, lists and revokes a deploy, in a file only its user may read or change', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem

        yield* deploys('accept', 'git@github.com:acme/app.git', 'production')
        yield* deploys('accept', 'https://git.example.com/platform/api', 'eu/staging')
        expect(yield* acceptedDeploys).toEqual([
          app,
          { host: 'git.example.com', path: 'platform/api', target: 'eu/staging' }
        ])
        expect((yield* fs.stat(`${home}/kitman/accepted-deploys.json`)).mode & 0o777).toBe(0o600)

        yield* deploys('list')
        expect(yield* logged).toContain('github.com/acme/app to production\ngit.example.com/platform/api to eu/staging')

        const before = (yield* logged).length
        yield* deploys('list', '--json')
        expect(decodeJsonStringSync((yield* logged).slice(before))).toEqual({ items: yield* acceptedDeploys })

        yield* deploys('revoke', 'git.example.com/platform/api', 'eu/staging')
        expect(yield* acceptedDeploys).toEqual([app])
      })
    )
  )

  it.live('keeps the variables a deploy may set by exact name, until the deploy is revoked', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* deploys('accept', 'github.com/acme/app', 'production', '--allow', 'NPM_TOKEN, REGION')
        yield* deploys('accept', 'github.com/acme/app', 'production', '--allow', 'REGION', '--allow', 'API_KEY')
        expect(yield* acceptedDeploys).toEqual([{ ...app, variables: ['NPM_TOKEN', 'REGION', 'API_KEY'] }])

        const before = (yield* logged).length
        yield* deploys('accept', 'github.com/acme/app', 'production')
        yield* deploys('list')
        expect((yield* logged).slice(before)).toMatch(
          /already accepts .* with NPM_TOKEN, REGION, API_KEY\ngithub\.com\/acme\/app to production with NPM_TOKEN, REGION, API_KEY/u
        )

        const many = Array.from({ length: 198 }, (_, index) => `V${index}`).join(',')
        expect(
          yield* failureMessage(deploys('accept', 'github.com/acme/app', 'production', '--allow', many))
        ).toContain('at most 200')
        expect((yield* acceptedDeploys)[0]?.variables).toHaveLength(3)

        yield* deploys('revoke', 'github.com/acme/app', 'production')
        yield* deploys('accept', 'github.com/acme/app', 'production')
        expect(yield* acceptedDeploys).toEqual([app])
      })
    )
  )

  it.live('accepting a deploy twice records it once, and revoking one it does not accept says so', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* deploys('accept', 'github.com/acme/app', 'production')
        yield* deploys('accept', 'github.com/acme/app', 'production')

        expect(yield* acceptedDeploys).toEqual([app])
        expect(yield* logged).toContain('already accepts deploys of github.com/acme/app to production')
        expect(yield* failureMessage(deploys('revoke', 'github.com/acme/app', 'staging'))).toBe(
          'This machine does not accept deploys of github.com/acme/app to staging'
        )
      })
    )
  )

  it.live.each([
    { args: ['accept', 'acme/app', 'production'], says: 'Name the repository with its forge' },
    { args: ['accept', 'github.com/acme/app'], says: 'Name a repository and a Deploy Target' },
    { args: ['accept', 'github.com/acme/app', 'a b'], says: 'is no Deploy Target name' },
    { args: ['accept', 'github.com/acme/app', `eu/ghp_${'a1B2'.repeat(9)}`], says: 'is no Deploy Target name' },
    { args: ['accept', 'github.com/acme/app', 'production', 'staging'], says: 'runner deploys takes' },
    { args: ['accept', 'github.com/acme/app', 'production', '--allow', 'NPM_*'], says: 'exact variable names' },
    { args: ['accept', 'github.com/acme/app', 'production', '--allow', 'A,,B'], says: 'exact variable names' },
    { args: ['accept', 'github.com/acme/app', 'production', '--allow'], says: 'requires variable names' },
    {
      args: ['accept', 'github.com/acme/app', 'production', '--allow', 'KITMAN_DEPLOY_TARGET'],
      says: 'accepted without --allow'
    },
    { args: ['revoke', 'github.com/acme/app', 'production', '--allow', 'A'], says: 'goes with runner deploys accept' },
    { args: [], says: 'runner deploys takes' }
  ])('refuses $args', ({ args, says }) =>
    cliTest(() =>
      Effect.gen(function* () {
        expect(yield* failureMessage(deploys(...args))).toContain(says)
        expect(yield* acceptedDeploys).toEqual([])
      })
    )
  )

  it.live('neither reads nor replaces a file it cannot trust', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const file = `${home}/kitman/accepted-deploys.json`

        yield* makeDir(`${home}/kitman`, { mode: 0o700 })
        yield* writeText(file, '{"version":1,"deploys":"all"}')
        expect(yield* failureMessage(deploys('accept', 'github.com/acme/app', 'production'))).toContain('does not read')
        expect(yield* readText(file)).toBe('{"version":1,"deploys":"all"}')

        yield* writeText(file, '{"version":1,"deploys":[]}')
        yield* fs.chmod(file, 0o666)
        expect(yield* failureMessage(acceptedDeploys)).toContain('may be changed by another user')
      })
    )
  )
})
