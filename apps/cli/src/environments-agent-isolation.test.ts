import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a server of the machine's own
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { agentStepsOn, agentWork, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

/** Prints which of the files, variables and command lines of an Environment hold `text`, which this never does itself. */
const holding = (text: string) => `export LC_ALL=C
part='${text.slice(0, 5)}''${text.slice(5)}'
grep -rlsF --exclude-dir=proc --exclude-dir=sys --devices=skip -e "$part" / | sed 's/^/file /'
grep -la -e '[${text.slice(0, 1)}]${text.slice(1)}' /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null |
  sed 's|/proc/[0-9]*/|process |' | sort -u`

realEngineTests(it => {
  it.effect(
    "leaves the Step credential's value in no file, variable or command line of the Environment",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, machines } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const found = { value: 'never looked', reference: '' }
        let secretPart = ''

        const { outcome, outputs, stepCredential } = yield* run(agentWork(origin), {
          calls: [runsInShell('env'), submitsOutput],
          before: (call, environment, credential) =>
            call === 0
              ? Effect.void
              : Effect.gen(function* () {
                  secretPart = credential.split('.').at(-1) ?? ''
                  found.value = yield* machines.shell(environment, holding(secretPart), '0')
                  found.reference = yield* machines.shell(environment, holding('kitmanref'), '0')
                }).pipe(Effect.orDie)
        })

        expect(outcome).toEqual(completed)
        // Kitman took it, so the Environment sent what stands for it.
        expect(outputs).toHaveLength(1)
        expect(stepCredential).toContain(secretPart)
        expect(secretPart).toHaveLength(43)
        expect(found.value).toBe('')
        expect(found.reference).toMatch(/^file .*\n(?:.*\n)*process environ$/mu)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "gives the Step neither the machine's home directory nor the Runner's sockets",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, directory, files, egressFiles } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })

        const port = yield* Effect.flatMap(
          listening(createServer((_request, response) => response.end('reached the machine'))),
          portOf
        )

        const paths = [homedir(), directory, files.socket, files.directory, egressFiles.socket]

        const { outcome, toolOutputs } = yield* run(agentWork(origin), {
          calls: [
            runsInShell(
              [
                ...paths.map(path => `[ -e '${path}' ] && echo 'has ${path}'`),
                // Its own loopback, and what Egress takes a request for the machine's as.
                `curl -s --max-time 5 --noproxy '*' http://127.0.0.1:${port}`,
                `curl -s --max-time 5 http://localhost:${port}`,
                `ip route | awk '/default/ { print $3 }' | while read -r gateway; do curl -s --max-time 5 "http://$gateway:${port}"; done`,
                'echo looked'
              ].join('\n')
            ),
            submitsOutput
          ]
        })

        expect(outcome).toEqual(completed)
        expect(toolOutputs[0]).toBe('"looked"')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
