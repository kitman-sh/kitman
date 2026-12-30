import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { signedFor } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Schedule from 'effect/Schedule'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a real TLS server for Egress secret refusal verification
import { createServer as createSecureServer } from 'node:https'
import {
  agentStepsOn,
  agentWork,
  asksPerson,
  edits,
  keptCheckpoints,
  runsInShell,
  submitsOutput
} from './agent-steps.test-support'
import { verifyingOn } from './checks-in-vm.test-support'
import { egressAuthorities } from './egress-for-tests'
import { checkedWork } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

const deferred = Exit.succeed(expect.objectContaining({ status: 'deferred' }))

const findProcess = (pattern: string) =>
  `found=0; for f in /proc/[0-9]*/cmdline; do pid=\${f#/proc/}; pid=\${pid%/cmdline}; [ "$pid" = "$$" ] && continue; tr '\\0' ' ' <"$f" 2>/dev/null | grep -qE '${pattern}' && found=1; done; [ "$found" = 1 ]`

realEngineTests(it => {
  it.effect(
    'reuses a Run Environment across Steps, keeps installed packages, ends leftover processes except project services, pauses and resumes with Egress, and refuses the first Step reference in the second',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, environments, runnerId, hostsAuthority } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const runId = 'run-reuse-1'

        const receivedTokens: (string | undefined)[] = []

        const secretPort = yield* Effect.flatMap(
          listening(
            createSecureServer(signedFor(hostsAuthority, 'other.test'), ({ headers }, response) => {
              receivedTokens.push(headers.authorization)
              response.end('ok')
            })
          ),
          portOf
        )

        const secretHost = `other.test:${secretPort}`

        const step1 = agentWork(origin, {
          runId,
          branch: 'worked-1',
          hosts: [secretHost],
          secrets: { STEP_ONE_TOKEN: 'secret-one-value' },
          secretDestinations: {
            STEP_ONE_TOKEN: { scope: 'team', hosts: [secretHost], version: 'v1' }
          }
        })

        let env1 = ''

        const first = yield* run(step1, {
          calls: [
            runsInShell(
              [
                'mkdir -p "$HOME/.local/bin"',
                'printf "#!/bin/sh\\necho from-step-1\\n" >"$HOME/.local/bin/kitman-step1-tool" && chmod 755 "$HOME/.local/bin/kitman-step1-tool"',
                `sh -c 'sleep 600; :' leftover-from-step-1 </dev/null >/dev/null 2>&1 &`,
                `sh -c 'sleep 600; :' spoof /var/tmp/kitman-00000000-0000-0000-0000-000000000000 0 </dev/null >/dev/null 2>&1 &`,
                `sleep 0.2 && (${findProcess('[l]eftover-from-step-1')} && echo leftover-started || echo leftover-missing)`,
                `(${findProcess('[s]poof /var/tmp/kitman-00000000')} && echo spoof-started || echo spoof-missing)`,
                `curl -sS -H "Authorization: Bearer $STEP_ONE_TOKEN" https://${secretHost}/`,
                'echo step1-done'
              ].join('\n')
            ),
            submitsOutput
          ],
          before: (call, environment) => (call === 0 ? Effect.sync(() => void (env1 = environment)) : Effect.void)
        })

        expect(first.outcome).toEqual(completed)
        expect(first.toolOutputs[0]).toContain('leftover-started')
        expect(first.toolOutputs[0]).toContain('spoof-started')
        expect(first.toolOutputs[0]).toContain('ok')
        expect(receivedTokens).toEqual(['Bearer secret-one-value'])
        expect(env1).not.toBe('')

        // Pause the Run's idle Environment directly to verify real-VM pause + resume with Egress binding.
        yield* engine.pause(env1)
        expect(yield* engine.list({ runnerId, runId })).toMatchObject([{ id: env1, state: 'paused' }])

        const step2 = agentWork(origin, {
          runId,
          branch: 'worked-2',
          hosts: [secretHost],
          secrets: { STEP_TWO_TOKEN: 'secret-two-value' },
          secretDestinations: {
            STEP_TWO_TOKEN: { scope: 'team', hosts: [secretHost], version: 'v1' }
          }
        })

        let env2 = ''

        const second = yield* run(step2, {
          calls: [
            runsInShell(
              [
                '"$HOME/.local/bin/kitman-step1-tool"',
                `(${findProcess('[l]eftover-from-step-1')} && echo leftover-still-running || echo leftover-gone)`,
                `(${findProcess('[s]poof /var/tmp/kitman-00000000')} && echo spoof-still-running || echo spoof-gone)`,
                'docker info >/dev/null 2>&1 && echo docker-alive || echo docker-dead',
                `curl -sS -H "Authorization: Bearer $STEP_TWO_TOKEN" https://${secretHost}/`,
                `curl -sS -H 'Authorization: Bearer secret://team/STEP_ONE_TOKEN' https://${secretHost}/ 2>&1 || true`,
                'echo step2-done'
              ].join('\n')
            ),
            submitsOutput
          ],
          before: (call, environment) => (call === 0 ? Effect.sync(() => void (env2 = environment)) : Effect.void)
        })

        expect(second.outcome).toEqual(completed)
        expect(env2).toBe(env1)
        expect(second.toolOutputs[0]).toContain('from-step-1')
        expect(second.toolOutputs[0]).toContain('leftover-gone')
        expect(second.toolOutputs[0]).toContain('spoof-gone')
        expect(second.toolOutputs[0]).toContain('docker-alive')
        expect(second.toolOutputs[0]).toContain('The reference is unknown or revoked.')
        expect(receivedTokens).toEqual(['Bearer secret-one-value', 'Bearer secret-two-value'])
        // Verify Step 2's Work Unit label was assigned via Engine.assign.
        expect(yield* engine.list({ runnerId, runId })).toMatchObject([
          { id: env1, state: 'running', work: { workUnitId: step2.id } }
        ])

        // Sweeping with the Run settled deletes the Environment.
        yield* environments.sweep(
          () => Effect.succeed([]),
          () => Effect.succeed([runId])
        )
        expect(yield* engine.list({ runnerId, runId })).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'gives a concurrent Step of the same Run a fresh Environment with the Run checkout and without the first Step programs, deleted when it ends',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, runnerId } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: { 'feature.txt': 'from-run\n' } })
        const runId = 'run-concurrent-1'
        const firstReady = yield* Deferred.make<void>()
        const releaseFirst = yield* Deferred.make<void>()
        let env1 = ''
        let env2 = ''

        const step1 = yield* Effect.forkChild(
          run(agentWork(origin, { runId, branch: 'worked-c1' }), {
            calls: [
              runsInShell(
                'mkdir -p "$HOME/.local/bin" && printf "#!/bin/sh\\necho step1-only\\n" >"$HOME/.local/bin/kitman-c1-tool" && chmod 755 "$HOME/.local/bin/kitman-c1-tool" && echo installed'
              ),
              runsInShell('echo waiting'),
              submitsOutput
            ],
            before: (call, environment) => {
              if (call === 0) return Effect.sync(() => void (env1 = environment))

              if (call === 1)
                return Effect.andThen(
                  Deferred.succeed(firstReady, undefined),
                  Deferred.await(releaseFirst).pipe(Effect.timeout('5 minutes'), Effect.ignore)
                )

              return Effect.void
            }
          })
        )

        yield* Deferred.await(firstReady)

        const second = yield* run(agentWork(origin, { runId, branch: 'worked-c2' }), {
          calls: [
            runsInShell(
              'cat feature.txt; [ -x "$HOME/.local/bin/kitman-c1-tool" ] && echo has-step1-tool || echo no-step1-tool'
            ),
            submitsOutput
          ],
          before: (call, environment) => (call === 0 ? Effect.sync(() => void (env2 = environment)) : Effect.void)
        }).pipe(Effect.ensuring(Deferred.succeed(releaseFirst, undefined)))

        expect(second.outcome).toEqual(completed)
        expect(env2).not.toBe('')
        expect(env2).not.toBe(env1)
        expect(second.toolOutputs[0]).toContain('from-run')
        expect(second.toolOutputs[0]).toContain('no-step1-tool')

        // Second Step's fresh Environment was deleted when it ended; first Step's stays running.
        expect(yield* engine.list({ runnerId, runId })).toMatchObject([{ id: env1, state: 'running' }])

        yield* Deferred.succeed(releaseFirst, undefined)
        const first = yield* Fiber.join(step1)
        expect(first.outcome).toEqual(completed)
        expect(first.toolOutputs[0]).toContain('installed')
        expect(yield* engine.list({ runnerId, runId })).toMatchObject([{ id: env1, state: 'running' }])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'keeps a file an agent put outside the checkout out of a Verification Environment',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, environments, image, runnerId, files, egressFiles } = yield* agentStepsOn

        const { verify } = yield* verifyingOn(engine, {
          files,
          image,
          runnerId,
          environments,
          authorityDirectory: egressAuthorities(egressFiles.directory)
        })

        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const runId = 'run-verify-1'
        let agentEnv = ''

        const agent = yield* run(agentWork(origin, { runId }), {
          calls: [runsInShell('echo secret-outside >/home/kitman/outside-checkout.txt; echo done'), submitsOutput],
          before: (call, environment) => (call === 0 ? Effect.sync(() => void (agentEnv = environment)) : Effect.void)
        })

        expect(agent.outcome).toEqual(completed)
        expect(agentEnv).not.toBe('')
        expect(yield* engine.list({ runnerId, runId })).toMatchObject([{ id: agentEnv, state: 'running' }])

        const verification = {
          ...checkedWork(origin, [
            {
              name: 'isolated',
              command: '[ -e /home/kitman/outside-checkout.txt ] && echo PRESENT || echo MISSING'
            }
          ]),
          runId
        }

        const verified = yield* verify(verification, {
          resolveChecks: () =>
            Effect.succeed({
              checks: [
                {
                  name: 'isolated',
                  command: '[ -e /home/kitman/outside-checkout.txt ] && echo PRESENT || echo MISSING'
                }
              ]
            })
        })

        expect(verified.status).toBe('completed')
        expect(verified.evidence?.head.checks[0]?.outputTail).toContain('MISSING')
        expect(yield* engine.list({ runnerId, runId })).toMatchObject([{ id: agentEnv, state: 'running' }])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'starts the next Step from its checkpoint after its paused Environment is deleted',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, runnerId } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const work = agentWork(origin, { runId: 'run-cp-1' })
        const { checkpoints, last } = keptCheckpoints()

        const parked = yield* run(work, {
          checkpoints,
          calls: [...edits('feature.txt', 'new', 'edited'), runsInShell('echo before-park'), asksPerson]
        })

        expect(parked.outcome).toEqual(deferred)
        const [paused] = yield* engine.list({ runnerId, runId: work.runId })
        expect(paused).toMatchObject({ state: 'paused', work: { workUnitId: work.id } })

        // Wait briefly for the checkpoint saved before parking to be visible.
        yield* Effect.sync(() => last()?.revision !== undefined).pipe(
          Effect.repeat({ until: Boolean, schedule: Schedule.spaced('200 millis') }),
          Effect.timeout('10 seconds')
        )
        expect(last()?.revision).toBeDefined()

        // Delete the Run's paused Environment.
        yield* engine.remove(paused?.id ?? '')
        expect(yield* engine.list({ runnerId, runId: work.runId })).toEqual([])

        // The next Step starts from the checkpoint in a fresh Environment.
        const resumed = yield* run(
          { ...work, resumeNotes: ['Carry on from checkpoint.'] },
          {
            checkpoints,
            calls: [runsInShell('cat feature.txt'), submitsOutput]
          }
        )

        expect(resumed.outcome).toEqual(completed)
        expect(resumed.toolOutputs[0]).toContain('edited')
        expect(resumed.entries).toContainEqual({ kind: 'lifecycle', state: 'resumed' })
        const [nextEnv] = yield* engine.list({ runnerId, runId: work.runId })
        expect(nextEnv?.id).not.toBe(paused?.id)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
