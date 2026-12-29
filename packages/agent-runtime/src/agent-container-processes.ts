import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import { agentContainerName, ContainerError, type ContainerRunner } from './docker-sandbox'
import { procStartedAt, stepAttemptVariable, type StartedProcess } from './step-processes'

/**
 * Prints the uptime, `stat` and command, tab-separated, of each process that carries an attempt's marker, with only what
 * a minimal image's shell has.
 */
const listMarkedProcesses = String.raw`exec 2>/dev/null
cd /proc && read -r uptime idle <uptime || exit 1
for pid in [0-9]*; do
  tr '\000' '\n' <"$pid/environ" | grep -q '^${stepAttemptVariable}=' || continue
  stat=$(tr '\t\n' '  ' <"$pid/stat") || continue
  command=$(head -c 1000 "$pid/cmdline" | tr '\000\t\n' '   ')
  printf '%s\t%s\t%s\n' "$uptime" "$stat" "$command"
done
exit 0`

const startedProcesses = (output: string, now: number) =>
  output.split('\n').flatMap((line): readonly StartedProcess[] => {
    const [uptime, stat, command] = line.split('\t')

    if (stat === undefined || command === undefined) return []
    const startedAt = procStartedAt(stat, Number(uptime), now)

    return startedAt === undefined ? [] : [{ command: command.trim(), startedAt }]
  })

/** What the agent of a StepAttempt in the docker sandbox runs, asked of its container; none when that fails. */
export const agentContainerProcesses = (containers: Pick<ContainerRunner, 'exec'>, attemptId: string) =>
  containers
    .exec({
      container: agentContainerName(attemptId),
      workdir: '/',
      env: {},
      command: ['sh', '-c', listMarkedProcesses],
      timeout: '30 seconds'
    })
    .pipe(
      Effect.filterOrFail(
        ({ exitCode }) => exitCode === 0,
        ({ exitCode, output }) => new ContainerError({ message: `exit code ${exitCode}: ${output.slice(-500)}` })
      ),
      Effect.flatMap(({ output }) => Effect.map(Clock.currentTimeMillis, now => startedProcesses(output, now))),
      Effect.catch(error => Effect.as(Effect.logWarning('step_container_processes_unread', error.message), []))
    )
