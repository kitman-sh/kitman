import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A script that starts `sleep 300` in a session of its own, prints its pid and exits. `sleep` is named by path: a
 * version manager's shim execs again, and a process mid-exec shows no environment.
 */
export const startsDetachedSleep =
  "const c = require('node:child_process').spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid)"

/** Starts `sleep 300` in a session of its own from a process that exits at once, as an agent's tool might; its pid. */
export const startDetachedGrandchild = (env: Readonly<Record<string, string>>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.string(ChildProcess.make(process.execPath, ['-e', startsDetachedSleep], { env, extendEnv: true }))
  ).pipe(Effect.map(pid => Number(pid.trim())))

export const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

export const stopProcess = (pid: number) => {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}
