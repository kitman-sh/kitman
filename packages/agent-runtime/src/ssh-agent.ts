import { connect } from 'node:net'
import type { RunnerProblemReport, SshAgentState } from '@kitman/core'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'

/** SSH_AGENTC_REQUEST_IDENTITIES, framed by its length. */
const listKeys = Uint8Array.from([0, 0, 0, 1, 11])

const identitiesAnswer = 12

/** The length, the answer's type and the number of keys. */
const answerHeadBytes = 9

const stateOfAnswer = (head: Buffer): SshAgentState =>
  head.readUInt8(4) !== identitiesAnswer ? 'unreachable' : head.readUInt32BE(5) === 0 ? 'empty' : 'ready'

/** Asks the SSH agent at `socketPath`, what `SSH_AUTH_SOCK` names, whether it holds a key. */
export const readSshAgent = (
  socketPath: string | undefined,
  timeout: Duration.Input = '5 seconds'
): Effect.Effect<SshAgentState> => {
  if (socketPath === undefined || socketPath === '') return Effect.succeed('not_set')

  return Effect.callback<SshAgentState>(resume => {
    const socket = connect(socketPath)
    let received = Buffer.alloc(0)

    socket.on('connect', () => socket.write(listKeys))
    socket.on('error', () => resume(Effect.succeed('unreachable')))
    // A refusal is shorter than the head of a list of keys, so it ends here or at the timeout.
    socket.on('close', () => resume(Effect.succeed('unreachable')))
    socket.on('data', (data: Buffer) => {
      received = Buffer.concat([received, data])

      if (received.length < answerHeadBytes) return
      resume(Effect.succeed(stateOfAnswer(received)))
      socket.destroy()
    })

    return Effect.sync(() => socket.destroy())
  }).pipe(Effect.timeoutOption(timeout), Effect.map(Option.getOrElse((): SshAgentState => 'unreachable')))
}

/** What a person must fix about the Runner's SSH agent; nothing for a Runner that names none. */
export const sshAgentProblem = (state: SshAgentState | undefined): RunnerProblemReport | undefined => {
  switch (state) {
    case undefined:
    case 'not_set':
    case 'ready':
      return undefined
    case 'empty':
      return {
        code: 'ssh_agent_unusable',
        message:
          'The SSH agent SSH_AUTH_SOCK names on this machine holds no keys, so whatever this Runner does over SSH, such as a clone in a deploy, is refused.',
        fix: 'Load a key into that agent with `ssh-add`, or unlock it with `ssh-add -X` if it is locked. The Runner notices within a minute, without a restart.'
      }
    case 'unreachable':
      return {
        code: 'ssh_agent_unusable',
        message:
          'The SSH agent SSH_AUTH_SOCK names on this machine does not answer, so whatever this Runner does over SSH, such as a clone in a deploy, is refused.',
        fix: 'Start an SSH agent that holds a key at that socket, or restart the Runner with SSH_AUTH_SOCK naming one that runs.'
      }
  }
}
