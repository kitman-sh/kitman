import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { bitbucket, type ForgeProvider, type ForgeVerb } from 'forges'
import { ForbiddenError } from '../http-error'
import { ForgeClient } from './client'
import { deliveryRefusal } from './delivery'
import { replay, replayedProvider } from './replay.test-support'

const repository = { owner: 'acme', name: 'platform', id: '1' }

const sha = 'a'.repeat(40)

/** `provider`, with `can()` reporting `verb` at `level`. */
function reporting(provider: ForgeProvider, verb: ForgeVerb, level: false | 'emulated'): ForgeProvider {
  const support: ForgeProvider['support'] = (asked, kind) => (asked === verb ? level : provider.support(asked, kind))

  return { ...provider, support }
}

function refused(failure: Error | undefined, message: string) {
  expect(failure).toBeInstanceOf(ForbiddenError)
  expect(failure).toMatchObject({ status: 403, message })
}

describe('the forges gateway fails closed', () => {
  it.effect('refuses a verb the credential cannot use, naming the forge and the operation', () =>
    Effect.gen(function* () {
      const { provider, sent } = replayedProvider('github', [], true)

      refused(
        yield* Effect.flip(new ForgeClient(provider, repository).me()),
        'GitHub does not support reading the acting account'
      )
      expect(sent).toEqual([])
    })
  )

  it.effect('refuses a verb forges only emulates, as it refuses a missing grant', () =>
    Effect.gen(function* () {
      const { provider: real, sent } = replayedProvider('gitlab', [])
      const provider = reporting(real, 'threads.merge', 'emulated')

      refused(
        yield* Effect.flip(new ForgeClient(provider, repository).merge('7', sha)),
        'GitLab does not support merging a ChangeRequest'
      )
      refused(deliveryRefusal(provider, 'merge_final'), 'GitLab does not support merge_final')
      expect(sent).toEqual([])
    })
  )

  it.effect('refuses a raw call whose gating verb is unsupported', () =>
    Effect.gen(function* () {
      const { provider: real, sent } = replayedProvider('github', [], true)
      const provider = reporting(real, 'contents.commitFiles', false)

      refused(
        yield* Effect.flip(new ForgeClient(provider, repository).createBranch('task-1', sha)),
        'GitHub does not support creating a branch at a commit'
      )
      refused(deliveryRefusal(provider, 'create_branch'), 'GitHub does not support create_branch')
      expect(sent).toEqual([])
    })
  )

  it.effect('refuses a raw call a forge has no entry for', () =>
    Effect.gen(function* () {
      const { provider, sent } = replayedProvider('github', [], true)

      refused(
        yield* Effect.flip(new ForgeClient(provider, repository).revert('7', sha)),
        'GitHub does not support reverting a merged ChangeRequest'
      )

      const other = replay()

      const bitbucketProvider = bitbucket({ auth: { type: 'token', token: 'test-token' }, fetch: other.fetch })

      refused(
        yield* Effect.flip(new ForgeClient(bitbucketProvider, repository).branch('main')),
        'Bitbucket does not support reading a branch'
      )
      expect(deliveryRefusal(bitbucketProvider, 'create_branch')).toBeInstanceOf(ForbiddenError)
      expect([...sent, ...other.sent]).toEqual([])
    })
  )
})
