import { describe, expect, it } from '@effect/vitest'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { clientHello, engineConnection } from '@kitman/agent-runtime/egress/fake-engine.test-support'
import { VmId } from '@kitman/agent-runtime/egress/policy'
import { freePort } from '@kitman/agent-runtime/half-close.test-support'
import { certificateId, runnerAuthority } from '@kitman/agent-runtime/runner-authority'
import { unixSocketsAllowed } from '@kitman/agent-runtime/unix-sockets.test-support'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
import { runEffect } from './commands'
import { cliTest, exists, failureMessage, logged, loggedLines, readText } from './test-support'

const vm = VmId.make('ab'.repeat(16))

describe('kitman egress serve', () => {
  it.live('decides by the policies its Runner gives it, and prints each refusal as one line', ctx =>
    cliTest(home =>
      Effect.gen(function* () {
        if (!unixSocketsAllowed) return ctx.skip()
        const directory = `${home}/.kitman/runner/data/egress/runner-1`
        const port = yield* freePort

        const serving = yield* Effect.forkChild(
          runEffect(['egress', 'serve', '--runner', 'runner-1', '--port', String(port)])
        )

        yield* logged.pipe(
          Effect.repeat({
            until: text => text.includes('Egress decides on'),
            schedule: Schedule.spaced('10 millis')
          }),
          Effect.timeout('10 seconds')
        )

        yield* egressControl(`${directory}/control.sock`).setPolicy(vm, {
          allowed: ['listed.example'],
          blocked: [],
          work: { kind: 'other' }
        })

        const answered = yield* engineConnection(port, {
          token: (yield* readText(`${directory}/token`)).trim(),
          vm,
          to: { address: '203.0.113.7', port: 443 },
          firstBytes: 'GET / HTTP/1.1\r\nHost: unlisted.example\r\n\r\n'
        })

        expect(answered.read).toContain('Kitman-Blocked-Host: unlisted.example')
        expect((yield* loggedLines).at(-1)).toBe(
          `{"event":"egress_refused","vm":"${vm}","host":"unlisted.example","port":443,"reason":"not_allowed"}`
        )

        // It has the authorities its Runner keeps beside its own directory, to swap references with.
        const { certificate } = yield* runnerAuthority(`${home}/.kitman/runner/data/authorities/runner-1`)

        yield* egressControl(`${directory}/control.sock`).setPolicy(vm, {
          allowed: ['8.8.8.8'],
          blocked: [],
          work: { kind: 'other' },
          secrets: { 'secret://team/TOKEN': { value: 'planted', hosts: ['8.8.8.8'] } },
          trusts: certificateId(certificate)
        })

        const swapping = yield* engineConnection(port, {
          token: (yield* readText(`${directory}/token`)).trim(),
          vm,
          to: { address: '203.0.113.7', port: 443 },
          // Its handshake goes no further, so nothing is sent on.
          firstBytes: clientHello('8.8.8.8')
        })

        expect(swapping.answer).toBe('redirect')

        yield* Fiber.interrupt(serving)
        expect(yield* exists(`${directory}/policies/${vm}.json`)).toBe(true)
      })
    )
  )

  it.live('needs a Runner and a port', () =>
    cliTest(() =>
      Effect.gen(function* () {
        for (const [args, message] of [
          [['serve', '--port', '4000'], 'egress serve requires --runner <runner-id>'],
          [['serve', '--runner', '../other', '--port', '4000'], 'egress serve requires --runner <runner-id>'],
          [['serve', '--runner', 'runner-1'], 'egress serve requires --port <port>'],
          [['serve', '--runner', 'runner-1', '--port', '70000'], '--port takes a port from 1 to 65535'],
          [['stop'], 'Unknown command: egress stop']
        ] as const)
          expect(yield* failureMessage(runEffect(['egress', ...args]))).toBe(message)
      })
    )
  )
})
