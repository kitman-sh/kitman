import { afterAll, beforeAll, expect, it } from '@effect/vitest'
import { NpmRegistry, NpmRegistryError } from '@kitman/core/npm-registry'
import { kits } from '@kitman/db'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import { KitmanDb } from './db'
import { contract, createKitInstallHarness, scheduled, skillKit } from './kit-install.test-support'
import { KitStore } from './kit.store'
import { ProgramRunStore } from './program-run.store'

contract('Kits installed from npm against Postgres and a fake registry', () => {
  const h = createKitInstallHarness('follow', '@fixture-follow')

  const {
    id,
    workspaceId,
    teamId,
    adminId,
    memberId,
    admin,
    member,
    team,
    workspace,
    runnableLoop,
    pkg,
    run,
    publish,
    install,
    installed,
    admit,
    pinsOf,
    channel,
    stableAgain,
    countingLatest,
    offline,
    follow
  } = h

  beforeAll(() => h.setupAll(), 60_000)

  afterAll(() => h.teardownAll())

  it.live(
    'follows npm with no Run: one lookup per Kit and channel moves every unpinned install, a pin stays, and a Run starts on the install as it stands',
    () =>
      Effect.gen(function* () {
        const version = (pins: readonly { readonly name: string; readonly version: string }[], name: string) =>
          pins.find(pin => pin.name === name)?.version

        yield* publish(skillKit(pkg('follow'), '1.0.0', 'follow'))
        yield* publish(skillKit(pkg('pinned'), '1.0.0', 'pinned'))
        yield* install(team, pkg('follow'))
        yield* install(workspace, pkg('follow'))
        yield* install(team, pkg('pinned'))
        yield* run(KitStore.use(store => store.pin({ ...team, name: pkg('pinned'), version: '1.0.0', actor: admin })))
        yield* publish(skillKit(pkg('follow'), '1.1.0', 'follow'))
        yield* publish(skillKit(pkg('pinned'), '1.1.0', 'pinned'))

        const earlier = yield* run(
          ProgramRunStore.use(store =>
            store.admit({
              ...team,
              loop: runnableLoop,
              input: {},
              actor: { actorType: 'human', actorId: adminId },
              requestedByUserId: adminId
            })
          ).pipe(Effect.provideService(NpmRegistry, offline))
        )

        const counting = countingLatest()
        yield* follow(counting.registry)

        const later = yield* admit()

        expect(counting.asked.get(`${pkg('follow')} stable`)).toBe(1)
        expect(counting.asked.has(`${pkg('pinned')} stable`)).toBe(false)
        expect(version(yield* pinsOf(earlier.id), pkg('follow'))).toBe('1.0.0')
        expect(version(yield* pinsOf(later.id), pkg('follow'))).toBe('1.1.0')
        expect(version(yield* pinsOf(later.id), pkg('pinned'))).toBe('1.0.0')
        expect((yield* installed(workspace)).find(kit => kit.name === pkg('follow'))?.version).toBe('1.1.0')

        const unchanged = countingLatest()
        yield* follow(unchanged.registry)
        expect((yield* installed(team)).find(kit => kit.name === pkg('follow'))?.version).toBe('1.1.0')

        yield* publish(skillKit(pkg('follow'), '1.2.0', 'follow', scheduled))
        yield* follow()

        const follow12 = (yield* installed(team)).find(kit => kit.name === pkg('follow'))

        expect([follow12?.version, follow12?.problem]).toEqual([
          '1.1.0',
          `${pkg('follow')}@1.2.0 declares schedules. Only the Kit you deploy may declare these: extend ${pkg('follow')} from it instead`
        ])
      }),
    240_000
  )

  it.live(
    'moves the other Kits while one lookup fails and another is slow, the failure showing as its install’s problem',
    () =>
      Effect.gen(function* () {
        for (const name of [pkg('answers'), pkg('unanswered'), pkg('slow')]) {
          yield* publish(skillKit(name, '1.0.0', name.slice('@fixture-follow/'.length)))
          yield* install(team, name)
          yield* publish(skillKit(name, '1.1.0', name.slice('@fixture-follow/'.length)))
        }

        const released = yield* Deferred.make<void>()

        const flaky = {
          ...h.npm.registry,
          latest: (name: string, channel?: 'stable' | 'next') => {
            if (name === pkg('unanswered'))
              return Effect.fail(
                new NpmRegistryError({ kind: 'unreachable', message: `npm did not answer for ${name}` })
              )

            const answer = h.npm.registry.latest(name, channel)

            return name === pkg('slow') ? Effect.andThen(Deferred.await(released), answer) : answer
          }
        }

        const versionOf = (name: string) => Effect.map(installed(team), kits => kits.find(kit => kit.name === name))

        const pass = yield* Effect.forkChild(follow(flaky))

        yield* versionOf(pkg('answers')).pipe(
          Effect.repeat({ until: kit => kit?.version === '1.1.0', schedule: Schedule.spaced('100 millis') }),
          Effect.timeout('60 seconds')
        )
        expect((yield* versionOf(pkg('slow')))?.version).toBe('1.0.0')

        yield* Deferred.succeed(released, undefined)
        yield* Fiber.join(pass)

        const unanswered = yield* versionOf(pkg('unanswered'))

        expect([unanswered?.version, unanswered?.problem]).toEqual([
          '1.0.0',
          `npm did not answer for ${pkg('unanswered')}`
        ])
        expect((yield* versionOf(pkg('slow')))?.version).toBe('1.1.0')
      }),
    240_000
  )

  it.live(
    'fetches a release once for every install that follows it, and records a refused fetch as each one’s problem',
    () =>
      Effect.gen(function* () {
        const name = pkg('unfetchable')

        yield* publish(skillKit(name, '1.0.0', 'unfetchable'))
        yield* install(team, name)
        yield* install(workspace, name)
        yield* publish(skillKit(name, '1.1.0', 'unfetchable'))

        let fetches = 0

        const failing = {
          ...h.npm.registry,
          kit: (kit: string, version: string) =>
            kit === name
              ? Effect.andThen(
                  Effect.sync(() => (fetches += 1)),
                  Effect.fail(
                    new NpmRegistryError({ kind: 'unreachable', message: `npm did not send ${kit}@${version}` })
                  )
                )
              : h.npm.registry.kit(kit, version)
        }

        yield* follow(failing)

        const left = [...(yield* installed(team)), ...(yield* installed(workspace))].filter(kit => kit.name === name)

        expect(fetches).toBe(1)
        expect(left.map(kit => [kit.version, kit.problem])).toEqual([
          ['1.0.0', `npm did not send ${name}@1.1.0`],
          ['1.0.0', `npm did not send ${name}@1.1.0`]
        ])
      }),
    120_000
  )

  it.live(
    'leaves an install that moved or changed channel while npm was asked as the newer change left it',
    () =>
      Effect.gen(function* () {
        const moved = pkg('moved-while-asked')
        const switched = pkg('switched-while-asked')

        for (const name of [moved, switched]) {
          yield* publish(skillKit(name, '1.0.0', name.slice('@fixture-follow/'.length)))
          yield* install(team, name)
          yield* publish(skillKit(name, '1.1.0', name.slice('@fixture-follow/'.length)))
        }

        const asking = (
          asked: string,
          during: Effect.Effect<unknown>,
          answer: Effect.Effect<string, NpmRegistryError>
        ) => ({
          ...h.npm.registry,
          latest: (name: string, channel?: 'stable' | 'next') =>
            name === asked ? Effect.andThen(during, answer) : h.npm.registry.latest(name, channel)
        })

        // Another member installs 1.2.0 while the worker's lookup still answers 1.1.0.
        yield* publish(skillKit(moved, '1.2.0', moved.slice('@fixture-follow/'.length)))
        yield* follow(
          asking(
            moved,
            run(KitStore.use(store => store.install({ ...team, name: moved, actor: member }))),
            Effect.succeed('1.1.0')
          )
        )

        const movedLeft = (yield* installed(team)).find(kit => kit.name === moved)

        expect([movedLeft?.version, movedLeft?.actsFor]).toEqual(['1.2.0', memberId])

        // The Workspace moves to next while the lookup on stable fails.
        yield* follow(
          asking(
            switched,
            channel('next'),
            Effect.fail(new NpmRegistryError({ kind: 'unreachable', message: `npm did not answer for ${switched}` }))
          )
        )
        yield* channel('stable')

        expect((yield* installed(team)).find(kit => kit.name === switched)?.problem).toBeUndefined()
      }),
    240_000
  )

  it.live(
    "follows npm's next on the Workspace's next channel, a pin over either, and never back to an older stable release",
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        yield* publish(skillKit(pkg('channel'), '1.0.0', 'channel'))
        yield* publish(skillKit(pkg('channel-pinned'), '1.0.0', 'channel-pinned'))
        yield* publish(skillKit(pkg('channel'), '1.1.0-rc.1', 'channel'))
        yield* publish(skillKit(pkg('channel-pinned'), '1.1.0-rc.1', 'channel-pinned'))

        yield* install(team, pkg('channel'))
        expect(yield* versionOf(pkg('channel'))).toBe('1.0.0')

        yield* install(team, pkg('channel-pinned'))
        yield* run(
          KitStore.use(store => store.pin({ ...team, name: pkg('channel-pinned'), version: '1.0.0', actor: admin }))
        )

        yield* channel('next')
        yield* install(team, pkg('channel'))
        yield* install(team, pkg('channel-pinned'))
        expect(yield* versionOf(pkg('channel'))).toBe('1.1.0-rc.1')
        expect(yield* versionOf(pkg('channel-pinned'))).toBe('1.0.0')

        yield* channel('stable')
        yield* install(team, pkg('channel'))
        expect(yield* versionOf(pkg('channel'))).toBe('1.1.0-rc.1')

        yield* publish(skillKit(pkg('channel'), '1.1.0', 'channel'))
        yield* install(team, pkg('channel'))
        expect(yield* versionOf(pkg('channel'))).toBe('1.1.0')

        yield* publish(skillKit(pkg('channel'), '1.2.0', 'channel'), 'next')
        yield* channel('next')
        yield* install(team, pkg('channel'))
        expect(yield* versionOf(pkg('channel'))).toBe('1.2.0')

        const pinnedLatest = yield* run(
          KitStore.use(store => store.pin({ ...team, name: pkg('channel-pinned'), version: 'latest', actor: admin }))
        )

        expect([pinnedLatest.version, pinnedLatest.pinnedVersion]).toEqual(['1.0.0', '1.0.0'])

        yield* channel('stable')
        yield* install(team, pkg('channel'))
        expect(yield* versionOf(pkg('channel'))).toBe('1.2.0')
      }).pipe(Effect.ensuring(stableAgain)),
    240_000
  )

  it.live(
    'keeps the release candidate an install or a carried install first landed on next after the move back to stable',
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        for (const name of [pkg('fresh-next'), pkg('carried-next')]) {
          yield* publish(skillKit(name, '1.0.0', name.slice('@fixture-follow/'.length)))
          yield* publish(skillKit(name, '1.1.0-rc.1', name.slice('@fixture-follow/'.length)))
        }

        yield* channel('next')
        yield* install(team, pkg('fresh-next'))
        expect(yield* versionOf(pkg('fresh-next'))).toBe('1.1.0-rc.1')

        yield* run(
          KitmanDb.use(db =>
            db.insert(kits).values({
              id: `${id}-carried-next`,
              workspaceId,
              teamId,
              name: pkg('carried-next'),
              layer: 'team',
              source: 'npm'
            })
          )
        )
        yield* admit()
        expect(yield* versionOf(pkg('carried-next'))).toBeUndefined()
        yield* follow()
        expect(yield* versionOf(pkg('carried-next'))).toBe('1.1.0-rc.1')

        yield* channel('stable')
        yield* install(team, pkg('fresh-next'))
        yield* install(team, pkg('carried-next'))
        expect(yield* versionOf(pkg('fresh-next'))).toBe('1.1.0-rc.1')
        expect(yield* versionOf(pkg('carried-next'))).toBe('1.1.0-rc.1')
      }).pipe(Effect.ensuring(stableAgain)),
    240_000
  )

  it.live(
    "follows npm's next down on the next channel when next is retagged to an older release candidate",
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        yield* publish(skillKit(pkg('retag-next'), '1.0.0', 'retag-next'))
        yield* publish(skillKit(pkg('retag-next'), '1.1.0-rc.1', 'retag-next'))
        yield* publish(skillKit(pkg('retag-next'), '1.1.0-rc.2', 'retag-next'))

        yield* channel('next')
        yield* install(team, pkg('retag-next'))
        expect(yield* versionOf(pkg('retag-next'))).toBe('1.1.0-rc.2')

        yield* publish(skillKit(pkg('retag-next'), '1.1.0-rc.1', 'retag-next'))
        yield* install(team, pkg('retag-next'))
        expect(yield* versionOf(pkg('retag-next'))).toBe('1.1.0-rc.1')
      }).pipe(Effect.ensuring(stableAgain)),
    240_000
  )

  it.live(
    "follows npm's latest down on a stable-only Workspace, when latest is retagged or a pin above it is lifted",
    () =>
      Effect.gen(function* () {
        const versionOf = (name: string) =>
          Effect.map(installed(team), kits => kits.find(kit => kit.name === name)?.version)

        yield* publish(skillKit(pkg('rollback'), '1.0.0', 'rollback'))
        yield* publish(skillKit(pkg('rollback'), '1.1.0', 'rollback'))
        yield* install(team, pkg('rollback'))
        expect(yield* versionOf(pkg('rollback'))).toBe('1.1.0')

        yield* publish(skillKit(pkg('rollback'), '1.0.0', 'rollback'))
        yield* install(team, pkg('rollback'))
        expect(yield* versionOf(pkg('rollback'))).toBe('1.0.0')

        yield* run(KitStore.use(store => store.pin({ ...team, name: pkg('rollback'), version: '1.1.0', actor: admin })))
        expect(yield* versionOf(pkg('rollback'))).toBe('1.1.0')

        yield* run(KitStore.use(store => store.unpin({ ...team, name: pkg('rollback'), actor: admin })))
        expect(yield* versionOf(pkg('rollback'))).toBe('1.0.0')
      }),
    240_000
  )
})
