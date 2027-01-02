import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Queue from 'effect/Queue'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { environmentRoot, environmentShell } from '../environment-shell'
import { Engine, GiB } from './engine'
import { kitmanTestImage } from '../check-engine.test-support'
import { makeInMemoryEngine } from './in-memory-engine.test-support'
import { type EndedForMemory, memoryWatch } from './memory-watch'

/** `sleep`, by a name that no other process of this machine has. */
const sleeper = 'kitman-sleeper'

const killed = (at: number, pid: number, name: string) =>
  `[${at}.000000] Out of memory: Killed process ${pid} (${name}) total-vm:4194304kB, anon-rss:2097152kB, file-rss:0kB\n`

/** An Environment whose commands run on this machine, with a kernel's log of its own. */
const machine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-kernel-' })
  const log = `${directory}/log`
  yield* fs.writeFileString(log, '')
  yield* fs.symlink('/bin/sleep', `${directory}/${sleeper}`)
  yield* fs.writeFileString(`${directory}/dmesg`, `#!/bin/sh\nexec cat "${log}"\n`, { mode: 0o755 })

  const memory = makeInMemoryEngine({
    run: ({ command, print }) =>
      Effect.gen(function* () {
        const [program = '', ...args] = command.map(word => word.replace(environmentRoot, () => directory))

        const handle = yield* spawner.spawn(
          ChildProcess.make(program, args, {
            stdin: 'ignore',
            extendEnv: false,
            env: { PATH: `${directory}:/usr/bin:/bin` }
          })
        )

        yield* Stream.runForEach(Stream.decodeText(handle.all), print)

        return { exitCode: Number(yield* handle.exitCode) }
      }).pipe(Effect.scoped, Effect.orDie)
  })

  const engine = Context.get(yield* Layer.build(memory.layer), Engine)

  const { id } = yield* engine.create({
    runnerId: 'runner-1',
    work: { kind: 'agent', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
    image: kitmanTestImage,
    cpus: 1,
    memory: GiB.make(2)
  })

  yield* engine.start(id)

  return {
    environment: id,
    shell: environmentShell(engine),
    logs: (text: string) => fs.writeFileString(log, text, { flag: 'a' }),
    sleeping: (seconds: string) =>
      spawner.spawn(ChildProcess.make(`${directory}/${sleeper}`, [seconds], { stdin: 'ignore' }))
  }
})

describe.skipIf(process.platform !== 'linux')('what the kernel of an Environment ended for memory', () => {
  it.live('is named by its command line, once each, without what it ended before', () =>
    Effect.gen(function* () {
      const { environment, shell, logs, sleeping } = yield* machine
      yield* logs(killed(1, 11, 'before'))
      const watch = yield* memoryWatch(shell, environment)
      const seen = yield* Queue.unbounded<EndedForMemory>()
      yield* Effect.forkScoped(watch.follow(ended => Effect.asVoid(Queue.offer(seen, ended))))
      expect(yield* watch.ended).toEqual([])

      const kept = yield* sleeping('986')
      const { pid, kill } = yield* sleeping('987')
      yield* Effect.sleep('2500 millis')
      yield* kill()
      yield* logs(killed(2, 1_000_000 + pid, sleeper))
      expect(yield* Queue.take(seen)).toEqual({
        line: expect.any(String),
        pid: Number(pid),
        name: sleeper,
        command: expect.stringMatching(/kitman-sleeper 987$/u)
      })
      expect(yield* kept.isRunning).toBe(true)

      yield* logs(`[3.0] Memory cgroup out of memory: Killed process 12 (contained) total-vm:1kB\n`)
      yield* logs(killed(4, 12, 'too brief (1)'))
      expect(yield* Queue.take(seen)).toMatchObject({ pid: undefined, command: 'too brief (1)' })
      expect((yield* watch.ended).map(({ name }) => name)).toEqual([sleeper, 'too brief (1)'])
      expect(yield* Queue.size(seen)).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
