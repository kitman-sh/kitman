import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as PlatformError from 'effect/PlatformError'
import { holdCommand, runShell, shellOutputTailChars } from './command'

/** More than a Unix socket's send and receive buffers hold, so a writer blocks once its reader stops. */
const pastSocketBuffer = 4 * 1024 * 1024

/**
 * Fills stderr past the socket's buffer, then ends both streams with a line. stdout's waits for stderr to be read: read
 * first, it would leave the kept end of the output, which is shorter than what the buffer still holds.
 */
const floodsStderr = `head -c ${pastSocketBuffer} /dev/zero | tr '\\0' e >&2; echo stderr drained >&2; sleep 1; echo stdout drained`

describe.concurrent('runShell', () => {
  it.effect('keeps only the end of a long output', () =>
    Effect.gen(function* () {
      const ran = yield* runShell(`head -c ${4 * shellOutputTailChars} /dev/zero | tr '\\0' x; echo; echo the end`, {
        cwd: '.',
        timeout: '1 minute'
      })

      expect(ran.exitCode).toBe(0)
      expect(ran.output).toHaveLength(shellOutputTailChars)
      expect(ran.output.endsWith('x\nthe end\n')).toBe(true)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('keeps what a command printed before it ran out of time', () =>
    Effect.gen(function* () {
      const ran = (command: string) => runShell(command, { cwd: '.', timeout: '1 second' })

      expect(yield* ran('echo one; echo two >&2; exec sleep 60')).toEqual({
        exitCode: undefined,
        output: expect.stringMatching(/^(one\ntwo|two\none)\nTimed out$/u)
      })
      expect(yield* ran('exec sleep 60')).toEqual({ exitCode: undefined, output: 'Timed out' })
      expect(yield* ran('echo; exec sleep 60')).toEqual({ exitCode: undefined, output: 'Timed out' })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live(
    'drains stderr past a socket buffer while keeping its output log stalls',
    () =>
      Effect.gen(function* () {
        const stderrByte = 'e'.charCodeAt(0)

        const ran = yield* runShell(floodsStderr, {
          cwd: '.',
          timeout: '10 seconds',
          // A log store that stops answering once the check's stderr arrives.
          onOutput: chunk => (chunk.includes(stderrByte) ? Effect.never : Effect.void)
        })

        expect(ran.exitCode).toBe(0)
        expect(ran.output).toContain('stdout drained\n')
        expect(ran.output).toContain('stderr drained\n')
      }).pipe(Effect.provide(BunServices.layer)),
    30_000
  )

  it.live('keeps reading output whose log refuses it, discarding what it cannot keep', () =>
    Effect.gen(function* () {
      const kept: Uint8Array[] = []

      const ran = yield* runShell(`echo first; ${floodsStderr}`, {
        cwd: '.',
        timeout: '10 seconds',
        onOutput: chunk =>
          kept.length === 0
            ? Effect.sync(() => kept.push(chunk))
            : Effect.fail(PlatformError.badArgument({ module: 'FileSystem', method: 'write', description: 'refused' }))
      })

      expect(ran.exitCode).toBe(0)
      expect(ran.output).toContain('stdout drained\n')
      expect(ran.output).toContain('stderr drained\n')
      expect(kept).toHaveLength(1)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('gives a slow output log every byte, however many chunks it falls behind by', () =>
    Effect.gen(function* () {
      const kept: Uint8Array[] = []

      const ran = yield* runShell('i=0; while [ $i -lt 2000 ]; do echo "line $i"; i=$((i+1)); done', {
        cwd: '.',
        timeout: '20 seconds',
        onOutput: chunk =>
          Effect.andThen(
            Effect.sleep('2 millis'),
            Effect.sync(() => kept.push(chunk))
          )
      })

      const logged = new TextDecoder().decode(Buffer.concat(kept))

      expect(ran.exitCode).toBe(0)
      expect(logged.split('\n').filter(line => line !== '')).toHaveLength(2000)
      expect(logged.endsWith('line 1999\n')).toBe(true)
    }).pipe(Effect.provide(BunServices.layer))
  )

  describe('with a stall watch', () => {
    const noCpu = () => Effect.succeed(0)

    it.live('ends a process with no output and no CPU time, saying it is an infrastructure failure', () =>
      Effect.gen(function* () {
        const ran = yield* runShell('echo started; sleep 30', {
          cwd: '.',
          timeout: '20 seconds',
          stall: { after: '500 millis', cpuTime: noCpu }
        })

        expect(ran.exitCode).toBeUndefined()
        expect('stalled' in ran && ran.stalled).toBeTruthy()
        expect(ran.output).toContain('started\n')
        expect(ran.output).toContain('infrastructure failure')
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('lets a quiet process run while it uses CPU time', () =>
      Effect.gen(function* () {
        let ticks = 0

        const ran = yield* runShell('sleep 1.5; echo done', {
          cwd: '.',
          timeout: '10 seconds',
          stall: { after: '400 millis', every: '50 millis', cpuTime: () => Effect.sync(() => (ticks += 1)) }
        })

        expect(ran).toEqual({ exitCode: 0, output: 'done\n' })
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('lets a process that keeps printing run', () =>
      Effect.gen(function* () {
        const ran = yield* runShell('for i in 1 2 3 4 5 6; do echo $i; sleep 0.25; done', {
          cwd: '.',
          timeout: '10 seconds',
          stall: { after: '750 millis', every: '50 millis', cpuTime: noCpu }
        })

        expect(ran.exitCode).toBe(0)
      }).pipe(Effect.provide(BunServices.layer))
    )

    it.live('never ends a process whose CPU time it cannot read', () =>
      Effect.gen(function* () {
        const ran = yield* runShell('sleep 1.5', {
          cwd: '.',
          timeout: '10 seconds',
          stall: { after: '300 millis', every: '50 millis', cpuTime: () => Effect.undefined }
        })

        expect(ran.exitCode).toBe(0)
      }).pipe(Effect.provide(BunServices.layer))
    )
  })
})

describe.concurrent('holdCommand', () => {
  const hold = (script: string) => holdCommand('sh', ['-c', script], { timeout: '1 second' })

  it.live('fails with what a command that ends before its first output says', () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(hold('echo no such image >&2; exit 125'))).toMatchObject({
        message: 'sh failed: exit code 125: no such image'
      })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fails when a command says nothing in time', () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(hold('exec cat'))).toMatchObject({ message: 'sh failed: timed out' })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
