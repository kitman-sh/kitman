import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import * as Effect from 'effect/Effect'
import { checkedWork } from './environment-checks.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'
import { trustedAnswer } from './trusted-host.test-support'
import { verificationsBehindAuthority } from './runner-authority.test-support'

realEngineTests(it => {
  it.effect(
    "has curl, git, Node, Python and Docker accept a certificate of the Runner's authority, and keeps the authority's key out",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)
        const { verify, held, host, digest, left } = yield* verificationsBehindAuthority({ snapshots: false })

        const origin = yield* checkedOrigin({
          main: {
            'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: 'docker info --format installed' },
  checks: { docker: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['docker'] }] }
})
`,
            '.tool-versions': 'node 26.15.1\npython 3.14.11\n'
          },
          feature: {}
        })

        const verified = Effect.gen(function* () {
          const outcome = yield* verify(checkedWork(origin, []), {
            resolveChecks: () =>
              Effect.succeed({
                checks: [
                  { name: 'curl', command: `curl --fail --silent --show-error https://${host}/` },
                  // Neither reads a variable: the system store alone has the certificate.
                  { name: 'store', command: `env --ignore-environment curl -fsS https://${host}/` },
                  { name: 'git', command: `git ls-remote https://${host}/repository.git refs/heads/main` },
                  {
                    name: 'node',
                    command: `node --eval "fetch('https://${host}/').then(answer => answer.text()).then(console.log)"`
                  },
                  {
                    name: 'python',
                    command: `python -c "from urllib.request import urlopen; print(urlopen('https://${host}/').read().decode())"`
                  },
                  {
                    name: 'docker',
                    command: `docker pull --quiet ${host}/served && docker image ls --digests --format '{{.Digest}}' ${host}/served`
                  }
                ]
              })
          })

          expect(outcome.failureSummary).toBeUndefined()
          expect(outcome.evidence?.head.checks).toMatchObject([
            { name: 'curl', status: 'passed', outputTail: trustedAnswer },
            { name: 'store', status: 'passed', outputTail: trustedAnswer },
            { name: 'git', status: 'passed', outputTail: expect.stringMatching(/^1{40}\trefs\/heads\/main$/mu) },
            { name: 'node', status: 'passed', outputTail: `${trustedAnswer}\n` },
            { name: 'python', status: 'passed', outputTail: `${trustedAnswer}\n` },
            { name: 'docker', status: 'passed', outputTail: `${host}/served:latest\n${digest}\n` }
          ])
        })

        yield* verified

        expect(held).toEqual([{ kind: 'check', certificate: true, key: false }])
        expect(yield* left).toEqual([])
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 1_200_000 }
  )
})
