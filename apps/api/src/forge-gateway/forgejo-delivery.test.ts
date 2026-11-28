import { ForgeLostResponseError } from '@kitman/application'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { ForbiddenError } from '../http-error'
import { reportedCapabilities } from './capabilities'
import { ForgeClient } from './client'
import { deliveryRefusal } from './delivery'
import { DeliveryForge } from './forge'
import { forgeProvider } from './provider'
import { documented, recorded, replay, type Exchange } from './replay.test-support'

const api = 'https://codeberg.org/api/v1/repos/forges-fixtures/forges-fixtures'

const [createPull] = recorded('forgejo', 'create-pull')

if (createPull === undefined) throw new Error('The Forgejo recording has no pull')

// SAFETY: the recording is Forgejo's answer to opening a pull, which carries its head and base.
const pull = createPull.response.body as {
  readonly head: { readonly ref: string }
  readonly base: { readonly sha: string }
}

const branch = pull.head.ref

const base = pull.base.sha

const marked = 'Evidence\n\n<!-- kitman-effect:marker-1 -->'

/** The recorded pull, with the description Kitman sends in place of the recording's own. */
const openedPull: Exchange = { ...createPull, response: { ...createPull.response, body: { ...pull, body: marked } } }

const runChangeRequest = {
  sourceBranch: branch,
  targetBranch: 'main',
  title: 'Build it',
  body: 'Evidence',
  effectMarker: 'marker-1'
}

function forgejo(...exchanges: readonly Exchange[]) {
  const replayed = replay(...exchanges)

  const provider = forgeProvider(
    { forge: 'forgejo', host: 'codeberg.org', baseUrl: 'https://codeberg.org', token: 'forgejo-token' },
    replayed.fetch
  )

  const client = new ForgeClient(provider, { owner: 'forges-fixtures', name: 'forges-fixtures', id: '2702328' })

  return { forge: new DeliveryForge(client, '1540806'), sent: replayed.sent }
}

const pullsOpened = (sent: ReturnType<typeof forgejo>['sent']) =>
  sent.filter(request => request.method === 'POST' && request.url === `${api}/pulls`)

describe('DeliveryForge on Forgejo', () => {
  it.effect('names the repository as its webhooks do, without asking Forgejo', () =>
    Effect.gen(function* () {
      const { forge, sent } = forgejo()

      expect(yield* forge.repositoryId()).toBe('forges-fixtures/forges-fixtures')
      expect(sent).toEqual([])
    })
  )

  it.effect("opens a Run's ChangeRequest from a branch it created at the pinned commit", () =>
    Effect.gen(function* () {
      const { forge, sent } = forgejo(
        documented('POST', `${api}/branches`, 201, { name: branch, commit: { id: base } }),
        openedPull
      )

      expect(yield* forge.createBranch(branch, base)).toBe(base)
      expect(sent[0]?.body).toEqual({ new_branch_name: branch, old_ref_name: base })
      expect(yield* forge.openRunChangeRequest(runChangeRequest)).toEqual({
        number: '92',
        url: 'https://codeberg.org/forges-fixtures/forges-fixtures/pulls/92'
      })
      expect(pullsOpened(sent)[0]?.body).toMatchObject({ head: branch, base: 'main', body: marked })
    })
  )

  it.effect('refuses a branch Forgejo reports at another commit than the pinned one', () =>
    Effect.gen(function* () {
      const { forge } = forgejo(
        documented('POST', `${api}/branches`, 201, { name: branch, commit: { id: 'c'.repeat(40) } })
      )

      expect(yield* Effect.flip(forge.createBranch(branch, base))).toMatchObject({ code: 'TARGET_SHA_MISMATCH' })
    })
  )

  it.effect('finds the ChangeRequest a lost response opened instead of opening a second one', () =>
    Effect.gen(function* () {
      const { forge, sent } = forgejo(
        documented('POST', `${api}/pulls`, 502, { message: 'Bad Gateway' }),
        documented('GET', `${api}/pulls?state=all&page=1`, 200, [{ ...pull, body: marked }]),
        documented('GET', `${api}/pulls?state=all&page=2`, 200, []),
        documented('GET', `${api}/pulls/92`, 200, { ...pull, body: marked })
      )

      expect(yield* Effect.flip(forge.openRunChangeRequest(runChangeRequest))).toBeInstanceOf(ForgeLostResponseError)
      expect(yield* forge.findRunChangeRequest(runChangeRequest)).toEqual({
        number: '92',
        url: 'https://codeberg.org/forges-fixtures/forges-fixtures/pulls/92'
      })
      expect(pullsOpened(sent)).toHaveLength(1)
    })
  )
})

describe('a forge with neither a verb nor a raw call for an operation', () => {
  it.effect('refuses it naming the forge and the operation, and lists it as unavailable', () =>
    Effect.gen(function* () {
      const replayed = replay()

      const provider = forgeProvider(
        { forge: 'bitbucket', host: 'bitbucket.org', token: 'bitbucket-token' },
        replayed.fetch
      )

      const failure = yield* Effect.flip(
        new ForgeClient(provider, { owner: 'acme', name: 'web' }).createBranch(branch, base)
      )

      expect(failure).toBeInstanceOf(ForbiddenError)
      expect(failure).toMatchObject({ message: 'Bitbucket does not support creating a branch at a commit' })
      expect(deliveryRefusal(provider, 'create_branch')).toMatchObject({
        message: 'Bitbucket does not support create_branch'
      })
      expect(reportedCapabilities(provider)).not.toContain('repository_write')
      expect(replayed.sent).toEqual([])
    })
  )
})
