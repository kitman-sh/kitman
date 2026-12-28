export const replicaHeartbeatRoute = 'POST /v1/runners/runner-1/replicas/replica-1/heartbeat'

export const idleHost = () => ({
  memory: {
    totalBytes: 64 * 1024 * 1024 * 1024,
    availableBytes: 40 * 1024 * 1024 * 1024,
    swapTotalBytes: 0,
    swapFreeBytes: 0
  },
  cpuPsi: { avg10: 0, avg60: 0, avg300: 0 }
})

/** Processes outside the Runner's slice keep all 24 cores busy, and tasks wait for the CPU. */
export const cpuContendedByOthers = () => {
  let reads = 0

  return () => {
    const ticks = 24 * 100 * 5 * reads++

    return {
      memory: {
        totalBytes: 64 * 1024 * 1024 * 1024,
        availableBytes: 40 * 1024 * 1024 * 1024,
        swapTotalBytes: 0,
        swapFreeBytes: 0
      },
      cpuPsi: { avg10: 60, avg60: 50, avg300: 20 },
      cpu: { busyTicks: ticks, totalTicks: ticks, runnerUsec: 0 }
    }
  }
}
