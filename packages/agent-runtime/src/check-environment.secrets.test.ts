import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import type { RepositoryCheck, SecretDestination } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { engineRunningHere, inVm, verifying } from './check-engine.test-support'
import { none, type Options } from './check-environment.test-support'
import { makeCheckEnvironments } from './check-environments'
import { checkedOrigin, checkedWork, declaringCommands } from './checked-origin.test-support'

const reference = 'secret://team/API_TOKEN'

const planted = 'kitman-planted-value-7c1d'

const hosts = ['api.example.test']

const says = (name: string, command: string, secrets: readonly string[] = ['API_TOKEN']) => ({ name, command, secrets })

const holding = (
  checks: readonly RepositoryCheck[],
  destination: Pick<SecretDestination, 'hosts' | 'version'> = { hosts, version: 'v1' },
  value = planted
): Options => ({
  resolveChecks: () =>
    Effect.succeed({
      checks,
      secretValues: { API_TOKEN: value },
      secretDestinations: { API_TOKEN: { scope: 'team', ...destination } }
    })
})

/** Waits until the check `name` runs. */
const begun = ({ memory }: Effect.Success<ReturnType<typeof engineRunningHere>>, name: string) =>
  Effect.sleep('20 millis').pipe(Effect.repeat({ while: () => !memory.ran.some(ran => ran.name === name) }))

// The scripts are written for the GNU tools of an Environment, and read Linux's /proc.
describe.skipIf(process.platform !== 'linux')('checks and commands that name Secrets, in an Environment', () => {
  it.live('hold references, which its Egress swaps only while the one that names them runs', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const ran = says('named', 'printf "%s in %s" "$API_TOKEN" "$KITMAN_CHECK_SANDBOX"')
      const other = { name: 'other', command: 'printf "%s" "${API_TOKEN-none}"' }

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine), ...holding([ran, other]) },
        checkedWork(yield* checkedOrigin(none), [])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([
        { status: 'passed', outputTail: `${reference} in vm` },
        { status: 'passed', outputTail: 'none' }
      ])
      const { secretsGiven } = here.memory
      // At the head, then at the baseline.
      expect(secretsGiven).toEqual([0, 1].flatMap(() => [{ [reference]: { value: planted, hosts } }, {}]))
      expect(encodeUnknownJsonStringSync(here.memory.ran)).not.toContain(planted)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('fail before they start, by name, for a Secret of a database', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const repository = yield* checkedOrigin({
        main: declaringCommands({ migrate: 'echo began' }),
        feature: {}
      })

      const destination = { hosts: ['db.example.test:5432'], version: 'v1' }

      const checked = yield* verifying(
        { sandbox: inVm(here.engine), ...holding([says('migrates', 'echo began')], destination) },
        checkedWork(repository, [])
      )

      expect(checked.evidence?.head.checks).toMatchObject([
        {
          name: 'migrates',
          status: 'failed',
          outputTail: expect.stringMatching(/^secret_not_in_header: The Secret API_TOKEN .*db\.example\.test:5432/u)
        }
      ])

      const commanded = yield* verifying(
        { sandbox: inVm(here.engine) },
        {
          ...checkedWork(repository, []),
          command: {
            run: 'migrate',
            secrets: ['API_TOKEN'],
            secretValues: { API_TOKEN: planted },
            secretDestinations: { API_TOKEN: { scope: 'team', ...destination } }
          }
        }
      )

      expect(commanded).toMatchObject({
        status: 'failed',
        failureSummary: expect.stringMatching(/secret_not_in_header: The Secret API_TOKEN /u)
      })
      expect(here.memory.ran.filter(({ command }) => command.includes('echo began'))).toEqual([])
      expect(here.memory.secretsGiven).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('are stopped, by name, at the first connection to its host that is not HTTP', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const refuse = here.memory.refuse('environment-1', {
        reason: 'secret_not_in_header',
        reference,
        host: 'api.example.test',
        port: 7000,
        detail: 'it is not HTTP'
      })

      const running = yield* Effect.forkChild(
        verifying(
          {
            sandbox: inVm(here.engine),
            ...holding([says('connects', 'echo began; [ ! -e feature.txt ] || sleep 60'), says('after', 'true')])
          },
          checkedWork(yield* checkedOrigin(none), [])
        )
      )

      yield* begun(here, 'connects')
      yield* Effect.sleep('100 millis')
      yield* refuse

      expect((yield* Fiber.join(running)).evidence?.head.checks).toMatchObject([
        {
          name: 'connects',
          status: 'failed',
          outputTail: expect.stringMatching(/^began\n[^]*secret_not_in_header: .* the Secret API_TOKEN /u)
        },
        { name: 'after', status: 'passed' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('say which reference Egress refused when they fail', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const running = yield* Effect.forkChild(
        verifying(
          { sandbox: inVm(here.engine), ...holding([says('fails', 'sleep 1; exit 3'), says('fails too', 'exit 4')]) },
          checkedWork(yield* checkedOrigin(none), [])
        )
      )

      yield* begun(here, 'fails')
      yield* here.memory.refuse('environment-1', {
        reason: 'secret_refused',
        reference: 'secret://team/COPIED',
        host: 'api.example.test',
        port: 443,
        detail: 'The reference is unknown or revoked.'
      })

      expect((yield* Fiber.join(running)).evidence?.head.checks).toMatchObject([
        {
          exitCode: 3,
          outputTail: expect.stringContaining('secret_refused: secret://team/COPIED to api.example.test: ')
        },
        { exitCode: 4, outputTail: '' }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('lose a Secret that is replaced while they run', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const asked: unknown[] = []

      const outcome = yield* verifying(
        {
          sandbox: inVm(here.engine),
          ...holding([says('waits', 'sleep 1')]),
          revokedSecrets: (_, held) => Effect.sync(() => (asked.push(held) === 1 ? [] : ['API_TOKEN'])),
          revocationEvery: '100 millis'
        },
        checkedWork(yield* checkedOrigin(none), [])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
      expect(asked[0]).toEqual([{ name: 'API_TOKEN', version: 'v1' }])
      expect(here.memory.secretsGiven).toEqual([
        { [reference]: { value: planted, hosts } },
        { [reference]: { hosts } },
        {},
        // At the baseline it is known from the start.
        { [reference]: { hosts } },
        {}
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('start without a Secret that was replaced since the first of them began, however short they are', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      let isReplaced = false

      const outcome = yield* verifying(
        {
          sandbox: inVm(here.engine),
          ...holding([says('first', 'true'), says('second', 'true')]),
          revokedSecrets: () =>
            Effect.sync(() => {
              const revoked = isReplaced ? ['API_TOKEN'] : []
              isReplaced = true

              return revoked
            })
        },
        checkedWork(yield* checkedOrigin(none), [])
      )

      expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }, { status: 'passed' }])
      expect(here.memory.secretsGiven.slice(0, 4)).toEqual([
        { [reference]: { value: planted, hosts } },
        {},
        { [reference]: { hosts } },
        {}
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('keep their own outcome after a connection that may have been for another host', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()

      const running = yield* Effect.forkChild(
        verifying(
          {
            sandbox: inVm(here.engine),
            ...holding([says('passes', 'sleep 3'), says('fails', 'sleep 1; exit 3')])
          },
          checkedWork(yield* checkedOrigin(none), [])
        )
      )

      for (const name of ['passes', 'fails']) {
        yield* begun(here, name)
        yield* here.memory.refuse('environment-1', {
          reason: 'secret_not_in_header',
          reference,
          port: 5432,
          detail: 'it is not HTTP'
        })
      }

      expect((yield* Fiber.join(running)).evidence?.head.checks).toMatchObject([
        { name: 'passes', status: 'passed', outputTail: '' },
        {
          name: 'fails',
          exitCode: 3,
          outputTail: expect.stringMatching(/port 5432 .* named no host.* the Secret API_TOKEN/u)
        }
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('get what the Secret is now when a later attempt takes them up', () =>
    Effect.gen(function* () {
      const here = yield* engineRunningHere()
      const environments = makeCheckEnvironments({ engine: here.engine, runnerId: 'runner-1', noteKey: 'note-key' })
      const checks = [says('waits', 'sleep 2')]
      const verification = checkedWork(yield* checkedOrigin(none), [])

      const running = yield* Effect.forkChild(
        verifying({ sandbox: inVm(here.engine, undefined, { environments }), ...holding(checks) }, verification)
      )

      yield* begun(here, 'waits')
      yield* environments.leave(verification.id)
      yield* Fiber.interrupt(running)

      const outcome = yield* verifying(
        { sandbox: inVm(here.engine), ...holding(checks, { hosts, version: 'v2' }, 'replaced') },
        verification
      )

      expect(outcome.evidence?.head.checks).toMatchObject([{ status: 'passed' }])
      // At the head, where the first attempt started it, and at the baseline.
      expect(here.memory.ran.filter(({ name }) => name === 'waits')).toHaveLength(2)
      expect(here.memory.secretsGiven.slice(0, 2)).toEqual([
        { [reference]: { value: planted, hosts } },
        { [reference]: { value: 'replaced', hosts } }
      ])
      expect(here.memory.secretsGiven.at(-1)).toEqual({})
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
