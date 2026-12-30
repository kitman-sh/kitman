import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { EngineUnderTest, readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { kvmDevice, makeVmHost } from '@kitman/agent-runtime/kvm-host'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { deciderAnswer } from './egress-decider.test-support'
import {
  Machines,
  connect,
  detach,
  noParent,
  realEngineTests,
  startedMachine,
  stillDetached
} from './environments.test-support'

realEngineTests(it => {
  it.effect('passes the check of a machine for VMs', () =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const host = makeVmHost(yield* kvmDevice, () => Effect.undefined)

      expect(yield* host.check({ usesVm: true, runnerId: 'runner-check', engine, engineFix: '' })).toBeUndefined()
      expect(yield* engine.list({ runnerId: 'runner-check' })).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect("says that the machine's kernel ended a VM for memory", () =>
    Effect.gen(function* () {
      const engine = yield* Engine
      const machines = yield* Machines
      const fs = yield* FileSystem.FileSystem
      const { image } = yield* EngineUnderTest

      const { id } = yield* Effect.acquireRelease(
        engine.create({ runnerId: 'runner-1', work: { kind: 'other' }, image, cpus: 1, memory: GiB.make(1) }),
        ({ id }) => Effect.orDie(engine.remove(id))
      )

      yield* engine.start(id)
      const pid = yield* Effect.fromNullishOr((yield* machines.inspect(id)).pid)
      const cgroup = (yield* fs.readFileString(`/proc/${pid}/cgroup`)).trim().replace('0::', '')
      yield* fs.writeFileString(`/sys/fs/cgroup${cgroup}/memory.swap.max`, '0')
      yield* fs.writeFileString(`/sys/fs/cgroup${cgroup}/memory.max`, '1M')

      const loss = yield* Effect.sleep('100 millis').pipe(
        Effect.andThen(engine.lossOf(id)),
        Effect.repeat({ until: loss => loss !== undefined }),
        Effect.timeout('30 seconds')
      )

      expect(loss).toBe('out_of_memory')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('keeps its VMs and their detached commands through a restart of its server', () =>
    Effect.gen(function* () {
      const { restart } = yield* EngineUnderTest
      const { machines, machine, pid } = yield* startedMachine
      const detached = yield* machines.shell(machine, detach)
      yield* restart

      expect(yield* machines.shell(machine, stillDetached)).toBe(detached)
      expect(yield* machines.inspect(machine)).toMatchObject({ state: 'running', pid })
    })
  )

  it.effect(
    'boots with each whole GiB of memory from 1 to 8',
    () =>
      Effect.gen(function* () {
        const engine = yield* Engine
        const { image } = yield* EngineUnderTest

        for (const gib of [1, 2, 3, 4, 5, 6, 7, 8]) {
          const { id } = yield* engine.create({
            runnerId: 'runner-1',
            work: { kind: 'other' },
            image,
            cpus: 1,
            memory: GiB.make(gib)
          })

          const booted = Effect.gen(function* () {
            yield* engine.start(id)

            const command = yield* engine.run(id, {
              command: ['awk', '/^MemTotal:/ { print $2 / 1024 / 1024 }', '/proc/meminfo']
            })

            return Number((yield* readCommandOutput(command)).output)
          })

          const total = yield* Effect.ensuring(booted, Effect.orDie(engine.remove(id)))

          // The kernel keeps some for itself.
          expect(total).toBeGreaterThan(gib * 0.9)
          expect(total).toBeLessThanOrEqual(gib)
        }
      }),
    180_000
  )

  it.effect('resumes a paused VM with its egress binding, files and processes after a restart of its server', () =>
    Effect.gen(function* () {
      const { restart } = yield* EngineUnderTest
      const { machines, machine, binding, flows } = yield* startedMachine
      const detached = yield* machines.shell(machine, detach)
      yield* machines.pause(machine)
      yield* restart
      const resumed = yield* machines.resume(machine, binding('b'))

      expect(yield* machines.shell(machine, stillDetached)).toBe(detached)
      expect(yield* machines.shell(machine, connect)).toBe(`${deciderAnswer}\n`)
      expect(flows).toEqual([
        {
          protocol: 'SMOLMEG2',
          token: 'b'.repeat(64),
          machine: resumed.mediationMachineId,
          parent: noParent,
          destination: '192.0.2.1:443'
        }
      ])
    })
  )
})
