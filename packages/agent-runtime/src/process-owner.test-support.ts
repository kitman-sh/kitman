import * as Effect from 'effect/Effect'
import { runCommand } from './command'

/** One word of a command in a systemd unit. */
const quoted = (word: string) => `"${word.replace(/["\\]/gu, String.raw`\$&`)}"`

/**
 * Has systemd run `cleanup`, one command after the other whether or not each succeeds, when the scope closes or this
 * process ends, however it ends. The user unit `owner` waits for that.
 */
export const cleanedUpAfterThisProcess = (
  owner: string,
  cleanup: readonly (readonly [program: string, ...args: string[]])[],
  env: Readonly<Record<string, string>> = {}
) =>
  Effect.acquireRelease(
    runCommand('systemd-run', [
      '--user',
      '--quiet',
      '--collect',
      `--unit=${owner}`,
      // A machine may set a shorter default, after which systemd skips the rest of the cleanup.
      '--property=TimeoutStopSec=30',
      ...Object.entries(env).map(([name, value]) => `--setenv=${name}=${value}`),
      // Without the colon, a `$` means something else once systemd has reloaded the owner.
      ...cleanup.map(command => `--property=ExecStopPost=:-${command.map(quoted).join(' ')}`),
      '--',
      '/usr/bin/tail',
      `--pid=${process.pid}`,
      '--follow',
      '/dev/null'
    ]),
    () => Effect.ignore(runCommand('systemctl', ['--user', 'stop', owner]))
  )
