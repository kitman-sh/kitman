import type { Runner } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  runnerCredentialLabel,
  runnerReleaseChannel,
  runnerStateExactTime,
  runnerStateLabel,
  runnerStateTone,
  runnerServicesUpdate,
  runnerUpdateDrain,
  runnerUpdateOffer
} from './runner-operations'

const now = new Date('2026-10-25T12:00:00.000Z')

const runner = (overrides: Partial<Runner>): Runner => ({
  id: 'runner-1',
  workspaceId: 'ws',
  agentIdentityId: 'agent',
  ownership: { kind: 'personal', ownerUserId: 'ada', teamAccess: 'all' },
  teamGrantIds: [],
  name: 'build-box',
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
  lastHeartbeatAt: now.toISOString(),
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  ...overrides
})

describe('What the Runners page says a Runner is doing', () => {
  test('says when it went offline at the time Kitman gives, even when the heartbeat it holds looks fresh', () => {
    const offline = runner({ state: { kind: 'offline', since: new Date(2026, 9, 22, 12).toISOString() } })

    expect(runnerStateLabel(offline, { now: new Date(2026, 9, 22, 14) })).toBe('Went offline 2h ago')
    expect(runnerStateLabel(offline, { now: new Date(2026, 10, 2) })).toBe('Went offline Oct 22, 12:00 PM')
    expect(runnerStateExactTime(offline)).toBe('Oct 22, 2026, 12:00:00 PM')
    expect(runnerStateTone(offline)).toBe('warning')
  })

  test('says online when Kitman does, however old the heartbeat it holds', () => {
    const online = runner({ lastHeartbeatAt: '2026-10-22T12:00:00.000Z' })

    expect(runnerStateLabel(online)).toBe('Online')
    expect(runnerStateTone(online)).toBe('success')
  })

  test('says a Runner that never heartbeat is offline, and one with a Problem needs attention', () => {
    expect(runnerStateLabel(runner({ state: { kind: 'offline' } }))).toBe('Offline')

    const attention = runner({
      state: {
        kind: 'needs_attention',
        problems: [
          {
            code: 'credential_refused',
            message: "Kitman refused this Runner's credential.",
            fix: 'Pair it again.',
            startedAt: now.toISOString()
          }
        ]
      }
    })

    expect(runnerStateLabel(attention)).toBe('Needs attention')
    expect(runnerStateTone(attention)).toBe('error')

    const diskLow = runner({
      state: {
        kind: 'needs_attention',
        online: true,
        problems: [
          {
            code: 'disk_low',
            message: 'The disk is too low, so this Runner paused claiming new work.',
            fix: 'Free space.',
            startedAt: now.toISOString()
          }
        ]
      }
    })

    expect(runnerStateLabel(diskLow)).toBe('Paused: low disk')
    expect(runnerStateTone(diskLow)).toBe('error')
  })

  test('names the credential status', () => {
    expect(runnerCredentialLabel(runner({}))).toBe('Credential active')
    expect(runnerCredentialLabel(runner({ credentialStatus: 'revoked' }))).toBe('Credential revoked')
    expect(runnerCredentialLabel(runner({ credentialStatus: 'never_provisioned' }))).toBe(
      'Credential never provisioned'
    )
  })
})

describe('runnerUpdateOffer', () => {
  const behind = { version: '1.0.0', latestVersion: '1.1.0' }

  test('offers "Update now" when automatic updates are off and the versions differ', () => {
    expect(runnerUpdateOffer(runner({ ...behind, automaticUpdates: false }))).toEqual({
      text: 'Update available: build-box runs kitman 1.0.0, and this control plane serves 1.1.0.',
      updateNow: true
    })
  })

  test('names the image to run instead for a container Runner, whatever its automatic updates', () => {
    for (const automaticUpdates of [true, false])
      expect(runnerUpdateOffer(runner({ ...behind, container: true, automaticUpdates }))).toEqual({
        text: 'build-box runs in a container, which does not update itself. Run it from an image with kitman 1.1.0, the version this control plane serves.',
        updateNow: false
      })
  })

  test('offers "Switch now" while automatic updates are on, since the Runner waits for a moment when no Step runs', () => {
    expect(runnerUpdateOffer(runner(behind))).toMatchObject({ updateNow: false, switchNow: true })
  })

  test('says nothing while the Runner runs the version its control plane serves', () => {
    expect(runnerUpdateOffer(runner({ version: '1.1.0', latestVersion: '1.1.0', automaticUpdates: false }))).toBe(
      undefined
    )
  })
})

describe('runnerReleaseChannel', () => {
  test('names the channel a Runner follows, and stable from a control plane that names none', () => {
    expect(runnerReleaseChannel(runner({ releaseChannel: 'next' }))).toEqual({
      channel: 'next',
      meaning: 'Updates to stable releases and release candidates.'
    })
    expect(runnerReleaseChannel(runner({}))).toEqual({ channel: 'stable', meaning: 'Updates to stable releases only.' })
  })

  test('offers a release candidate on next', () => {
    expect(
      runnerUpdateOffer(runner({ version: '1.0.0', latestVersion: '1.1.0-rc.1', releaseChannel: 'next' }))
    ).toMatchObject({ updateNow: false })
    expect(runnerUpdateOffer(runner({ version: '1.0.0', latestVersion: '1.1.0-rc.1' }))).toBeUndefined()
  })
})

describe('a Runner that waits to update its services', () => {
  const until = new Date(2026, 10, 28, 15, 43)

  const update = {
    since: new Date(2026, 10, 27, 15, 43).toISOString(),
    claimsUntil: until.toISOString(),
    waitingFor: []
  }

  test('says what it updates, the Runs it waits for, and how long it keeps taking work', () => {
    const waiting = runner({
      servicesUpdate: {
        ...update,
        engine: '1.46.0',
        egress: '0.127.0',
        waitingFor: [{ runId: 'run-1', loopId: 'build', taskKey: 'KIT-541' }],
        othersWaitingFor: 1
      }
    })

    expect(runnerServicesUpdate(waiting, { now: new Date(2026, 10, 28, 15, 20) })).toEqual({
      text: 'build-box updates its Engine to 1.46.0 and its Egress to 0.127.0 once no Environment of the Runs below runs. It keeps taking work until Nov 28, 3:43 PM, then takes none that needs an Environment until it has switched.',
      waitingFor: [{ runId: 'run-1', label: 'KIT-541 build' }],
      others: '1 other Run you cannot see'
    })
    expect(runnerStateLabel(waiting)).toBe('Online')
  })

  test('says when it takes no more work that needs an Environment', () => {
    expect(runnerServicesUpdate(runner({ servicesUpdate: { ...update, egress: '0.127.0' } }), { now: until })).toEqual({
      text: 'build-box updates its Egress to 0.127.0 as soon as no Environment runs. Until then it takes no work that needs an Environment.',
      waitingFor: []
    })
    expect(runnerServicesUpdate(runner({}), { now: until })).toBeUndefined()
  })
})

describe('a Runner draining for an update', () => {
  const draining = runner({
    version: '1.0.0',
    latestVersion: '1.1.0',
    updateDrain: {
      version: '1.1.0',
      since: new Date(2026, 10, 28, 15, 13).toISOString(),
      until: new Date(2026, 10, 28, 15, 43).toISOString(),
      waitingFor: [
        { runId: 'run-1', loopId: 'build', taskKey: 'KIT-541' },
        { runId: 'run-2', loopId: 'release' }
      ]
    }
  })

  test('says it drains instead of online', () => {
    expect(runnerStateLabel(draining)).toBe('Draining to update')
    expect(runnerStateTone(draining)).toBe('warning')
  })

  test('says what it updates to, the Runs it waits for, when its agent Steps hand over, and offers to switch now', () => {
    expect(runnerUpdateDrain(draining, { now: new Date(2026, 10, 28, 15, 20) })).toEqual({
      text: 'build-box is draining to update to kitman 1.1.0. It takes no new work, and switches once the Runs below finish. A running Verification finishes first; an agent Step still running at Nov 28, 3:43 PM goes back to the queue.',
      waitingFor: [
        { runId: 'run-1', label: 'KIT-541 build' },
        { runId: 'run-2', label: 'release' }
      ],
      switchNow: true
    })
    expect(runnerUpdateOffer(draining)).toBeUndefined()
  })

  test('says it switches by its deadline when it holds no work', () => {
    const idle = runner({
      updateDrain: {
        version: '1.1.0',
        since: new Date(2026, 10, 28, 15, 13).toISOString(),
        until: new Date(2026, 10, 28, 15, 43).toISOString(),
        waitingFor: []
      }
    })

    expect(runnerUpdateDrain(idle, { now: new Date(2026, 10, 28, 15, 20) })?.text).toBe(
      'build-box is draining to update to kitman 1.1.0. It takes no new work, and switches as soon as its last work stops. A running Verification finishes first; an agent Step still running at Nov 28, 3:43 PM goes back to the queue.'
    )
    expect(runnerUpdateDrain(runner({}))).toBeUndefined()
  })

  test('counts the Runs it waits for that the reader may not see', () => {
    const hidden = runner({
      updateDrain: {
        version: '1.1.0',
        since: new Date(2026, 10, 28, 15, 13).toISOString(),
        until: new Date(2026, 10, 28, 15, 43).toISOString(),
        waitingFor: [],
        othersWaitingFor: 2
      }
    })

    expect(runnerUpdateDrain(hidden, { now: new Date(2026, 10, 28, 15, 20) })).toMatchObject({
      text: 'build-box is draining to update to kitman 1.1.0. It takes no new work, and switches once the Runs below finish. A running Verification finishes first; an agent Step still running at Nov 28, 3:43 PM goes back to the queue.',
      waitingFor: [],
      others: '2 other Runs you cannot see'
    })
  })

  test('says a container Runner stops instead of switching and hides "Switch now"', () => {
    const pod = runner({
      container: true,
      version: '1.0.0',
      latestVersion: '1.1.0',
      updateDrain: {
        version: '1.1.0',
        since: new Date(2026, 10, 28, 15, 13).toISOString(),
        until: new Date(2026, 10, 28, 15, 43).toISOString(),
        waitingFor: []
      }
    })

    expect(runnerUpdateDrain(pod, { now: new Date(2026, 10, 28, 15, 20) })).toEqual({
      text: 'build-box is draining to update to kitman 1.1.0. It takes no new work, and stops as soon as its last work stops. A running Verification finishes first; an agent Step still running at Nov 28, 3:43 PM goes back to the queue.',
      waitingFor: [],
      switchNow: false
    })
    expect(runnerUpdateOffer(pod)).toBeUndefined()
  })
})
