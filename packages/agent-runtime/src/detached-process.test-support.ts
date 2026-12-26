// oxlint-disable-next-line effecttsgo/node-builtin-import -- a test helper reads one process's state at once
import { readFileSync } from 'node:fs'
import * as Effect from 'effect/Effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A script that starts `sleep 300` in a session of its own, prints its pid and exits. `/bin/sleep`, as a version
 * manager's shim on PATH execs again and a process mid-exec shows no environment to find it by.
 */
export const startsDetachedSleep =
  "const c = require('node:child_process').spawn('/bin/sleep', ['300'], { detached: true, stdio: 'ignore' }); c.unref(); console.log(c.pid)"

/** Starts `sleep 300` in a session of its own from a process that exits at once, as an agent's tool might; its pid. */
export const startDetachedGrandchild = (env: Readonly<Record<string, string>>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner =>
    spawner.string(ChildProcess.make(process.execPath, ['-e', startsDetachedSleep], { env, extendEnv: true }))
  ).pipe(Effect.map(pid => Number(pid.trim())))

/** Whether `pid` still runs. As in the product, a zombie does not: a killed process stays one until its parent reaps it. */
export const processAlive = (pid: number) => {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }

  if (process.platform !== 'linux') return true

  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')

    // The state follows the command, which is in parentheses and may hold any character.
    return !['Z', 'X'].includes(stat.charAt(stat.lastIndexOf(')') + 2))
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
