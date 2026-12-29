import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import { checkedWork } from './environment-checks.test-support'
import { dockerObstacle, images, realEngineTests } from './environments.test-support'
import { trustedAnswer } from './trusted-host.test-support'
import { verificationsBehindAuthority } from './runner-authority.test-support'

realEngineTests(it => {
  it.effect(
    "has the Java and curl of a project's own image, which runs as a normal user, accept a certificate of the Runner's authority",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, held, host } = yield* verificationsBehindAuthority({ snapshots: true })

        const get = `public class Get { public static void main(String[] args) throws Exception {
  System.out.println(new String(new java.net.URL(args[0]).openStream().readAllBytes()));
} }`

        const origin = yield* checkedOrigin({
          main: {
            'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({ sandbox: { image: '${images.jenkinsAgent}' } })
`,
            'Get.java': get
          },
          feature: {}
        })

        const outcome = yield* verify(checkedWork(origin, []), {
          resolveChecks: () =>
            Effect.succeed({
              checks: [
                { name: 'user', command: 'id --user --name' },
                { name: 'curl', command: `curl --fail --silent --show-error https://${host}/` },
                { name: 'java', command: `java Get.java https://${host}/` }
              ]
            })
        })

        expect(outcome.failureSummary).toBeUndefined()
        expect(outcome.evidence?.head.checks).toMatchObject([
          { name: 'user', status: 'passed', outputTail: 'jenkins\n' },
          { name: 'curl', status: 'passed', outputTail: trustedAnswer },
          { name: 'java', status: 'passed', outputTail: expect.stringContaining(trustedAnswer) }
        ])
        // The snapshot's Environment may be removed first.
        expect(held.filter(({ kind }) => kind === 'check')).toEqual([{ kind: 'check', certificate: true, key: false }])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
