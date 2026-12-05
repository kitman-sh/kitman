import type { RunnerPriority, RunnerProblemReport } from '@kitman/core'
import * as Effect from 'effect/Effect'
import type { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'

/** `systemd-escape`: a `-` in a unit name nests a slice in its prefix's, so it and any byte outside [A-Za-z0-9:_.] become `\xNN`. */
const systemdEscape = (text: string) =>
  [...new TextEncoder().encode(text)]
    .map((byte, index) => {
      const char = String.fromCharCode(byte)

      return /[A-Za-z0-9:_]/u.test(char) || (char === '.' && index > 0)
        ? char
        : `\\x${byte.toString(16).padStart(2, '0')}`
    })
    .join('')

/** The name people read for Runner `runnerId`'s slice, as its service is `kitman-runner-<id>.service`. */
export const runnerSliceTitle = (runnerId: string) => `kitman-runner-${runnerId}`

/** The slice that holds Runner `runnerId`'s service, Verifications and Step scopes, beside the user's `app.slice`. */
export const runnerSliceName = (runnerId: string) => `${systemdEscape(runnerSliceTitle(runnerId))}.slice`

/**
 * Where this Runner process runs, from its `/proc/self/cgroup`: in its slice, as its service outside it, or outside
 * its service, as from a terminal. None without a cgroup v2 path.
 */
export const runnerSlicePlacement = (procCgroup: string | undefined, runnerId: string) => {
  const path = procCgroup
    ?.split('\n')
    .find(line => line.startsWith('0::/'))
    ?.slice('0::/'.length)

  if (path === undefined) return undefined
  const parts = path.split('/')

  if (parts.at(-1) !== `kitman-runner-${runnerId}.service`) return 'outside_service' as const

  return parts.at(-2) === runnerSliceName(runnerId) ? ('in_slice' as const) : ('service_outside_slice' as const)
}

export type RunnerSlicePlacement = ReturnType<typeof runnerSlicePlacement>

/** The Runner Problem for a Runner whose service was installed before it had a slice. */
export const runnerServiceOutsideSlice = (runnerId: string): RunnerProblemReport => ({
  code: 'service_outside_slice',
  message: `The Runner's service runs outside its slice ${runnerSliceTitle(runnerId)}, so its Priority and any limit set on that slice miss the Runner's own process and its Verifications.`,
  fix: `On the Runner's machine, run \`kitman runner install --runner ${runnerId}\`, which moves its service into its slice, keeping the rest of it, and restarts it.`
})

/** The Priority a Runner runs at, none when it cannot tell, and why it is not the one its settings say. */
export type AppliedPriority = { readonly priority?: RunnerPriority; readonly notApplied?: string }

/**
 * Gives Runner `runnerId`'s slice the CPU weight of `priority`: `idle` for background, systemd's default for normal.
 * `--runtime` leaves Kitman's setting the one a reboot keeps. The slice holds every Step scope, so it covers the
 * Steps already running. `scoped`: this machine has a systemd user manager. `inEffect`: the Priority it last applied,
 * which its slice keeps when systemctl fails.
 */
export const applyRunnerPriority = (
  runnerId: string,
  priority: RunnerPriority,
  options: { readonly scoped: boolean; readonly platform?: NodeJS.Platform; readonly inEffect?: RunnerPriority }
): Effect.Effect<AppliedPriority, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const platform = options.platform ?? process.platform

  if (platform !== 'linux')
    return Effect.succeed({
      priority: 'normal',
      notApplied: `Priority applies only on Linux with a systemd user manager, and this Runner runs on ${platform}`
    })

  if (!options.scoped)
    return Effect.succeed({
      priority: 'normal',
      notApplied:
        'its machine has no systemd user manager it can reach (`systemd-run --user --scope true` fails), such as without `loginctl enable-linger`'
    })

  return runCommand(
    'systemctl',
    [
      '--user',
      'set-property',
      '--runtime',
      runnerSliceName(runnerId),
      `CPUWeight=${priority === 'background' ? 'idle' : ''}`
    ],
    { timeout: '30 seconds' }
  ).pipe(
    Effect.as<AppliedPriority>({ priority }),
    Effect.catch(error =>
      Effect.succeed<AppliedPriority>({
        ...(options.inEffect === undefined ? undefined : { priority: options.inEffect }),
        notApplied: `\`systemctl --user set-property\` on its slice failed: ${error.message}`.slice(0, 500)
      })
    )
  )
}
