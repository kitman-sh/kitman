import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import { realEngineTests } from './environments.test-support'
import { planted, reference, sending, token, verificationsWithSecrets } from './secret-hosts.test-support'

const otherReference = 'secret://team/OTHER_TOKEN'

realEngineTests(it => {
  it.effect(
    "sends a Secret's value to its own host alone, leaves another host its own certificate, and holds a reference",
    () =>
      Effect.gen(function* () {
        const { held, otherHost, received, secretHost, verified } = yield* verificationsWithSecrets

        const checks = yield* verified(
          [
            {
              name: 'sends',
              secrets: ['API_TOKEN'],
              command: [
                'printenv API_TOKEN',
                'echo "$API_TOKEN" >"$HOME/token"',
                sending(secretHost, '$API_TOKEN')
              ].join(' && ')
            },
            {
              name: 'other',
              secrets: ['API_TOKEN'],
              command: `${sending(otherHost, '$API_TOKEN')} --insecure --write-out '%{certs}' | grep -E '^(Issuer|other)'`
            }
          ],
          token
        )

        expect(checks).toMatchObject([
          {
            status: 'passed',
            outputTail: `${reference}\nsecret.test answers\n`
          },
          {
            status: 'passed',
            outputTail: expect.stringMatching(/^other\.test answers\nIssuer:.*Authority of the hosts/u)
          }
        ])
        expect([...received]).toEqual([`secret.test Bearer ${planted}`, `other.test Bearer ${reference}`])
        expect(held).toEqual([{ value: false, reference: true }])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    'refuses a reference copied from an Environment that runs beside it',
    () =>
      Effect.gen(function* () {
        const { holding, received, refusals, release, secretHost, verified } = yield* verificationsWithSecrets

        const beside = yield* Effect.forkChild(
          verified(
            [{ name: 'holds', secrets: ['API_TOKEN'], command: sending(secretHost, '$API_TOKEN', '/held') }],
            token
          )
        )

        yield* holding

        const checks = yield* verified(
          [{ name: 'copies', secrets: ['OTHER_TOKEN'], command: sending(secretHost, reference) }],
          { name: 'OTHER_TOKEN', value: 'its own value' }
        )

        yield* release

        expect(checks).toMatchObject([
          { status: 'failed', outputTail: expect.stringMatching(/403[^]*secret_refused: secret:\/\/team\/API_TOKEN /u) }
        ])
        expect(refusals).toMatchObject([{ reference, reason: 'secret_refused' }])
        expect(refusals[0]?.reference).not.toBe(otherReference)
        expect(yield* Fiber.join(beside)).toMatchObject([{ status: 'passed', outputTail: 'released\n' }])
        expect([...received]).toEqual([`secret.test Bearer ${planted}`])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )

  it.effect(
    'refuses the next request once the Secret is replaced',
    () =>
      Effect.gen(function* () {
        const { received, secretHost, verified } = yield* verificationsWithSecrets
        const send = sending(secretHost, '$API_TOKEN')

        const checks = yield* verified(
          [
            {
              name: 'sends',
              secrets: ['API_TOKEN'],
              command: `${send}; i=0; while ${send} --output /dev/null; do i=$((i + 1)); [ $i -lt 100 ] || exit 9; sleep 0.2; done; exit 7`
            }
          ],
          token,
          {
            revokedSecrets: () => Effect.sync(() => (received.size === 0 ? [] : ['API_TOKEN'])),
            revocationEvery: '500 millis'
          }
        )

        expect(checks).toMatchObject([
          {
            exitCode: 7,
            outputTail: expect.stringMatching(/^secret\.test answers\n[^]*403[^]*The reference is unknown or revoked/u)
          }
        ])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
