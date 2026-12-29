import type { Socket } from 'node:net'
import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { readSshAgent, sshAgentProblem } from './ssh-agent'
import { fakeSshAgent, noKeys, oneKey } from './ssh-agent.test-support'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const socketPath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem

  return `${yield* fs.makeTempDirectoryScoped()}/agent.sock`
})

const agentFailure = Uint8Array.from([0, 0, 0, 1, 5])

const answers = [
  { agent: 'an agent that holds a key', answer: (socket: Socket) => void socket.write(oneKey), state: 'ready' },
  {
    agent: 'an agent whose answer comes in pieces',
    answer: (socket: Socket) => {
      socket.write(oneKey.slice(0, 3), () => socket.write(oneKey.slice(3)))
    },
    state: 'ready'
  },
  { agent: 'an agent that holds no keys', answer: (socket: Socket) => void socket.write(noKeys), state: 'empty' },
  {
    agent: 'an agent that refuses to list its keys',
    answer: (socket: Socket) => void socket.write(agentFailure),
    state: 'unreachable'
  },
  { agent: 'a socket that hangs up', answer: (socket: Socket) => void socket.end(), state: 'unreachable' },
  { agent: 'a socket that never answers', answer: () => undefined, state: 'unreachable' }
] as const

describe.skipIf(!unixSocketsAllowed)('an SSH agent that listens', () => {
  for (const { agent, answer, state } of answers)
    it.live(`is ${state} for ${agent}`, () =>
      Effect.gen(function* () {
        const path = yield* socketPath
        yield* fakeSshAgent(path, answer)

        expect(yield* readSshAgent(path, '300 millis')).toBe(state)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
    )
})

describe('the SSH agent SSH_AUTH_SOCK names', () => {
  it.live('is unreachable where nothing listens', () =>
    Effect.gen(function* () {
      expect(yield* readSshAgent(yield* socketPath)).toBe('unreachable')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('is not set without one', () =>
    Effect.gen(function* () {
      expect(yield* readSshAgent(undefined)).toBe('not_set')
      expect(yield* readSshAgent('')).toBe('not_set')
    })
  )

  it('is a Problem only while it is set and unusable, and says how to fix it', () => {
    expect(sshAgentProblem('ready')).toBeUndefined()
    expect(sshAgentProblem('not_set')).toBeUndefined()

    expect(sshAgentProblem('empty')).toMatchObject({
      code: 'ssh_agent_unusable',
      message: expect.stringContaining('holds no keys'),
      fix: expect.stringContaining('ssh-add')
    })

    expect(sshAgentProblem('unreachable')).toMatchObject({
      code: 'ssh_agent_unusable',
      message: expect.stringContaining('does not answer'),
      fix: expect.stringContaining('SSH_AUTH_SOCK')
    })
  })
})
