import type { Runner } from '@kitman/core'
import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { orderedRunners, runnerActivityView, runnerHealthWords, runnerLoad, runnerWork } from '../utils/runners'

const panel = readFileSync(new URL('./RunnerPanel.vue', import.meta.url), 'utf8')

const settingsSource = readFileSync(new URL('./RunnerSettings.vue', import.meta.url), 'utf8')

const harnessSource = readFileSync(new URL('./RunnerDefaultHarness.vue', import.meta.url), 'utf8')

const runners = readFileSync(new URL('../pages/runners.vue', import.meta.url), 'utf8')

const mutations = readFileSync(new URL('../composables/use-runner-operations.ts', import.meta.url), 'utf8')

describe('Runner panel', () => {
  test('opens from each Runner on the Runners page and stays mounted to report a removal', () => {
    expect(runners).toContain('@click="openRunnerId = runner.id"')
    expect(runners).toContain('v-if="shownRunner"')
    expect(runners).toContain('@removed="runnerRemoved"')
  })

  test('switches between every team and chosen teams, granting each or all', () => {
    expect(panel).toContain('input: { ownership: { ...ownership.value, teamAccess } }')
    expect(panel).toContain('label="Select all"')
    expect(panel).toContain('mutations.addTeamGrant.mutateAsync({ runnerId, teamId: team.id })')
    expect(panel).toContain('mutations.removeTeamGrant.mutateAsync({ runnerId, teamId: team.id })')
  })

  test('grants every team on the Runner Select all began on, though the panel moves to another Runner meanwhile', () => {
    expect(panel).not.toMatch(/TeamGrant\.mutateAsync\(\{ runnerId: props\.runner\.id/)
    expect(panel.match(/await setGrant\(runnerId, team, grant\)/g)).toHaveLength(2)
  })

  test('offers Switch now once a Runner told to Update now starts draining', () => {
    expect(panel).toMatch(
      /\(\) => props\.runner\.updateDrain !== undefined,\s+draining => \{\s+if \(!draining\) return\s+updateStatus\.value = ''\s+mutations\.requestUpdate\.reset\(\)/
    )
  })

  test('says beside each change what the server rejected and why', () => {
    expect(panel).toContain('error instanceof Error ? error.message')
    expect(panel).toContain('<p v-if="accessError" role="alert"')
    expect(panel).toContain('{{ mutations.rename.error.value.message }}')
    expect(panel).toContain('{{ mutations.remove.error.value.message }}')
  })

  test('confirms each saved change in the drawer as saved', () => {
    expect(panel).toContain('<RunnerSavedStatus v-else-if="accessStatus" :text="accessStatus" />')
    expect(panel).toContain('<RunnerSavedStatus v-else-if="nameStatus" :text="nameStatus" />')
    expect(panel).toContain('<RunnerSavedStatus v-else-if="automaticUpdatesStatus" :text="automaticUpdatesStatus" />')
    expect(settingsSource).toContain('<RunnerSavedStatus v-else-if="status" :text="status" />')
    expect(harnessSource).toContain('<RunnerSavedStatus v-else-if="status" :text="status" />')
  })

  test('forgets saved feedback when it shows another Runner', () => {
    expect(panel).toContain('() => props.runner.id,')
    expect(settingsSource).toContain('() => props.runner.id,')
    expect(harnessSource).toContain('() => props.runner.id,')
  })

  test('shows each sandbox the machine lacks as a warning that says how to fix it', () => {
    expect(panel).toContain('v-for="warning in sandboxWarnings"')
    expect(panel).toContain('color="warning"')
    expect(panel).toContain(':description="`${warning.reason} ${warning.fix}`"')
    expect(harnessSource).toContain('color="warning"')
  })

  test('shows the deploys the machine accepts without offering to change them, and calls no deploy Runner sandboxed', () => {
    expect(panel).toContain('v-for="deploy in runner.capabilities.acceptedDeploys"')
    expect(panel).toContain('with <code>kitman runner deploys</code>')
    expect(panel).not.toMatch(/acceptedDeploys[^\n]*mutate/u)
    expect(panel).toMatch(/<p v-if="runner\.role === 'deploy'">None\. Its deploys run on the machine itself/u)
  })

  test('renames and removes the Runner', () => {
    expect(panel).toContain('mutations.rename.mutateAsync({ runnerId: props.runner.id, name: trimmed })')
    expect(panel).toContain('mutations.remove.mutateAsync({ runnerId: props.runner.id })')
    expect(mutations).toContain('.updateRunner(runnerId, { name })')
    expect(mutations).toContain('.removeRunner(runnerId)')
  })
})

const now = new Date('2026-10-25T12:00:00.000Z')

const runner = (name: string, overrides: Partial<Runner> = {}): Runner => ({
  id: name,
  workspaceId: 'ws-1',
  agentIdentityId: `${name}-agent`,
  ownership: { kind: 'workspace', teamAccess: 'all' },
  teamGrantIds: [],
  name,
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  container: false,
  automaticUpdates: true,
  capabilities: {
    harnesses: ['claude'],
    configWriters: [],
    sandboxBackends: [],
    deliveryTools: [],
    bun: { available: true },
    secretProviderTypes: []
  },
  labels: [],
  lastHeartbeatAt: '2026-10-25T11:59:30.000Z',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
  ...overrides
})

const personal = { kind: 'personal', ownerUserId: 'user-1', teamAccess: 'all' } as const

const offlineSince = (lastHeartbeatAt: string) =>
  ({ lastHeartbeatAt, state: { kind: 'offline', since: lastHeartbeatAt } }) as const

const broken = {
  state: {
    kind: 'needs_attention',
    problems: [
      {
        code: 'credential_refused',
        message: 'The control plane refused this Runner.',
        fix: 'Pair it again.',
        startedAt: '2026-10-25T11:00:00.000Z'
      }
    ]
  }
} as const

describe('Runners by health', () => {
  test('says in words whether each Runner is online, needs attention or how long it has not been seen', () => {
    expect(runnerHealthWords(runner('a'), now)).toEqual({ label: 'Online', tone: 'success' })
    expect(
      runnerHealthWords(
        runner('g', {
          updateDrain: {
            version: '1.1.0',
            since: '2026-10-25T11:50:00.000Z',
            until: '2026-10-25T12:20:00.000Z',
            waitingFor: []
          }
        }),
        now
      )
    ).toEqual({ label: 'Draining to update', tone: 'warning' })
    expect(runnerHealthWords(runner('b', broken), now)).toEqual({ label: 'Needs attention', tone: 'error' })
    expect(runnerHealthWords(runner('c', offlineSince('2026-10-25T11:48:00.000Z')), now)).toEqual({
      label: 'Not seen for 12 minutes',
      tone: 'warning'
    })
    expect(runnerHealthWords(runner('d', offlineSince('2026-10-25T08:30:00.000Z')), now)).toMatchObject({
      label: 'Not seen for 3 hours'
    })
    const { lastHeartbeatAt: _never, ...silent } = runner('f', { state: { kind: 'offline' } })

    expect(runnerHealthWords(silent, now)).toEqual({ label: 'Not seen yet', tone: 'warning' })
    expect(runnerHealthWords(runner('e', { status: 'disabled' }), now)).toEqual({ label: 'Disabled', tone: 'neutral' })
  })

  test('lists personal Runners first, then shared ones, each online first, then needing attention, offline and disabled', () => {
    const runners = [
      runner('ci-offline', offlineSince('2026-10-25T11:40:00.000Z')),
      runner('ci-online'),
      runner('laptop-broken', { ownership: personal, ...broken }),
      runner('team-online', { ownership: { kind: 'team', teamId: 'cb-1' } }),
      runner('ci-disabled', { status: 'disabled' }),
      runner('desktop-online', { ownership: personal }),
      runner('ci-broken', broken)
    ]

    expect(orderedRunners(runners).map(entry => entry.name)).toEqual([
      'desktop-online',
      'laptop-broken',
      'ci-online',
      'team-online',
      'ci-broken',
      'ci-offline',
      'ci-disabled'
    ])
  })
})

describe('What each Runner is doing now', () => {
  const task = { id: 'task-1', taskKey: 'KIT-142', title: 'Restore the load view' }

  test('counts the slots its work holds against those its replicas offer', () => {
    expect(
      runnerLoad({
        runnerId: 'r',
        working: [
          { runId: 'run-1', task },
          { runId: 'run-1', stepKey: 'build', task }
        ],
        capacitySlots: 4
      })
    ).toEqual({ busy: 2, filled: 2, capacity: 4, label: '2 of 4 slots', tone: 'success' })
    expect(runnerLoad({ runnerId: 'r', working: [{ runId: 'run-1' }] })).toEqual({ busy: 1, label: '1 running' })
    expect(runnerLoad(undefined)).toEqual({ busy: 0, label: '0 running' })
    expect(runnerLoad({ runnerId: 'r', working: [], capacitySlots: 1 })).toEqual({
      busy: 0,
      filled: 0,
      capacity: 1,
      label: '0 of 1 slot',
      tone: 'success'
    })
  })

  test('names each Run it works on once, by its Task and the Steps it runs, and nothing when idle', () => {
    expect(
      runnerWork({
        runnerId: 'r',
        working: [
          { runId: 'run-1', task },
          { runId: 'run-1', stepKey: 'build', task },
          { runId: 'run-2', stepKey: 'review' }
        ]
      })
    ).toEqual(['KIT-142 Restore the load view · build', 'A Run without a Task · review'])
    expect(runnerWork({ runnerId: 'r', working: [] })).toEqual([])
    expect(runnerWork(undefined)).toEqual([])
  })

  test('counts a slot the checks of an agent hold, and says they are the checks of its Step', () => {
    const activity = {
      runnerId: 'r',
      working: [
        { runId: 'run-1', stepKey: 'implement', task },
        { runId: 'run-1', stepKey: 'implement', agentChecks: true as const, task }
      ],
      capacitySlots: 2
    }

    expect(runnerLoad(activity)).toMatchObject({ busy: 2, label: '2 of 2 slots' })
    expect(runnerWork(activity)).toEqual(['KIT-142 Restore the load view · implement · checks of implement'])
  })

  test('lists a deploy that runs beside the slots, though it fills none', () => {
    const deploying = {
      runnerId: 'r',
      working: [{ runId: 'run-1', stepKey: 'deploy', besideSlots: true as const, task }],
      capacitySlots: 2
    }

    expect(runnerActivityView({ items: [deploying] }, 'r')).toMatchObject({
      load: { busy: 0, filled: 0, label: '0 of 2 slots', tone: 'success' },
      summary: 'KIT-142 Restore the load view · deploy'
    })
  })

  test('calls a Runner idle only once the activity read answers, and its load and work unknown until then', () => {
    expect(runnerActivityView(undefined, 'r')).toEqual({
      load: { label: 'Load unknown' },
      work: [],
      summary: 'Unknown'
    })
    expect(runnerActivityView({ items: [] }, 'r')).toEqual({
      load: { busy: 0, label: '0 running' },
      work: [],
      summary: 'Idle'
    })
    expect(
      runnerActivityView(
        { items: [{ runnerId: 'r', working: [{ runId: 'run-1', stepKey: 'verify', task }], capacitySlots: 1 }] },
        'r'
      )
    ).toEqual({
      load: { busy: 1, filled: 1, capacity: 1, label: '1 of 1 slot', tone: 'warning' },
      work: ['KIT-142 Restore the load view · verify'],
      summary: 'KIT-142 Restore the load view · verify'
    })
  })
})
