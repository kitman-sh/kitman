import type { Runner } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  executionMeaning,
  harnessName,
  pairingOffers,
  runnerCanManage,
  runnerReach,
  runnerReaches,
  runnerRepositories,
  sandboxMeaning,
  sandboxName,
  sandboxUnavailableWarning
} from './runner-access'

const runner = (ownership: Runner['ownership'], teamGrantIds: readonly string[] = []): Runner => ({
  id: 'runner-1',
  workspaceId: 'ws',
  agentIdentityId: 'agent',
  ownership,
  teamGrantIds,
  name: 'mk-desktop',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  capabilities: {
    harnesses: ['claude'],
    configWriters: [],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  labels: [],
  container: false,
  automaticUpdates: true,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString()
})

const names = new Map([
  ['platform', 'Platform'],
  ['website', 'Website']
])

const mine = { kind: 'personal', ownerUserId: 'ada', teamAccess: 'all' } as const

describe('Runner access in plain words', () => {
  test('says which teams a Runner works on, and whose', () => {
    expect(runnerReach(runner(mine), { workspaceName: 'Acme', teamNames: names, me: 'ada' })).toBe(
      'Works on every team you can access in Acme.'
    )
    expect(runnerReach(runner(mine), { workspaceName: 'Acme', teamNames: names, me: 'bob' })).toBe(
      'Works on every team its owner can access in Acme.'
    )
    expect(
      runnerReach(runner({ kind: 'workspace', teamAccess: 'all' }), { workspaceName: 'Acme', teamNames: names })
    ).toBe('Works on every team in Acme.')
    expect(
      runnerReach(runner({ ...mine, teamAccess: 'selected' }, ['website', 'gone']), {
        workspaceName: 'Acme',
        teamNames: names
      })
    ).toBe('Works only on Website and 1 more team in Acme.')
    expect(
      runnerReach(runner({ kind: 'workspace', teamAccess: 'selected' }), {
        workspaceName: 'Acme',
        teamNames: names
      })
    ).toBe('Works on no teams yet. Choose the teams it may work on.')
    expect(runnerReach(runner({ kind: 'team', teamId: 'platform' }), { workspaceName: 'Acme', teamNames: names })).toBe(
      'Works only on Platform, the team it belongs to.'
    )
  })

  test('tells whether a Runner reaches a team', () => {
    expect(runnerReaches(runner(mine), 'platform')).toBe(true)
    expect(runnerReaches(runner({ ...mine, teamAccess: 'selected' }, ['website']), 'platform')).toBe(false)
    expect(runnerReaches(runner({ kind: 'team', teamId: 'platform' }), 'platform')).toBe(true)
  })

  test("lets a personal Runner's owner or an admin manage it, and only an admin a shared one", () => {
    expect(runnerCanManage(runner(mine), { me: 'ada', admin: false })).toBe(true)
    expect(runnerCanManage(runner(mine), { me: 'bob', admin: false })).toBe(false)
    expect(runnerCanManage(runner(mine), { me: 'bob', admin: true })).toBe(true)
    expect(runnerCanManage(runner({ kind: 'workspace', teamAccess: 'all' }), { me: 'ada', admin: false })).toBe(false)
  })

  test('offers Pair a shared Runner to a Workspace admin, and Pair again to whoever may re-key that Runner', () => {
    const shared = runner({ kind: 'workspace', teamAccess: 'all' })

    expect(pairingOffers({ me: 'bob', admin: true }).shared).toBe(true)
    expect(pairingOffers({ me: 'ada', admin: false }).shared).toBe(false)
    expect(pairingOffers({ me: 'ada', admin: false }).again(runner(mine))).toBe(true)
    expect(pairingOffers({ me: 'bob', admin: true }).again(runner(mine))).toBe(false)
    expect(pairingOffers({ me: 'bob', admin: true }).again(shared)).toBe(true)
    expect(pairingOffers({ me: 'ada', admin: false }).again(shared)).toBe(false)
  })

  test('names Harnesses and sandboxes in full', () => {
    expect(['claude', 'codex', 'mystery'].map(harnessName)).toEqual(['Claude Code', 'Codex', 'mystery'])
    expect(sandboxName('docker')).toBe('Docker')
  })

  test('explains execution and sandbox backends', () => {
    expect(executionMeaning('host')).toBe('Agents run directly on the machine, as the user who runs the Runner.')
    expect(sandboxMeaning('srt')).toBe(
      "srt (Anthropic's sandbox runtime) limits which files and network hosts an Agent's commands can reach."
    )
    expect(sandboxMeaning('docker')).toBe("Docker runs an Agent's commands in a container, apart from the machine.")
    expect(sandboxMeaning('firecracker')).toBe('firecracker isolates agent commands.')
  })
})

describe('sandboxUnavailableWarning', () => {
  test('names the missing sandbox, why, and how to fix it', () => {
    expect(
      sandboxUnavailableWarning({ backend: 'docker', missing: ['KITMAN_RUNNER_DOCKER_IMAGE is not set'] })
    ).toEqual({
      title: 'Docker is unavailable',
      reason: 'KITMAN_RUNNER_DOCKER_IMAGE is not set.',
      fix: 'Install and start Docker on the machine, and set a Docker image pinned by digest (name@sha256:…) in Settings below. The Runner picks it up when it restarts.'
    })
    expect(
      sandboxUnavailableWarning({
        backend: 'srt',
        missing: ['socat is not installed', 'ripgrep (rg) is not installed']
      })
    ).toEqual({
      title: 'srt is unavailable',
      reason: 'socat is not installed; ripgrep (rg) is not installed.',
      fix: 'Install bubblewrap, socat and ripgrep on Linux, or ripgrep on macOS, then restart the Runner. Running kitman runner doctor on the machine lists what is missing.'
    })
  })
})

describe('runnerRepositories', () => {
  const bindings = [
    { teamId: 'team-a', owner: 'acme', name: 'web' },
    { teamId: 'team-b', owner: 'acme', name: 'api' },
    { owner: 'acme', name: 'workspace-only' }
  ]

  test('lists the repositories of every team it works on, across the workspace', () => {
    expect(runnerRepositories(runner({ kind: 'workspace', teamAccess: 'selected' }, ['team-b']), bindings)).toEqual([
      { teamId: 'team-b', owner: 'acme', name: 'api' }
    ])
    expect(
      runnerRepositories(runner({ kind: 'workspace', teamAccess: 'all' }), bindings).map(binding => binding.name)
    ).toEqual(['web', 'api'])
  })

  test('a team Runner reaches only its own team’s repositories', () => {
    expect(
      runnerRepositories(runner({ kind: 'team', teamId: 'team-a' }), bindings).map(binding => binding.name)
    ).toEqual(['web'])
  })
})
