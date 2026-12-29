import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import { checkedWork } from './environment-checks.test-support'
import { dockerObstacle, images, realEngineTests } from './environments.test-support'
import { verificationsBehindAuthority } from './runner-authority.test-support'

realEngineTests(it => {
  it.effect(
    "answers curl for an unlisted HTTPS host with a 403 that names it and says who can allow it, and the check's output with the same",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify } = yield* verificationsBehindAuthority({ snapshots: false })

        const outcome = yield* verify(checkedWork(yield* checkedOrigin({ main: {}, feature: {} }), []), {
          resolveChecks: () =>
            Effect.succeed({
              checks: [
                {
                  name: 'refused',
                  command:
                    'for try in 1 2; do curl --silent --show-error --include "https://unlisted.test/path?query=1"; done'
                },
                { name: 'pulled', command: `docker pull ${images.alpine}` }
              ]
            })
        })

        const text =
          "Kitman refused the connection to unlisted.test: it is not on the list of hosts and ports this work may reach. A person can allow it in the Workspace's or the Team's settings."

        const answer = `HTTP/1.1 403 Forbidden
Content-Type: text/plain; charset=utf-8
Content-Length: ${text.length + 1}
Connection: close
Kitman-Blocked-Host: unlisted.test

${text}
`

        expect(outcome.failureSummary).toBeUndefined()
        const [check, pulled] = outcome.evidence?.head.checks ?? []
        expect(check?.status).toBe('passed')
        expect(check?.outputTail?.replaceAll('\r', '')).toBe(`${answer}${answer}network_host_refused: ${text}\n`)
        expect(pulled?.status).toBe('failed')
        expect(pulled?.outputTail).toMatch(
          /request to https:\/\/mirror\.gcr\.io\S+ 403 Forbidden\nDocker was refused mirror\.gcr\.io.*network_host_refused: /su
        )
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
