import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as TestClock from 'effect/testing/TestClock'
import { superviseReplica, verificationPermits, type RunnerReplicaControl } from '@kitman/agent-runtime/runner-replica'
import type { WorkUnit } from '@kitman/core'
import { holdsUpdateDrain, RunnerUpdated, runnerUpdater } from './runner-update'
import { cliTest, fakeFetch, makeDir, runnerRelease, withFetch, writeText } from './test-support'

const apiUrl = 'https://api.kitman.test'

const platform = process.platform === 'darwin' ? 'darwin' : 'linux'

/** A managed install linked to kitman v1.2.0, and the control plane's `release` behind fetch; counts each fetch. */
const installed = (home: string, release: ReturnType<typeof runnerRelease>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    const versions =
      platform === 'darwin'
        ? `${home}/Library/Application Support/kitman/versions`
        : `${home}/.local/share/kitman/versions`

    const old = `${versions}/v1.2.0/kitman`
    const link = `${home}/.local/bin/kitman`

    yield* makeDir(`${versions}/v1.2.0`, { recursive: true })
    yield* writeText(old, '#!/bin/sh\necho v1.2.0\n', { mode: 0o755 })
    yield* makeDir(`${home}/.local/bin`, { recursive: true })
    yield* fs.symlink(old, link)
    const fetched: string[] = []

    const fetch = fakeFetch(url => {
      fetched.push(url)

      return release.answer(new URL(url).pathname) ?? new Response('not found', { status: 404 })
    })

    return { old, fresh: `${versions}/${release.version}/kitman`, linked: fs.readLink(link), fetched, fetch }
  })

// Lets the download and the `--version` check, which run on the live clock, move on.
const settle = TestClock.withLive(Effect.sleep('20 millis'))

// SAFETY: a partial WorkUnit fixture; the replica loop reads only its id and lease.
const queuedUnit = (id: string) =>
  ({
    id,
    kind: 'agent_step',
    lease: {
      leaseOwnerId: 'runner-1',
      runnerReplicaId: 'replica-1',
      leaseId: `lease-${id}`,
      attempt: 1,
      fencingToken: `fence-${id}`,
      capacitySlot: 'slot-1',
      leaseExpiresAt: '2026-01-01T00:01:00.000Z',
      lastHeartbeatAt: '2026-01-01T00:00:00.000Z'
    }
  }) as WorkUnit

describe('the Runner updater', () => {
  it.effect('switches the link only after the work in flight finishes, then exits non-zero onto the new kitman', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
        let inFlight = 1

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.sync(() => inFlight) })
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

        expect(updater.claiming()).toBe(false)
        yield* TestClock.adjust('4 minutes')
        yield* settle
        expect(yield* machine.linked).toBe(machine.old)
        expect(updating.pollUnsafe()).toBeUndefined()

        inFlight = 0
        yield* TestClock.adjust('1 second')
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
        expect(updater.problems()).toEqual([])
      })
    )
  )

  it.effect('a Runner with a long Run and a queued Run updates without the queued Run waiting for the long one', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
        // Kitman's queue: a claim takes its first unit, and a released unit goes back to it.
        const queue = [queuedUnit('long-run')]
        const started: string[] = []
        const running = new Set<string>()

        const runner = () => {
          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.sync(() => running.size)
          })

          const control = (): RunnerReplicaControl => ({
            heartbeatReplica: () => Effect.void,
            claim: () =>
              Effect.sync(() => {
                const next = updater.claiming() ? queue.shift() : undefined

                return next === undefined ? {} : { workUnit: next }
              }),
            heartbeatWork: () => Effect.void,
            complete: () => Effect.void,
            releaseUnstarted: () => Effect.void,
            release: workUnitId => Effect.sync(() => void queue.push(queuedUnit(workUnitId)))
          })

          // No unit ever finishes; the long Run runs on past the drain.
          const execute = (unit: WorkUnit) =>
            Effect.sync(() => (started.push(unit.id), running.add(unit.id))).pipe(
              Effect.andThen(Effect.never),
              Effect.ensuring(Effect.sync(() => running.delete(unit.id)))
            )

          return { updater, replica: superviseReplica({ slots: ['slot-1', 'slot-2'], control, executor: { execute } }) }
        }

        const before = runner()
        const replica = yield* Effect.forkChild(before.replica)

        for (let tries = 0; !running.has('long-run') && tries < 250; tries += 1) yield* settle

        let longRunInFlightAtExit = false

        const updating = yield* before.updater.update('v1.3.0').pipe(
          withFetch(machine.fetch),
          Effect.tapError(() => Effect.sync(() => (longRunInFlightAtExit = running.has('long-run')))),
          Effect.flip,
          Effect.forkChild
        )

        for (let tries = 0; before.updater.claiming() && tries < 250; tries += 1) yield* settle

        queue.push(queuedUnit('queued-run'))
        yield* TestClock.adjust('4 minutes')
        yield* settle
        expect(started).toEqual(['long-run'])

        yield* TestClock.adjust('1 minute')
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(longRunInFlightAtExit).toBe(true)

        // The Runner exits, and its service starts it again on the new kitman.
        yield* Fiber.interrupt(replica)
        const after = yield* Effect.forkChild(runner().replica)

        for (let tries = 0; !running.has('queued-run') && tries < 250; tries += 1) yield* settle

        expect(running.has('queued-run')).toBe(true)
        expect(started).toEqual(['long-run', 'queued-run', 'long-run'])
        yield* Fiber.interrupt(after)
      })
    )
  )

  it.effect('reports its drain for the update, with when it switches at the latest, until it switches', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
        let inFlight = 1

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.sync(() => inFlight) })
        expect(updater.updateDrain()).toBeUndefined()
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

        expect(updater.updateDrain()).toEqual({
          version: 'v1.3.0',
          since: '1970-01-01T00:00:00.000Z',
          until: '1970-01-01T00:05:00.000Z'
        })

        inFlight = 0
        yield* TestClock.adjust('1 second')
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(updater.updateDrain()).toBeUndefined()
      })
    )
  )

  it.effect('switches at once when told to update now while it drains, without waiting for the work in flight', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

        yield* TestClock.adjust('1 minute')
        yield* settle
        expect(updating.pollUnsafe()).toBeUndefined()

        yield* updater.update('v1.3.0', { now: true })
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect('offered several releases while it drains, switches once, to the newest', () =>
    cliTest(home =>
      Effect.gen(function* () {
        let release = runnerRelease(apiUrl, 'v1.3.0')
        const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })
        let inFlight = 1

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.sync(() => inFlight) })
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

        release = runnerRelease(apiUrl, 'v1.4.0')
        yield* updater.update('v1.4.0')
        release = runnerRelease(apiUrl, 'v1.5.0')
        yield* updater.update('v1.5.0')

        yield* TestClock.adjust('1 second')

        for (let tries = 0; updater.updateDrain()?.version !== 'v1.5.0' && tries < 250; tries += 1) yield* settle

        expect(updater.updateDrain()?.version).toBe('v1.5.0')
        expect(updating.pollUnsafe()).toBeUndefined()

        inFlight = 0
        yield* TestClock.adjust('1 second')

        for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.5.0' }))
        expect(yield* machine.linked).toMatch(/\/v1\.5\.0\/kitman$/u)
      })
    )
  )

  it.effect('removes every version but the new one and the one it replaces once it switches', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
        const versions = machine.old.slice(0, machine.old.lastIndexOf('/v1.2.0/'))
        yield* makeDir(`${versions}/v1.1.0`, { recursive: true })
        yield* writeText(`${versions}/v1.1.0/kitman`, '#!/bin/sh\necho v1.1.0\n', { mode: 0o755 })
        // Not a managed version: no kitman in it.
        yield* makeDir(`${versions}/notes`, { recursive: true })

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(0) })
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect((yield* fs.readDirectory(versions)).toSorted()).toEqual(['notes', 'v1.2.0', 'v1.3.0'])
      })
    )
  )

  it.effect(
    'switches after the 5-minute drain limit even with work in flight, so a busy Runner still gets the release',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
          const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })
          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

          expect(updater.claiming()).toBe(false)
          yield* TestClock.adjust('4 minutes')
          yield* settle
          expect(yield* machine.linked).toBe(machine.old)

          yield* TestClock.adjust('1 minute')
          yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
          expect(yield* machine.linked).toBe(machine.fresh)
          expect(updater.problems()).toEqual([])
        })
      )
  )

  it.effect(
    'waits past the 5-minute drain limit for a running deploy command, then switches once it finishes even if another Run keeps going',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
          let inFlight = 2
          let deployInFlight = true

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.sync(() => inFlight),
            checksInFlight: Effect.sync(() => deployInFlight)
          })

          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

          expect(updater.claiming()).toBe(false)
          yield* TestClock.adjust('5 minutes')
          yield* settle
          expect(yield* machine.linked).toBe(machine.old)
          expect(updating.pollUnsafe()).toBeUndefined()

          yield* TestClock.adjust('3 minutes')
          yield* settle
          expect(yield* machine.linked).toBe(machine.old)
          expect(updating.pollUnsafe()).toBeUndefined()

          // The deploy finishes while a long agent Step stays in flight: DrainLimit already passed, so it switches now.
          inFlight = 1
          deployInFlight = false
          yield* TestClock.adjust('1 second')
          yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
          expect(yield* machine.linked).toBe(machine.fresh)
        })
      )
  )

  it.effect(
    'waits past the 5-minute drain limit for a running Verification however long its checks take, so it never starts over',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
          let checksInFlight = true

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.sync(() => (checksInFlight ? 1 : 0)),
            checksInFlight: Effect.sync(() => checksInFlight)
          })

          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

          // A full suite at the candidate and the baseline outlasts the drain limit many times over.
          yield* TestClock.adjust('45 minutes')
          yield* settle
          expect(updater.claiming()).toBe(false)
          expect(yield* machine.linked).toBe(machine.old)
          expect(updating.pollUnsafe()).toBeUndefined()

          checksInFlight = false
          yield* TestClock.adjust('1 second')
          yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
          expect(yield* machine.linked).toBe(machine.fresh)
        })
      )
  )

  it.effect(
    'at the 5-minute drain limit hands back an agent Step an isolated Verification waits behind, then lets that Verification run to its end before switching',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

          // SAFETY: partial verification WorkUnit fixture; the replica loop reads only its id, lease and kind.
          const isolatedUnit = {
            ...queuedUnit('checks-1'),
            kind: 'verification',
            checks: [],
            isolated: true
          } as WorkUnit

          const queue: WorkUnit[] = [queuedUnit('agent-1'), isolatedUnit]
          const permits = verificationPermits(Effect.succeed(2))
          const claimed = new Set<string>()
          const checks = new Set<string>()
          const events: string[] = []
          let checksPass = false

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.sync(() => claimed.size),
            checksInFlight: Effect.sync(() => checks.size > 0)
          })

          const settled = (workUnitId: string, event: string) =>
            Effect.sync(() => {
              claimed.delete(workUnitId)
              checks.delete(workUnitId)
              events.push(`${event}:${workUnitId}`)
            })

          const control = (): RunnerReplicaControl => ({
            heartbeatReplica: () => Effect.void,
            claim: () =>
              Effect.sync(() => {
                const next = updater.claiming() ? queue.shift() : undefined

                if (next !== undefined) claimed.add(next.id)

                if (next !== undefined && holdsUpdateDrain(next)) checks.add(next.id)

                return next === undefined ? {} : { workUnit: next }
              }),
            heartbeatWork: () => Effect.void,
            complete: completion => settled(completion.workUnitId, 'completed'),
            releaseUnstarted: () => Effect.void,
            release: workUnitId => settled(workUnitId, 'released')
          })

          const execute = (unit: WorkUnit) =>
            unit.kind === 'verification'
              ? permits.isolated(
                  Effect.sync(() => events.push(`started:${unit.id}`)).pipe(
                    Effect.andThen(Effect.sleep('1 second').pipe(Effect.repeat({ until: () => checksPass }))),
                    Effect.as({ status: 'failed' as const, failureSummary: 'checks failed' })
                  )
                )
              : updater.handsOver(
                  permits.shared(
                    Effect.sync(() => events.push(`started:${unit.id}`)).pipe(Effect.andThen(Effect.never))
                  )
                )

          const replica = yield* Effect.forkChild(
            superviseReplica({ slots: ['slot-1', 'slot-2'], control, verifications: permits, executor: { execute } })
          )

          for (let tries = 0; claimed.size < 2 && tries < 250; tries += 1) yield* settle

          expect(events).toEqual(['started:agent-1'])

          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

          yield* TestClock.adjust('4 minutes')
          yield* settle
          expect(events).toEqual(['started:agent-1'])

          yield* TestClock.adjust('1 minute')

          for (let tries = 0; events.length < 3 && tries < 250; tries += 1) yield* settle

          // The agent's permit frees as it stops, before its release reaches Kitman, so either can come first.
          expect(events.toSorted()).toEqual(['released:agent-1', 'started:agent-1', 'started:checks-1'])

          yield* TestClock.adjust('45 minutes')
          yield* settle
          expect(yield* machine.linked).toBe(machine.old)
          expect(updating.pollUnsafe()).toBeUndefined()

          checksPass = true
          yield* TestClock.adjust('2 seconds')

          for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

          expect(events.at(-1)).toBe('completed:checks-1')
          expect(events).toHaveLength(4)
          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
          expect(yield* machine.linked).toBe(machine.fresh)
          yield* Fiber.interrupt(replica)
        })
      )
  )

  it.effect('switches at once when told to update now even while a deploy command runs', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(1),
          checksInFlight: Effect.succeed(true)
        })

        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

        yield* TestClock.adjust('6 minutes')
        yield* settle
        expect(updating.pollUnsafe()).toBeUndefined()

        yield* updater.update('v1.3.0', { now: true })
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect(
    'stopping a Runner mid-deploy hands the deploy over so it runs again and deploys once the Runner is back',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

          // SAFETY: partial verification WorkUnit fixture; replica loop and holdsUpdateDrain read only id, lease, kind and command.
          const deployUnit = (id: string, stepKey: string) =>
            ({
              ...queuedUnit(id),
              kind: 'verification',
              stepKey,
              checks: [],
              command: { run: 'deploy', args: ['v1.4.0', 'v1.3.2'] }
            }) as WorkUnit

          expect(holdsUpdateDrain(deployUnit('deploy-1', 'run/command'))).toBe(true)
          // SAFETY: partial verification WorkUnit fixture; holdsUpdateDrain reads only its kind.
          const checksUnit = { ...queuedUnit('checks-1'), kind: 'verification', checks: [] } as WorkUnit
          expect(holdsUpdateDrain(checksUnit)).toBe(true)
          expect(holdsUpdateDrain(queuedUnit('agent-1'))).toBe(false)

          const queue: WorkUnit[] = [deployUnit('deploy-1', 'run/command')]
          const running = new Set<string>()
          const runningDeploys = new Set<string>()
          const events: string[] = []
          let deployed = false

          const runner = () => {
            const updater = runnerUpdater({
              apiUrl,
              runnerId: 'runner-1',
              platform,
              inFlight: Effect.sync(() => running.size),
              checksInFlight: Effect.sync(() => runningDeploys.size > 0)
            })

            const control = (): RunnerReplicaControl => ({
              heartbeatReplica: () => Effect.void,
              claim: () =>
                Effect.sync(() => {
                  const next = updater.claiming() ? queue.shift() : undefined

                  if (next !== undefined && holdsUpdateDrain(next)) runningDeploys.add(next.id)

                  return next === undefined ? {} : { workUnit: next }
                }),
              heartbeatWork: () => Effect.void,
              complete: completion =>
                Effect.sync(() => {
                  runningDeploys.delete(completion.workUnitId)
                  events.push(`completed:${completion.workUnitId}`)

                  if (completion.outcome.status === 'completed') deployed = true
                }),
              releaseUnstarted: () => Effect.void,
              release: workUnitId =>
                Effect.sync(() => {
                  runningDeploys.delete(workUnitId)
                  events.push(`interrupted:${workUnitId}`)
                  // The control plane settles the cut-off deploy command as interrupted and Deploy queues its rerun.
                  queue.push(deployUnit('deploy-2', 'run/command:2'))
                })
            })

            const execute = (unit: WorkUnit) =>
              Effect.sync(() => {
                events.push(`started:${unit.id}`)
                running.add(unit.id)
              }).pipe(
                Effect.andThen(
                  unit.id === 'deploy-1'
                    ? Effect.never
                    : Effect.succeed({
                        status: 'completed' as const,
                        evidence: {
                          head: { revision: 'a'.repeat(40), tree: 't1', checks: [] },
                          commanded: {
                            status: 'exited' as const,
                            exitCode: 0,
                            lastLine: 'kitman-deploy: deployed v1.4.0',
                            outputTail: 'kitman-deploy: deployed v1.4.0',
                            durationMs: 100
                          }
                        }
                      })
                ),
                Effect.ensuring(Effect.sync(() => running.delete(unit.id)))
              )

            return { updater, replica: superviseReplica({ slots: ['slot-1'], control, executor: { execute } }) }
          }

          const first = yield* Effect.forkChild(runner().replica)

          for (let tries = 0; !running.has('deploy-1') && tries < 250; tries += 1) yield* settle

          // Stop the Runner mid-deploy (as a restart or forced update switch does).
          yield* Fiber.interrupt(first)
          expect(events).toEqual(['started:deploy-1', 'interrupted:deploy-1'])
          expect(deployed).toBe(false)

          // Start the Runner again; it claims the rerun deploy command and completes it.
          const second = yield* Effect.forkChild(runner().replica)

          for (let tries = 0; !deployed && tries < 250; tries += 1) yield* settle

          expect(deployed).toBe(true)
          expect(events).toEqual(['started:deploy-1', 'interrupted:deploy-1', 'started:deploy-2', 'completed:deploy-2'])
          expect(yield* machine.linked).toBe(machine.old)
          yield* Fiber.interrupt(second)
        })
      )
  )

  it.effect.each(['v1.1.0', 'v1.2.0'])(
    'keeps its kitman when the control plane serves %s by the time it downloads, as mid-deploy, and tries again after 2 minutes',
    served =>
      cliTest(home =>
        Effect.gen(function* () {
          let release = runnerRelease(apiUrl, served)
          const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.succeed(0),
            version: 'v1.2.0'
          })

          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
          yield* settle

          expect(yield* machine.linked).toBe(machine.old)
          expect(updater.claiming()).toBe(true)
          expect(updating.pollUnsafe()).toBeUndefined()

          release = runnerRelease(apiUrl, 'v1.3.0')
          yield* TestClock.adjust('2 minutes')

          for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
          expect(yield* machine.linked).toMatch(/\/v1\.3\.0\/kitman$/u)
        })
      )
  )

  it.effect(
    'on stable, keeps its kitman when the control plane serves a release candidate, even offered a stable release',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0-rc.1'))

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.succeed(0),
            version: 'v1.2.0',
            releaseChannel: () => 'stable'
          })

          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.forkChild)

          for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
          yield* settle

          expect(yield* machine.linked).toBe(machine.old)
          expect(updater.claiming()).toBe(true)
          expect(updating.pollUnsafe()).toBeUndefined()
          yield* Fiber.interrupt(updating)
        })
      )
  )

  it.effect('on next, updates to a release candidate the control plane serves', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0-rc.1'))

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(0),
          version: 'v1.2.0',
          releaseChannel: () => 'next'
        })

        const updated = yield* updater.update('v1.3.0-rc.1').pipe(withFetch(machine.fetch), Effect.flip)

        expect(updated).toEqual(new RunnerUpdated({ version: 'v1.3.0-rc.1' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect('updates a Runner on a release candidate to its stable release', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(0),
          version: 'v1.3.0-rc.6'
        })

        const updated = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip)

        expect(updated).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect('keeps a dev build of a Runner made after the release it is offered', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(0),
          version: 'v1.3.0-3-g9610768a'
        })

        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle

        expect(yield* machine.linked).toBe(machine.old)
        expect(updater.claiming()).toBe(true)
        yield* Fiber.interrupt(updating)
      })
    )
  )

  it.effect('a Runner that cannot update itself reports update_required for the release it is offered', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(0) })

        yield* updater.cannotUpdate('v1.3.0')

        expect(updater.claiming()).toBe(true)
        expect(updater.problems()).toEqual([
          {
            code: 'update_required',
            message: expect.stringContaining('v1.3.0'),
            fix: 'Run it from an image with kitman v1.3.0, then start it again.'
          }
        ])
      })
    )
  )

  const failures = [
    ['a download that does not match its sha256', runnerRelease(apiUrl, 'v1.3.0', '0'.repeat(64)), 'download'],
    ['a new kitman that fails `--version`', runnerRelease(apiUrl, 'v1.3.0', undefined, false), 'start'],
    [
      'a release manifest that is not JSON',
      { ...runnerRelease(apiUrl, 'v1.3.0'), answer: () => new Response('{"version": "v1.3') },
      'download'
    ]
  ] as const

  for (const [failure, release, step] of failures)
    it.effect(`on ${failure}, keeps the link and running, reports update_failed, and does not retry that version`, () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, release)
          const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(0) })

          yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch))

          expect(yield* machine.linked).toBe(machine.old)
          expect(updater.claiming()).toBe(true)
          expect(updater.problems()).toEqual([
            {
              code: 'update_failed',
              message: expect.stringMatching(new RegExp(`v1\\.3\\.0.*${step}`, 'u')),
              fix: expect.stringContaining('kitman runner restart runner-1')
            }
          ])

          const fetches = machine.fetched.length
          yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch))
          expect(machine.fetched.length).toBe(fetches)
        })
      )
    )
})

describe('the Runner updater, when Kitman refuses its client protocol', () => {
  it.effect('installs the release the control plane serves once its work finishes, and exits onto it', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v2.0.0'))
        let inFlight = 1

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.sync(() => inFlight) })
        const updating = yield* updater.updateRequired.pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

        expect(updater.claiming()).toBe(false)
        expect(yield* machine.linked).toBe(machine.old)

        inFlight = 0
        yield* TestClock.adjust('1 second')
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v2.0.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect('switches after the drain limit even with work in flight, since Kitman gives it no more work', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v2.0.0'))
        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })
        const updating = yield* updater.updateRequired.pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

        yield* TestClock.adjust('5 minutes')
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v2.0.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect.each(['v1.1.0', 'v1.2.0'])(
    'keeps its kitman when the refusing Kitman serves %s, not newer than its own, as one does mid-deploy',
    served =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, served))

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.succeed(0),
            version: 'v1.2.0'
          })

          yield* updater.updateRequired.pipe(withFetch(machine.fetch))

          expect(yield* machine.linked).toBe(machine.old)
          expect(updater.claiming()).toBe(true)
        })
      )
  )

  it.effect.each(['v2.0.0-rc.1', 'v2.0.0-3-g9610768a'])(
    'on stable, keeps its kitman when the refusing Kitman serves the prerelease %s',
    served =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, served))

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.succeed(0),
            version: 'v1.2.0'
          })

          yield* updater.updateRequired.pipe(withFetch(machine.fetch))

          expect(yield* machine.linked).toBe(machine.old)
          expect(updater.claiming()).toBe(true)
        })
      )
  )

  it.effect.each(['v2.0.0-rc.1', 'v2.0.0-3-g9610768a'])(
    'a Runner on stable that cannot update itself keeps running while Kitman serves the prerelease %s',
    served =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, served))

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.succeed(0),
            version: 'v1.2.0'
          })

          yield* updater.stopWhenDrained('stopped').pipe(withFetch(machine.fetch))

          expect(updater.claiming()).toBe(true)
        })
      )
  )

  it.effect('a Runner that cannot update itself stops once its work in flight finishes', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let inFlight = 1

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.sync(() => inFlight) })
        const stopping = yield* updater.stopWhenDrained('stopped').pipe(Effect.flip, Effect.forkChild)

        yield* settle
        expect(updater.claiming()).toBe(false)
        expect(stopping.pollUnsafe()).toBeUndefined()

        inFlight = 0
        yield* TestClock.adjust('1 second')

        expect(yield* Fiber.join(stopping)).toBe('stopped')
      })
    )
  )

  it.effect(
    'a Runner that cannot update itself keeps running while Kitman serves no newer kitman, and checks again after 10 minutes',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.2.0'))

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.succeed(0),
            version: 'v1.2.0'
          })

          yield* updater.stopWhenDrained('stopped').pipe(withFetch(machine.fetch))
          expect(updater.claiming()).toBe(true)
          const fetches = machine.fetched.length

          yield* updater.stopWhenDrained('stopped').pipe(withFetch(machine.fetch))
          expect(machine.fetched.length).toBe(fetches)

          yield* TestClock.adjust('10 minutes')
          yield* updater.stopWhenDrained('stopped').pipe(withFetch(machine.fetch))
          expect(machine.fetched.length).toBeGreaterThan(fetches)
        })
      )
  )

  it.effect('on a failed install keeps its kitman, and tries again only after 10 minutes', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v2.0.0', '0'.repeat(64)))
        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(0) })

        yield* updater.updateRequired.pipe(withFetch(machine.fetch))

        expect(yield* machine.linked).toBe(machine.old)
        const fetches = machine.fetched.length

        yield* updater.updateRequired.pipe(withFetch(machine.fetch))
        expect(machine.fetched.length).toBe(fetches)

        yield* TestClock.adjust('10 minutes')
        yield* updater.updateRequired.pipe(withFetch(machine.fetch))
        expect(machine.fetched.length).toBeGreaterThan(fetches)
      })
    )
  )

  it.effect('checks version against the manifest before downloading the binary', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const notNewer = yield* installed(home, runnerRelease(apiUrl, 'v1.2.0'))

        const sameVersionUpdater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(0),
          version: 'v1.2.0'
        })

        yield* sameVersionUpdater.updateRequired.pipe(withFetch(notNewer.fetch))
        expect(notNewer.fetched).toEqual([`${apiUrl}/v1/runner-release`])
      })
    )
  )

  it.effect('checks release channel against the manifest before downloading the binary', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const rcRelease = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0-rc.1'))

        const stableChannelUpdater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(0),
          version: 'v1.2.0',
          releaseChannel: () => 'stable'
        })

        yield* stableChannelUpdater.updateRequired.pipe(withFetch(rcRelease.fetch))
        expect(rcRelease.fetched).toEqual([`${apiUrl}/v1/runner-release`])
      })
    )
  )
})
