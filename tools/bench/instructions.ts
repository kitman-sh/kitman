import { dlopen, FFIType, ptr } from 'bun:ffi'

const libc = dlopen('libc.so.6', {
  syscall: {
    args: [FFIType.i64, FFIType.ptr, FFIType.i32, FFIType.i32, FFIType.i32, FFIType.u64],
    returns: FFIType.i64
  },
  read: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
  close: { args: [FFIType.i32], returns: FFIType.i32 }
}).symbols

const perfEventOpen = process.arch === 'arm64' ? 241 : 298

const openCounter = () => {
  const attr = new Uint8Array(64)
  const view = new DataView(attr.buffer)

  view.setUint32(4, attr.byteLength, true)
  view.setBigUint64(8, 1n, true) // PERF_TYPE_HARDWARE (0), PERF_COUNT_HW_INSTRUCTIONS
  view.setBigUint64(40, (1n << 1n) | (1n << 5n) | (1n << 6n), true) // inherit, exclude_kernel, exclude_hv

  // The calling thread's counter; inherit adds every process spawned after it, as each exits.
  const fd = Number(libc.syscall(perfEventOpen, ptr(attr), 0, -1, -1, 0n))

  if (fd < 0) throw new Error('perf_event_open failed: needs hardware counters and kernel.perf_event_paranoid <= 2')

  return fd
}

/**
 * User-space instructions retired by the processes `work` spawns and awaits: unlike wall or CPU time, it barely moves
 * with the host's load.
 */
export const countInstructions = async <A>(work: () => Promise<A>) => {
  const fd = openCounter()

  try {
    const result = await work()
    const count = new BigUint64Array(1)

    if (libc.read(fd, ptr(count), 8n) !== 8n) throw new Error('reading the instruction counter failed')

    return { instructions: Number(count[0]), result }
  } finally {
    libc.close(fd)
  }
}
