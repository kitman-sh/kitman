import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import type { Socket } from 'node:net'

/** The other side stopped sending before what was awaited had come. */
export class StoppedSending extends Data.TaggedError('StoppedSending')<{}> {}

/**
 * Reads on from `start` until `read` finds something in all that came, and leaves `socket` paused. `read` must bound
 * how much it waits for.
 */
export const readUntil = <A>(socket: Socket, start: Buffer, read: (bytes: Buffer) => A | undefined) =>
  Effect.callback<{ readonly found: A; readonly bytes: Buffer }, StoppedSending>(resume => {
    let bytes = start

    const stop = () => {
      socket.pause()
      socket.off('data', onData)
      socket.off('end', onEnd)
      socket.off('close', onEnd)
    }

    const look = () => {
      const found = read(bytes)

      if (found === undefined) return
      stop()
      resume(Effect.succeed({ found, bytes }))
    }

    const onData = (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk])
      look()
    }

    const onEnd = () => {
      stop()
      resume(Effect.fail(new StoppedSending()))
    }

    socket.on('data', onData)
    socket.on('end', onEnd)
    socket.on('close', onEnd)
    socket.resume()
    look()

    return Effect.sync(stop)
  })

/** Sends `byte` as the last one, and returns once it is out. */
export const endWith = (socket: Socket, byte: number) =>
  Effect.callback<void>(resume => {
    socket.on('close', () => resume(Effect.void))
    socket.end(Buffer.from([byte]), () => resume(Effect.void))
  })

/**
 * Passes everything either side sends to the other until both have closed; one side's end is only its own. What `one`
 * sends goes `through` that first, if given.
 */
export const relay = (one: Socket, other: Socket, through?: NodeJS.ReadWriteStream) =>
  Effect.callback<void>(resume => {
    if (one.destroyed || other.destroyed) return resume(Effect.void)
    let open = 2
    through?.on('error', () => one.destroy())

    for (const [from, to, sent] of [
      [one, other, through === undefined ? one : one.pipe(through)],
      [other, one, other]
    ] as const) {
      from.on('error', () => to.destroy())
      from.on('close', failed => {
        if (failed) to.destroy()
        else to.end(() => to.destroy())
        open -= 1

        if (open === 0) resume(Effect.void)
      })
      sent.pipe(to)
    }
  })
