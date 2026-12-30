import type { ForgeConnection, RepoBinding } from '@kitman/core'
import { expect, test } from 'vitest'
import { removalConsequence, repositoriesOf } from './runner-access'

const connection = (id: string, over: Partial<ForgeConnection> = {}): ForgeConnection => ({
  id,
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  authKind: 'access_token',
  status: 'connected',
  eventIngress: 'webhooks',
  capabilities: [],
  credentialConfigured: true,
  webhookActive: true,
  tls: {},
  supportEvidence: [],
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z',
  ...over
})

const binding = (id: string, over: Partial<RepoBinding> = {}): RepoBinding => ({
  id,
  workspaceId: 'ws-1',
  provider: 'gitlab',
  host: 'gitlab.com',
  owner: 'acme',
  name: id,
  defaultTargetBranch: 'main',
  credentialRefs: [],
  status: 'active',
  createdAt: '2026-11-14T14:00:00.000Z',
  updatedAt: '2026-11-14T14:00:00.000Z',
  ...over
})

const listed = (of: ForgeConnection, connections: readonly ForgeConnection[], bindings: readonly RepoBinding[]) =>
  repositoriesOf(of, connections, bindings)?.map(item => item.id)

test('lists the active GitLab repositories at the host of a connection', () => {
  const only = connection('fc-1', { host: 'GitLab.com' })

  expect(
    listed(
      only,
      [only],
      [
        binding('api'),
        binding('removed', { status: 'disabled' }),
        binding('elsewhere', { host: 'gitlab.example.com' }),
        binding('hub', { provider: 'github' })
      ]
    )
  ).toEqual(['api'])
})

test('lists a repository once, under the connection its Runners use', () => {
  const gone = connection('fc-0', { status: 'disconnected', createdAt: '2026-11-01T00:00:00.000Z' })
  const degraded = connection('fc-1', { status: 'degraded', createdAt: '2026-11-02T00:00:00.000Z' })
  const first = connection('fc-2', { createdAt: '2026-11-03T00:00:00.000Z' })
  const second = connection('fc-3', { createdAt: '2026-11-04T00:00:00.000Z' })
  const all = [second, first, degraded, gone]

  expect(all.map(item => listed(item, all, [binding('api')]))).toEqual([[], ['api'], [], []])
})

test('leaves the repositories unread only under the connection their Runners use', () => {
  const [first, second] = [connection('fc-1'), connection('fc-2')]

  expect(repositoriesOf(first, [first, second], undefined)).toBeUndefined()
  expect(repositoriesOf(second, [first, second], undefined)).toEqual([])
})

test('says what removing a token stops', () => {
  const token = {
    purpose: 'push',
    enteredByUserId: 'user-ada',
    enteredAt: '2026-12-01T09:00:00.000Z',
    ended: false
  } as const

  const row = { repository: 'acme/api', access: { state: 'entered' } } as const

  expect(removalConsequence(row, token, true)).toBe(
    'Kitman makes a token for each push instead. If this GitLab refuses to, Runners can no longer push to acme/api until someone enters another.'
  )
  expect(removalConsequence(row, token, false)).toBe(
    "Runners can no longer push to acme/api until someone enters another, unless the connection's own token still stands in."
  )
  expect(removalConsequence({ ...row, access: { state: 'missing', purposes: ['fetch'] } }, token, false)).toBe(
    'Runners can no longer push to acme/api until someone enters another.'
  )
  expect(
    removalConsequence(
      { ...row, access: { state: 'connection', endsAt: '2020-03-10T12:00:00.000Z' } },
      { ...token, purpose: 'fetch' },
      false
    )
  ).toBe(
    "Runners use the connection's own token until Mar 10, 2020. After that they can no longer fetch acme/api until someone enters another."
  )
  expect(removalConsequence(row, { ...token, ended: true }, false)).toContain('ended already')
  expect(removalConsequence(row, { ...token, purpose: 'agent' }, true)).toBe(
    'Kitman makes a token for agents instead. If this GitLab refuses to, agents can no longer read acme/api at its forge.'
  )
})
