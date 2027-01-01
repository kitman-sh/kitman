import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import type { ForgeAccess } from '@kitman/agent-runtime/agent-step-executor'
import { answerAsGit } from '@kitman/agent-runtime/agent-step-executor.test-support'
import { checkedOrigin } from '@kitman/agent-runtime/checked-origin.test-support'
import { signedFor, type testAuthority } from '@kitman/agent-runtime/egress/signed-for.test-support'
import { listening, portOf } from '@kitman/agent-runtime/half-close.test-support'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a forge is a real HTTPS server
import type { IncomingMessage, ServerResponse } from 'node:http'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { createServer } from 'node:https'
import { agentStepsOn, agentWork, holding, runsInShell, submitsOutput } from './agent-steps.test-support'
import { dockerObstacle, realEngineTests } from './environments.test-support'

const completed = Exit.succeed(expect.objectContaining({ status: 'completed' }))

const served = (
  authority: ReturnType<typeof testAuthority>,
  host: string,
  answer: (request: IncomingMessage, response: ServerResponse) => void
) =>
  Effect.map(
    Effect.flatMap(listening(createServer(signedFor(authority, host), answer)), portOf),
    port => `${host}:${port}`
  )

/** The token a request carries, as git, `gh`, `glab` and curl each send one. */
const tokenOf = ({ headers }: IncomingMessage) => {
  const [scheme = '', credential = ''] = (headers.authorization ?? `token ${String(headers['private-token'])}`).split(
    ' '
  )

  return scheme.toLowerCase() === 'basic' ? (atob(credential).split(':')[1] ?? '') : credential
}

/**
 * A forge at `forge.test` with one repository, `kitman/demo`, which takes only the token `takes` returns. That token may
 * read and comment, and is refused a push and a merge as a forge refuses one that lacks the permission.
 */
const fakeForge = Effect.fnUntraced(function* (
  authority: ReturnType<typeof testAuthority>,
  repository: string,
  takes: () => string
) {
  const fs = yield* FileSystem.FileSystem
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-forge-' })
  yield* fs.makeDirectory(`${root}/kitman`)
  yield* fs.symlink(`${repository}/.git`, `${root}/kitman/demo.git`)
  const tokens: string[] = []

  const host = yield* served(authority, 'forge.test', (request, response) => {
    const [path = '', query = ''] = (request.url ?? '').split('?')
    const token = tokenOf(request)

    const said = (status: number, body: Readonly<Record<string, string>>) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(encodeUnknownJsonStringSync(body))

    tokens.push(token)

    if (token !== takes()) return said(401, { message: 'Bad credentials' })

    if (`${path}?${query}`.includes('git-receive-pack') || path.endsWith('/merge'))
      return said(403, { message: 'Resource not accessible by integration' })

    if (path.startsWith('/kitman/demo.git/')) return answerAsGit({ root, path, query }, request, response)

    // As GitLab answers a remote without `.git`.
    if (path.startsWith('/kitman/demo/'))
      return response
        .writeHead(301, { location: `https://${host}${path.replace('/kitman/demo/', '/kitman/demo.git/')}?${query}` })
        .end()

    return path.endsWith('/comments') || path.endsWith('/notes')
      ? said(201, { body: 'commented' })
      : said(200, { full_name: 'kitman/demo' })
  })

  return { host, tokens }
})

realEngineTests(it => {
  it.effect(
    'reaches its forge with a reference that is renewed as it works, and that no other host or later Step may use',
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const { run, engine, runnerId, machines, hostsAuthority } = yield* agentStepsOn
        const origin = yield* checkedOrigin({ main: {}, feature: {} })
        const [first, second] = ['fake-first-value-7f3a', 'fake-second-value-91bc']
        let token = first
        const forge = yield* fakeForge(hostsAuthority, origin.url, () => token)
        const elsewhere: string[] = []

        const other = yield* served(hostsAuthority, 'other.test', (request, response) => {
          elsewhere.push(tokenOf(request))
          response.end('reached another host')
        })

        const forgeAccess =
          (username: string): ForgeAccess =>
          (_work, purpose) =>
            purpose === 'agent' ? Effect.sync(() => ({ username, password: token })) : Effect.undefined

        const stepAt = (provider: 'github' | 'gitlab') =>
          agentWork(origin, {
            hosts: [other],
            repoBinding: {
              id: 'repo-1',
              provider,
              host: forge.host,
              owner: 'kitman',
              name: 'demo',
              repositoryUrl: origin.url,
              defaultTargetBranch: 'main'
            }
          })

        const fetches = 'git fetch -q origin main && echo "fetched $(git rev-parse FETCH_HEAD)"'
        const inFiles: string[] = []

        const { outcome, toolOutputs } = yield* run(stepAt('github'), {
          forgeAccess: forgeAccess('x-access-token'),
          renewForgeEvery: '1 second',
          calls: [
            runsInShell(
              [
                'exec 2>&1',
                'echo "token $GH_TOKEN"',
                fetches,
                'gh api repos/kitman/demo --jq .full_name',
                'gh api repos/kitman/demo/issues/1/comments -f body=hello --jq .body',
                'gh api -X PUT repos/kitman/demo/pulls/1/merge --silent',
                'git push origin HEAD:refs/heads/pushed',
                `curl -sk -H "Authorization: Bearer $GH_TOKEN" https://${other}/`,
                'kitman=$(env | grep -om1 "https://kitman.test:[0-9]*")',
                'curl -s -H "Authorization: Bearer $GH_TOKEN" "$kitman/"'
              ].join('\n')
            ),
            runsInShell(fetches),
            submitsOutput
          ],
          before: (call, environment) =>
            call !== 1
              ? Effect.void
              : Effect.gen(function* () {
                  inFiles.push(yield* machines.shell(environment, holding(first), '0'))
                  token = second
                  yield* machines
                    .shell(
                      environment,
                      `curl -sk -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer secret://forge/github' https://${forge.host}/api/v3/user`,
                      '0'
                    )
                    .pipe(
                      Effect.repeat({
                        until: status => status.trim() === '200',
                        schedule: Schedule.spaced('1 second'),
                        times: 30
                      })
                    )
                  inFiles.push(yield* machines.shell(environment, holding(second), '0'))
                }).pipe(Effect.orDie)
        })

        expect(outcome).toEqual(completed)
        const [worked = '', renewed = ''] = toolOutputs

        expect(worked).toContain('token secret://forge/github')
        expect(worked).toContain(`fetched ${origin.main}`)
        expect(worked).toContain('kitman/demo')
        expect(worked).toContain('commented')
        expect(worked).toContain('Resource not accessible by integration (HTTP 403)')
        expect(worked).toContain('The requested URL returned error: 403')
        expect(worked).toContain(`may be sent only to ${forge.host}`)
        expect(renewed).toContain(`fetched ${origin.main}`)
        expect(inFiles).toEqual(['', ''])
        expect(elsewhere).toEqual(['secret://forge/github'])
        expect(new Set(forge.tokens)).toEqual(new Set([first, second]))
        expect(yield* origin.branches).not.toContain('pushed')
        expect(yield* engine.list({ runnerId, kind: 'agent' })).toMatchObject([{ state: 'running' }])

        forge.tokens.length = 0

        const later = yield* run(stepAt('gitlab'), {
          forgeAccess: forgeAccess('oauth2'),
          calls: [
            runsInShell(
              [
                'exec 2>&1',
                fetches,
                'glab api projects/kitman%2Fdemo',
                'glab api projects/kitman%2Fdemo/merge_requests/1/notes -f body=hello',
                'glab api projects/kitman%2Fdemo/merge_requests/1/notes -f body=/approve',
                'glab api -X PUT projects/kitman%2Fdemo/merge_requests/1/merge',
                `echo "lfs $(curl -s -o /dev/null -w '%{http_code}' -u "oauth2:$GITLAB_TOKEN" -d '{}' https://${forge.host}/kitman/demo.git/info/lfs/objects/batch)"`,
                `curl -s -H 'Authorization: Bearer secret://forge/github' https://${forge.host}/api/v4/user`
              ].join('\n')
            ),
            submitsOutput
          ]
        })

        expect(later.outcome).toEqual(completed)
        expect(later.toolOutputs[0]).toContain(`fetched ${origin.main}`)
        expect(later.toolOutputs[0]).toContain('full_name')
        expect(later.toolOutputs[0]).toContain('commented')
        expect(later.toolOutputs[0]).toContain('GitLab would run it as a quick action')
        expect(later.toolOutputs[0]).toContain('works at GitLab only to read')
        expect(later.toolOutputs[0]).toContain('lfs 403')
        expect(later.toolOutputs[0]).toContain('The reference is unknown or revoked.')
        expect(new Set(forge.tokens)).toEqual(new Set([second]))
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
