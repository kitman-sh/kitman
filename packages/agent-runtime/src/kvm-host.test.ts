import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { RunnerProblemReport } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as TestClock from 'effect/testing/TestClock'
import { Engine, EngineRefused, type EngineValue } from './environment/engine'
import { makeInMemoryEngine } from './environment/in-memory-engine.test-support'
import { type KvmAccess, kvmDeviceAt, makeVmHost } from './kvm-host'

const open: KvmAccess = { kind: 'open' }

const missing: KvmAccess = { kind: 'missing' }

const refused: KvmAccess = { kind: 'refused', holder: { owner: 'root', group: 'kvm', mode: '0660' } }

/** A machine whose KVM device opens as `access` says, and an in-memory Engine to change. */
const machine = (
  access: KvmAccess,
  changed: (engine: EngineValue, kvm: { access: KvmAccess }) => Partial<EngineValue> = () => ({})
) =>
  Effect.gen(function* () {
    const kvm = { access, opened: 0 }
    const fake = makeInMemoryEngine()
    const inMemory = yield* Effect.provide(Effect.service(Engine), fake.layer)
    const engine = { ...inMemory, ...changed(inMemory, kvm) }

    const host = makeVmHost({
      open: Effect.sync(() => {
        kvm.opened += 1

        return kvm.access
      })
    })

    const check = (options: { readonly usesVm?: boolean; readonly engine?: EngineValue | undefined } = {}) =>
      Effect.gen(function* () {
        const checking = yield* Effect.forkChild(
          host.check({ usesVm: true, runnerId: 'runner-1', engine, ...options }),
          { startImmediately: true }
        )

        yield* TestClock.adjust('10 minutes')

        return yield* Fiber.join(checking)
      })

    return { kvm, host, check, left: engine.list({}) }
  })

describe('a check of a machine for VMs', () => {
  it.effect('finds nothing where a VM starts and stops and the device still opens, and leaves no VM', () =>
    Effect.gen(function* () {
      const started: string[] = []

      const { check, left } = yield* machine(open, engine => ({
        start: id => Effect.tap(engine.start(id), () => Effect.sync(() => started.push(id)))
      }))

      expect(yield* check()).toBeUndefined()
      expect(started).toHaveLength(1)
      expect(yield* left).toEqual([])
    })
  )

  for (const { when, delay } of [
    { when: 'as the VM stops', delay: '0 seconds' },
    { when: 'a second after the VM stopped, when udev is done', delay: '1 second' }
  ] as const)
    it.effect(`asks for a udev rule when access disappears ${when}`, () =>
      Effect.gen(function* () {
        const { check } = yield* machine(open, (engine, kvm) => ({
          remove: id =>
            Effect.tap(engine.remove(id), () =>
              Effect.forkDetach(
                Effect.delay(
                  Effect.sync(() => (kvm.access = refused)),
                  delay
                ),
                {
                  startImmediately: true
                }
              )
            )
        }))

        const problem = yield* check()

        expect(problem).toMatchObject({
          code: 'no_kvm',
          message: expect.stringContaining('no longer'),
          fix: expect.stringContaining('udev rule')
        })
        expect(problem?.fix).toContain('chmod and chown do not last')
        expect(Schema.is(RunnerProblemReport)(problem)).toBe(true)
      })
    )

  it.effect('tells a missing device from a refused one, and starts no VM for either', () =>
    Effect.gen(function* () {
      const noVm = () => ({ create: () => Effect.die('a VM was created') })
      const absent = yield* (yield* machine(missing, noVm)).check()
      const denied = yield* (yield* machine(refused, noVm)).check()

      expect(absent).toMatchObject({
        code: 'no_kvm',
        message: expect.stringContaining('no KVM device'),
        fix: expect.stringContaining('firmware')
      })
      expect(denied).toMatchObject({
        code: 'no_kvm',
        message: expect.stringContaining('root:kvm with mode 0660'),
        fix: expect.stringContaining('usermod -aG kvm')
      })
    })
  )

  it.effect('asks for a udev rule where the group of a refused device may not write to it either', () =>
    Effect.gen(function* () {
      const { check } = yield* machine({ kind: 'refused', holder: { owner: 'root', group: 'root', mode: '0600' } })

      const problem = yield* check()

      expect(problem?.message).toContain('root:root with mode 0600')
      expect(problem?.fix).toContain('udev rule')
      expect(Schema.is(RunnerProblemReport)(problem)).toBe(true)
    })
  )

  it.effect('says why the Engine could not start the VM on a device that opens, and still removes the VM', () =>
    Effect.gen(function* () {
      const { check, host, left } = yield* machine(open, () => ({
        start: () => Effect.fail(new EngineRefused({ operation: 'start an Environment', reason: 'x'.repeat(600) }))
      }))

      const problem = yield* check()

      expect(problem).toMatchObject({
        code: 'no_kvm',
        message: expect.stringContaining('could not start an Environment'),
        fix: expect.stringContaining('kitman runner engine status --runner runner-1')
      })
      expect(Schema.is(RunnerProblemReport)(problem)).toBe(true)
      expect(yield* left).toEqual([])
      // That the device opens says nothing of the VM that did not start.
      expect(yield* host.heartbeat(true)).toEqual(problem)
    })
  )

  it.effect('gives up on an Engine that never answers', () =>
    Effect.gen(function* () {
      const { check } = yield* machine(open, () => ({ create: () => Effect.never }))

      expect(yield* check()).toMatchObject({ code: 'no_kvm', message: expect.stringContaining('took too long') })
    })
  )

  it.effect('only opens the device without an Engine, and does nothing on a machine that uses no VMs', () =>
    Effect.gen(function* () {
      const { check, kvm } = yield* machine(open)

      expect(yield* check({ engine: undefined })).toBeUndefined()
      expect(kvm.opened).toBe(1)

      kvm.access = missing

      expect(yield* check({ usesVm: false })).toBeUndefined()
      expect(kvm.opened).toBe(1)
    })
  )
})

describe('a heartbeat on a machine for VMs', () => {
  it.effect('reports access lost since, until it returns, and nothing while VMs are not used', () =>
    Effect.gen(function* () {
      const { kvm, host } = yield* machine(open)

      expect(yield* host.heartbeat(true)).toBeUndefined()

      kvm.access = refused

      expect(yield* host.heartbeat(false)).toBeUndefined()
      expect(yield* host.heartbeat(true)).toMatchObject({
        code: 'no_kvm',
        message: expect.stringContaining('no longer')
      })

      kvm.access = open

      expect(yield* host.heartbeat(true)).toBeUndefined()
    })
  )
})

describe('the KVM device', () => {
  it.live('opens, is missing, or is refused with its owner, group and mode', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const path = `${directory}/kvm`
      const device = yield* kvmDeviceAt(path)

      expect(yield* device.open).toEqual({ kind: 'missing' })

      yield* fs.writeFileString(path, '')
      expect(yield* device.open).toEqual({ kind: 'open' })

      if (process.getuid?.() === 0) return
      yield* fs.chmod(path, 0o440)

      expect(yield* device.open).toEqual({
        kind: 'refused',
        holder: { owner: expect.stringMatching(/./u), group: expect.stringMatching(/./u), mode: '0440' }
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
