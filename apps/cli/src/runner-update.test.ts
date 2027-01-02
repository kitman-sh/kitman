import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as TestClock from 'effect/testing/TestClock'
import { makeRealWork } from '@kitman/agent-runtime/real-work.test-support'
import { computePermits, superviseReplica, type RunnerReplicaControl } from '@kitman/agent-runtime/runner-replica'
import type { WorkUnit } from '@kitman/core'
import { holdsUpdateDrain, RunnerDrained, RunnerUpdated, runnerUpdater } from './runner-update'
import {
  type CliTestServices,
  cliTest as cliTestHome,
  fakeFetch,
  makeDir,
  runnerRelease,
  withFetch,
  writeText
} from './test-support'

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

const work = makeRealWork()

/** `cliTest`, with the file calls and processes of its effect counted in `work`. */
const cliTest = <A, E>(body: (home: string) => Effect.Effect<A, E, CliTestServices>) =>
  cliTestHome(home => work.of(body(home)))

// Lets the download and the `--version` check, which run on the live clock, finish however slow the host is.
const settle = Effect.gen(function* () {
  do yield* TestClock.withLive(Effect.sleep('20 millis'))
  while (work.running() > 0)
})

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
  it.effect(
    'keeps claiming while a Step runs, reports no drain, and switches once none runs, exiting onto the new kitman',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
          let running = 1

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.sync(() => running)
          })

          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
          yield* settle
          yield* TestClock.adjust('50 minutes')
          yield* settle

          expect(updater.claiming()).toBe(true)
          expect(updater.updateDrain()).toBeUndefined()
          expect(yield* machine.linked).toBe(machine.old)
          expect(updating.pollUnsafe()).toBeUndefined()

          running = 0
          yield* TestClock.adjust('1 second')
          yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
          expect(yield* machine.linked).toBe(machine.fresh)
          expect(updater.problems()).toEqual([])
        })
      )
  )

  it.effect('a claim awaiting its reply keeps it on its kitman and claiming, since the reply can bring a Step', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
        let held = { running: 0, claims: 1 }

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.sync(() => held.running + held.claims),
          steps: () => held
        })

        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle
        yield* TestClock.adjust('1 minute')
        expect(updater.claiming()).toBe(true)

        held = { running: 1, claims: 0 }
        yield* TestClock.adjust('1 minute')
        yield* settle
        expect(updater.claiming()).toBe(true)
        expect(yield* machine.linked).toBe(machine.old)

        held = { running: 0, claims: 0 }
        yield* TestClock.adjust('1 second')

        for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
      })
    )
  )

  it.effect('at a quiet moment waits up to a minute for its programs, which replay from their journal', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(1),
          steps: () => ({ running: 0, claims: 0 })
        })

        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle
        yield* TestClock.adjust('59 seconds')
        yield* settle
        expect(updating.pollUnsafe()).toBeUndefined()

        yield* TestClock.adjust('2 seconds')
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
      })
    )
  )

  it.effect('a Runner that is never quiet keeps claiming and running its Steps, and reports no drain', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle
        yield* TestClock.adjust('6 hours')
        yield* settle

        expect(updater.claiming()).toBe(true)
        expect(updater.updateDrain()).toBeUndefined()
        expect(updating.pollUnsafe()).toBeUndefined()
        expect(yield* machine.linked).toBe(machine.old)
        yield* Fiber.interrupt(updating)
      })
    )
  )

  it.effect('holds an update that waits while automatic updates are off, and switches once they are on again', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))
        let automaticUpdates = true
        let running = 1

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.sync(() => running),
          steps: () => ({ running, claims: 0 }),
          automaticUpdates: () => automaticUpdates
        })

        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle
        automaticUpdates = false
        running = 0
        yield* TestClock.adjust('10 minutes')
        yield* settle

        expect(updater.claiming()).toBe(true)
        expect(yield* machine.linked).toBe(machine.old)

        automaticUpdates = true
        yield* TestClock.adjust('1 second')

        for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
      })
    )
  )

  it.effect('moved to stable while a release candidate waits, switches to the stable release instead', () =>
    cliTest(home =>
      Effect.gen(function* () {
        let release = runnerRelease(apiUrl, 'v1.4.0-rc.1')
        const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })
        let releaseChannel: 'next' | 'stable' = 'next'
        let running = 1

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          version: 'v1.2.0',
          inFlight: Effect.sync(() => running),
          steps: () => ({ running, claims: 0 }),
          releaseChannel: () => releaseChannel
        })

        const updating = yield* updater
          .update('v1.4.0-rc.1')
          .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle
        releaseChannel = 'stable'
        running = 0
        yield* TestClock.adjust('1 minute')
        yield* settle

        expect(updater.claiming()).toBe(true)
        expect(yield* machine.linked).toBe(machine.old)

        release = runnerRelease(apiUrl, 'v1.3.0')

        for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) {
          yield* TestClock.adjust('1 second')
          yield* settle
        }

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toMatch(/\/v1\.3\.0\/kitman$/u)
      })
    )
  )

  it.effect('switches at once when told to update now while it waits for a quiet moment', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* TestClock.adjust('1 minute')
        yield* settle
        expect(updating.pollUnsafe()).toBeUndefined()

        yield* updater.update('v1.3.0', { now: true })
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(updater.claiming()).toBe(false)
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect('told to update now with no update under way, switches as soon as the release is ready', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })

        const updating = yield* updater
          .update('v1.3.0', { now: true })
          .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect('told to update now while it waits for Kitman to serve the release, switches once it does', () =>
    cliTest(home =>
      Effect.gen(function* () {
        let release = runnerRelease(apiUrl, 'v1.2.0')
        const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          version: 'v1.2.0',
          inFlight: Effect.succeed(1)
        })

        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle
        yield* updater.update('v1.3.0', { now: true })

        release = runnerRelease(apiUrl, 'v1.3.0')
        yield* TestClock.adjust('5 seconds')

        for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toMatch(/\/v1\.3\.0\/kitman$/)
      })
    )
  )

  it.effect('an update a person requested drains at once and reports the drain', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.succeed(1)
        })

        const updating = yield* updater
          .update('v1.3.0', { requested: true })
          .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.updateDrain() === undefined && tries < 250; tries += 1) yield* settle

        expect(updater.claiming()).toBe(false)
        expect(updater.updateDrain()?.version).toBe('v1.3.0')

        yield* updater.update('v1.3.0', { now: true })
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
      })
    )
  )

  it.effect('requested while an offered update waits for a quiet moment, drains at once and reports the drain', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })
        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle
        yield* TestClock.adjust('10 minutes')
        expect(updater.claiming()).toBe(true)
        expect(updater.updateDrain()).toBeUndefined()

        yield* updater.update('v1.3.0', { requested: true })
        yield* settle

        expect(updater.claiming()).toBe(false)
        expect(updater.updateDrain()?.version).toBe('v1.3.0')

        yield* updater.update('v1.3.0', { now: true })
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
      })
    )
  )

  it.effect('refused for its client protocol while Kitman serves no newer release, drains once it does', () =>
    cliTest(home =>
      Effect.gen(function* () {
        let release = runnerRelease(apiUrl, 'v1.2.0')
        const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          version: 'v1.2.0',
          inFlight: Effect.succeed(1)
        })

        const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
        yield* settle
        yield* updater.updateRequired.pipe(withFetch(machine.fetch))

        release = runnerRelease(apiUrl, 'v1.3.0')
        yield* TestClock.adjust('5 seconds')

        for (let tries = 0; updater.updateDrain() === undefined && tries < 250; tries += 1) yield* settle

        expect(updater.claiming()).toBe(false)
        expect(updater.updateDrain()?.version).toBe('v1.3.0')

        yield* TestClock.adjust('5 minutes')
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
      })
    )
  )

  it.effect('switches at once when told to update now while it drains, without waiting for the work in flight', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })

        const updating = yield* updater
          .update('v1.3.0', { requested: true })
          .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

        for (let tries = 0; updater.updateDrain() === undefined && tries < 250; tries += 1) yield* settle
        expect(updater.updateDrain()).toBeDefined()

        yield* updater.update('v1.3.0', { now: true })
        yield* settle

        expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        expect(yield* machine.linked).toBe(machine.fresh)
      })
    )
  )

  it.effect(
    'refused for its client protocol while it waits for a quiet moment, drains and switches within 5 minutes',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

          const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.succeed(1) })
          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; machine.fetched.length === 0 && tries < 250; tries += 1) yield* settle
          yield* settle
          yield* TestClock.adjust('10 minutes')
          expect(updater.claiming()).toBe(true)

          yield* updater.updateRequired.pipe(withFetch(machine.fetch))
          yield* settle

          expect(updater.claiming()).toBe(false)
          expect(updater.updateDrain()).toEqual({
            version: 'v1.3.0',
            since: '1970-01-01T00:10:00.000Z',
            until: '1970-01-01T00:15:00.000Z'
          })

          yield* TestClock.adjust('5 minutes')
          yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
        })
      )
  )

  const releaseTrains = [
    { name: 'one slot with 20-minute Steps', slots: ['slot-1'], minutes: [20], queued: 30, startedAtSwitch: 1 },
    { name: 'one slot with a 90-minute Step', slots: ['slot-1'], minutes: [90], queued: 30, startedAtSwitch: 1 },
    // Its slots never free up together while Runs are queued, so it takes them all first.
    { name: 'two slots', slots: ['slot-1', 'slot-2'], minutes: [20, 33], queued: 12, startedAtSwitch: 12 }
  ] as const

  for (const { name, slots, minutes, queued, startedAtSwitch } of releaseTrains)
    it.effect(
      `with two releases shipping while Runs are queued and in flight on ${name}, keeps claiming, cuts no Step and installs only the newest`,
      () =>
        cliTest(home =>
          Effect.gen(function* () {
            let release = runnerRelease(apiUrl, 'v1.3.0')
            const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })
            const queue = Array.from({ length: queued }, (_, index) => queuedUnit(`run-${index + 1}`))
            const running = new Set<string>()
            const released: string[] = []
            let claims = 0
            let started = 0
            let finished = 0
            let refusedBesideWork = 0

            const updater = runnerUpdater({
              apiUrl,
              runnerId: 'runner-1',
              platform,
              inFlight: Effect.sync(() => running.size + claims),
              steps: () => ({ running: running.size, claims }),
              version: 'v1.2.0'
            })

            // As the Runner claims: a reply takes a while, and its Work Unit runs before the claim stops counting.
            const control = (): RunnerReplicaControl => ({
              heartbeatReplica: () => Effect.void,
              claim: () =>
                Effect.suspend(() => {
                  if (!updater.claiming()) {
                    if (running.size + claims > 0) refusedBesideWork += 1

                    return Effect.succeed({})
                  }

                  claims += 1

                  return Effect.sleep('200 millis').pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        const next = queue.shift()

                        if (next === undefined) return {}
                        running.add(next.id)

                        return { workUnit: next }
                      })
                    ),
                    Effect.ensuring(Effect.sync(() => (claims -= 1)))
                  )
                }),
              finished: workUnitId => Effect.sync(() => void running.delete(workUnitId)),
              heartbeatWork: () => Effect.void,
              complete: () => Effect.sync(() => void (finished += 1)),
              releaseUnstarted: () => Effect.void,
              release: workUnitId => Effect.sync(() => void released.push(workUnitId))
            })

            const execute = () =>
              updater.handsOver(
                Effect.suspend(() => Effect.sleep(`${minutes[started++ % minutes.length] ?? 20} minutes`)).pipe(
                  Effect.as({ status: 'completed' as const })
                )
              )

            const replica = yield* Effect.forkChild(superviseReplica({ slots, control, executor: { execute } }))

            for (let tries = 0; started < slots.length && tries < 250; tries += 1) yield* TestClock.adjust('100 millis')

            const updating = yield* updater
              .update('v1.3.0')
              .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

            // Each release is its manifest and its binary; the clock then waits for its `--version` check, which it could time out.
            const prepared = (fetches: number) =>
              Effect.gen(function* () {
                for (let tries = 0; machine.fetched.length < fetches && tries < 250; tries += 1) yield* settle

                for (let settles = 0; settles < 10; settles += 1) yield* settle
              })

            yield* prepared(2)
            release = runnerRelease(apiUrl, 'v1.4.0')
            yield* updater.update('v1.4.0')
            yield* TestClock.adjust('1 second')
            yield* prepared(4)

            for (let minute = 0; updating.pollUnsafe() === undefined && minute < 300; minute += 1) {
              expect(updater.updateDrain()).toBeUndefined()
              yield* TestClock.adjust('1 minute')
              yield* settle
            }

            expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.4.0' }))
            expect(yield* machine.linked).toMatch(/\/v1\.4\.0\/kitman$/u)
            expect(started).toBe(startedAtSwitch)
            expect(finished).toBe(startedAtSwitch)
            expect(released).toEqual([])
            expect(refusedBesideWork).toBe(0)
            yield* Fiber.interrupt(replica)
          })
        ),
      30_000
    )

  it.effect('offered several releases while it drains, switches once, to the newest', () =>
    cliTest(home =>
      Effect.gen(function* () {
        let release = runnerRelease(apiUrl, 'v1.3.0')
        const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })
        let inFlight = 1

        const updater = runnerUpdater({ apiUrl, runnerId: 'runner-1', platform, inFlight: Effect.sync(() => inFlight) })

        const updating = yield* updater
          .update('v1.3.0', { requested: true })
          .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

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

  it.effect(
    'offered a newer release the control plane does not serve yet, as mid-deploy, switches to it once served',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          let release = runnerRelease(apiUrl, 'v1.3.0')
          const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })
          let inFlight = 1

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.sync(() => inFlight)
          })

          const updating = yield* updater
            .update('v1.3.0', { requested: true })
            .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          for (let tries = 0; updater.claiming() && tries < 250; tries += 1) yield* settle

          // Still served v1.3.0 when v1.4.0 is offered.
          yield* updater.update('v1.4.0')
          yield* TestClock.adjust('1 second')
          yield* settle

          expect(updater.updateDrain()?.version).toBe('v1.3.0')

          release = runnerRelease(apiUrl, 'v1.4.0')

          for (let tries = 0; updater.updateDrain()?.version !== 'v1.4.0' && tries < 250; tries += 1) {
            yield* TestClock.adjust('1 second')
            yield* settle
          }

          expect(updater.updateDrain()?.version).toBe('v1.4.0')

          inFlight = 0
          yield* TestClock.adjust('1 second')

          for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.4.0' }))
          expect(yield* machine.linked).toMatch(/\/v1\.4\.0\/kitman$/u)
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

          const updating = yield* updater
            .update('v1.3.0', { requested: true })
            .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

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

          const updating = yield* updater
            .update('v1.3.0', { requested: true })
            .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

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
    'at the 5-minute drain limit hands back a compute agent Step an exclusive Verification waits behind, then lets that Verification run to its end before switching',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          const machine = yield* installed(home, runnerRelease(apiUrl, 'v1.3.0'))

          // SAFETY: partial verification WorkUnit fixture; the replica loop reads only its id, lease and kind.
          const exclusiveUnit = {
            ...queuedUnit('checks-1'),
            kind: 'verification',
            checks: [],
            resourceClass: 'exclusive'
          } as WorkUnit

          const queue: WorkUnit[] = [queuedUnit('agent-1'), exclusiveUnit]
          const permits = computePermits(Effect.succeed(2))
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
              ? permits.exclusive(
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
            superviseReplica({ slots: ['slot-1', 'slot-2'], pool: 'compute', control, permits, executor: { execute } })
          )

          for (let tries = 0; claimed.size < 2 && tries < 250; tries += 1) yield* settle

          expect(events).toEqual(['started:agent-1'])

          const updating = yield* updater
            .update('v1.3.0', { requested: true })
            .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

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

        const updating = yield* updater
          .update('v1.3.0', { requested: true })
          .pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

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
    'keeps its kitman when the control plane serves %s by the time it downloads, as mid-deploy, and tries again after 5 seconds',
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
          yield* TestClock.adjust('5 seconds')

          for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.3.0' }))
          expect(yield* machine.linked).toMatch(/\/v1\.3\.0\/kitman$/u)
        })
      )
  )

  it.effect(
    'backs off exponentially (5s, 15s, 30s, 2m) while waiting for an offered release, resetting on version change',
    () =>
      cliTest(home =>
        Effect.gen(function* () {
          let release = runnerRelease(apiUrl, 'v1.2.0')
          const machine = yield* installed(home, { ...release, answer: path => release.answer(path) })

          const updater = runnerUpdater({
            apiUrl,
            runnerId: 'runner-1',
            platform,
            inFlight: Effect.succeed(0),
            version: 'v1.2.0'
          })

          const updating = yield* updater.update('v1.3.0').pipe(withFetch(machine.fetch), Effect.flip, Effect.forkChild)

          const waitForFetches = (expected: number) =>
            Effect.gen(function* () {
              for (let tries = 0; machine.fetched.length < expected && tries < 250; tries += 1) yield* settle
              expect(machine.fetched.length).toBe(expected)
            })

          // Initial attempt
          yield* waitForFetches(1)

          // Retry 1 after 5s
          yield* TestClock.adjust('4 seconds')
          yield* settle
          expect(machine.fetched.length).toBe(1)
          yield* TestClock.adjust('1 second')
          yield* waitForFetches(2)

          // Retry 2 after 15s
          yield* TestClock.adjust('14 seconds')
          yield* settle
          expect(machine.fetched.length).toBe(2)
          yield* TestClock.adjust('1 second')
          yield* waitForFetches(3)

          // Retry 3 after 30s
          yield* TestClock.adjust('29 seconds')
          yield* settle
          expect(machine.fetched.length).toBe(3)
          yield* TestClock.adjust('1 second')
          yield* waitForFetches(4)

          // Retry 4 after 2m (cap)
          yield* TestClock.adjust('119 seconds')
          yield* settle
          expect(machine.fetched.length).toBe(4)
          yield* TestClock.adjust('1 second')
          yield* waitForFetches(5)

          // Offering a newer version resets backoff back to 5s on next retry cycle.
          yield* updater.update('v1.4.0')
          yield* TestClock.adjust('2 minutes')
          yield* waitForFetches(6)

          release = runnerRelease(apiUrl, 'v1.4.0')
          yield* TestClock.adjust('5 seconds')

          for (let tries = 0; updating.pollUnsafe() === undefined && tries < 250; tries += 1) yield* settle

          expect(yield* Fiber.join(updating)).toEqual(new RunnerUpdated({ version: 'v1.4.0' }))
          expect(yield* machine.linked).toMatch(/\/v1\.4\.0\/kitman$/u)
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

  it.effect('drainAndStop stops claiming, reports updateDrain, waits for work in flight, and fails with stop', () =>
    cliTest(() =>
      Effect.gen(function* () {
        let inFlight = 1
        let checksInFlight = true
        const stop = new RunnerDrained({ version: 'v1.3.0' })

        const updater = runnerUpdater({
          apiUrl,
          runnerId: 'runner-1',
          platform,
          inFlight: Effect.sync(() => inFlight),
          checksInFlight: Effect.sync(() => checksInFlight)
        })

        const draining = yield* updater.drainAndStop('v1.3.0', stop).pipe(Effect.flip, Effect.forkChild)
        yield* TestClock.adjust('100 millis')

        expect(updater.claiming()).toBe(false)
        expect(updater.updateDrain()).toMatchObject({ version: 'v1.3.0' })

        // Calling it again while already draining is a no-op.
        yield* updater.drainAndStop('v1.3.0', stop)
        expect(draining.pollUnsafe()).toBeUndefined()

        // Even past DrainLimit, a running check keeps the pod from stopping.
        yield* TestClock.adjust('6 minutes')
        expect(draining.pollUnsafe()).toBeUndefined()

        inFlight = 0
        checksInFlight = false
        yield* TestClock.adjust('1 second')

        expect(yield* Fiber.join(draining)).toEqual(stop)
        expect(updater.updateDrain()).toBeUndefined()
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
    it.effect(`on ${failure}, keeps the link and running, reports update_failed, and retries only when asked`, () =>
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

          yield* updater.update('v1.3.0', { now: true }).pipe(withFetch(machine.fetch))
          expect(machine.fetched.length).toBeGreaterThan(fetches)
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
